/**
 * Subtitles over any player (Windows), with no browser extension: Windows' media session says what a browser or app
 * plays and where it is; Subtitly finds subtitles for that title and shows them in its own window over the video.
 *
 * Flow (the product's rules): the mode is on ("Offer subtitles when a video plays": wizard, Settings, tray) and a video
 * starts -> a calm "Need subtitles?" card, once per video; nothing is searched or made before the click. Then the
 * helper's MediaSessionService finds them: page subtitles through the link path when the address can be read, the free
 * search by title (never on a video platform page, and a title-only match is confirmed by the person first: "Found
 * subtitles for "X (2014)". Is that what you're watching?"), a paid way only with its price and only for media the app
 * can fetch itself, else "Search elsewhere" / a file. The cues follow the session's clock (extrapolated with the rate,
 * resynchronised on every update, frozen on pause, hidden on stop or a new title); the earlier/later nudge is
 * remembered per video. Hide is always undone in one click (the pill, the tray, the Home page). No audio is captured.
 *
 * The same controls live in three places: the tray (Get subtitles for what's playing, Show/Hide, the mode), the Home
 * page's "Playing now" panel (GET /api/overlay, POST /api/overlay/action) and the card and handle over the video.
 *
 * main.ts: `import { overlayMenuItems, startOverlay } from "./overlay/index.js";`, once the helper runs
 * `startOverlay({ handle, uiDir: paths.ui, appDir, openExternal: openInApp, test: TEST });`, and the tray menu lists
 * `...overlayMenuItems(t)`.
 */
import { type MenuItemConstructorOptions, app, dialog, screen } from "electron";
import { type Alternative, type FoundSubs, type HelperHandle, MediaClock, type MediaSessionInfo, type OverlayVideo, type PaidOption, type ReaderEvent, type WindowInfo, chooseSession, sourceOf, stringTable, videoKey } from "@subtitly/helper";
import { bubbleBounds } from "../bubble.js";
import { baseFontPx, findPlayerWindow, overlayBounds } from "./placement.js";
import { MediaSessionReader, findReader, readerCandidates } from "./reader.js";
import { guessTitles, normalizeAddress, pageTitleOf, platformOf } from "./title.js";
import { PageWindow } from "./windows.js";
import { fmtEur, languageName } from "./format.js";
import { type NotOffered, muteName, offerRule, withMuted } from "./offer-rules.js";

export interface OverlayOptions {
  handle: HelperHandle;
  /** The app's page folder (overlay.html and overlay-offer.html live there). */
  uiDir: string;
  appDir: string;
  /** Opens a page in the app's own small window (Search elsewhere). */
  openExternal(url: string): void;
  test?: boolean;
}

/** What the tray and the Home page show (the live title is shown, never stored). */
export interface OverlayStatus {
  supported: boolean;
  mode: boolean;
  playing: { app: string; title: string; status: string } | null;
  state: "nothing" | "new" | "asking" | "searching" | "confirm" | "paid" | "working" | "showing" | "hidden" | "none" | "platform" | "declined";
  lines?: number;
  source?: string;
  /** state "none" after the person turned subtitles down: there were some, none of the others fit */
  other?: boolean;
  uncertain?: boolean;
  offsetMs?: number;
  matched?: string;
  /** state "declined" because of a rule (Settings), not because the person closed the card */
  reason?: NotOffered;
  /** the video site from the tab title (the "not offered on video sites" and "Don't offer for" texts) */
  site?: string;
  minMinutes?: number;
  /** an unanswered card can be brought back */
  canAsk: boolean;
}

export interface OverlayControl {
  /** The tray's overlay items: Get subtitles for what's playing, Show/Hide subtitles, the mode. */
  menuItems(t: (key: string) => string): MenuItemConstructorOptions[];
  /** Get subtitles for the video playing now, even when the mode is off or it was asked before (tray, Home). */
  offerNow(): void;
  status(): OverlayStatus;
  action(name: string): Promise<void>;
  stop(): void;
  /** For the tests. */
  debug(): Record<string, unknown>;
}

type Phase = "new" | "asking" | "searching" | "confirm" | "paid" | "working" | "on" | "none" | "platform" | "declined";

interface Followed {
  key: string;
  session: MediaSessionInfo;
  clock: MediaClock;
  playingSince?: number;
  phase: Phase;
  subs?: FoundSubs;
  offsetMs: number;
  hidden: boolean;
  forced: boolean;
  video?: OverlayVideo;
  abort?: AbortController;
  player?: WindowInfo;
  /** the matched title of a title-only match waiting for the person's yes */
  matched?: string;
  paid?: PaidOption;
  alternatives?: Alternative[];
  browser?: string;
  /** the person said these were not the right subtitles ("No", "Wrong subtitles?"): no match left is "no OTHER subtitles" */
  turnedDown?: boolean;
  /** why the card did not come by itself (offer-rules.ts) */
  reason?: NotOffered;
  /** the video site named by the tab title's suffix (never read from the address) */
  site?: string;
  /** the rules are being checked (async): the clock tick does not start a second check */
  checking?: boolean;
}

const OFFER_AFTER_MS = 2000;
const NUDGE_MS = 500;
/** an unanswered card stays this long (or until the video changes); the Home page and the tray bring it back */
const CARD_LINGER_MS = 60_000;
/** after Hide: the "Subtitles hidden · Show" pill stays this long where the subtitles were */
const PILL_MS = 6000;
/** the handle shows by itself when subtitles start or change; longer when their timing may be off */
const HANDLE_FLASH_MS = 4000;
const HANDLE_FLASH_UNCERTAIN_MS = 12_000;
/** while subtitles show, the pointer is looked at this often: the handle shows when it moves over the video */
const POINTER_MS = 150;
/** at most one "the mouse moved" a this often to the page (it hides the handle 2.5 s after the last one) */
const MOVED_EVERY_MS = 300;
const CARD_SIZES: Record<string, { width: number; height: number }> = {
  default: { width: 400, height: 128 },
  asking: { width: 400, height: 146 },
  confirm: { width: 420, height: 156 },
  platform: { width: 440, height: 160 },
  none: { width: 420, height: 156 },
  pick: { width: 440, height: 272 },
  paid: { width: 420, height: 150 },
};

let current: OverlayControl | undefined;

/** The tray's overlay items (Windows only; greyed out until the overlay has started). */
export function overlayMenuItems(t: (key: string) => string): MenuItemConstructorOptions[] {
  if (process.platform !== "win32") return [];
  // a group of its own in the tray menu, under Open / Settings
  return [{ type: "separator" }, ...(current ? current.menuItems(t) : [{ label: t("tray.overlayGet"), enabled: false }])];
}

export function startOverlay(o: OverlayOptions): OverlayControl {
  const { handle } = o;
  const test = !!o.test;
  // Privacy: the log names the player and the state, never a title or an address (whatever plays, private windows included)
  const log = (line: string): void => handle.log(`overlay: ${line}`);
  const strings = (): Record<string, string> => stringTable(handle.settings.get().uiLang);
  const svc = handle.mediaSessions;
  const exe = process.platform === "win32" && process.env.SUBTITLY_MEDIA_SESSION_EXE !== "none" ? findReader(readerCandidates({ resourcesPath: process.resourcesPath, appDir: o.appDir, packaged: app.isPackaged })) : undefined;
  const supported = process.platform === "win32" && (!!exe || (test && process.env.SUBTITLY_MEDIA_SESSION_EXE === "none"));

  let reader: MediaSessionReader | undefined;
  let f: Followed | undefined;
  let surface: PageWindow | undefined;
  let card: PageWindow | undefined;
  let cardState = "";
  let windows: WindowInfo[] = [];
  let lastState: Extract<ReaderEvent, { ev: "state" }> | undefined;
  let forceNext = false;
  let tickTimer: NodeJS.Timeout | undefined;
  let pillTimer: NodeJS.Timeout | undefined;
  let pointerTimer: NodeJS.Timeout | undefined;
  let placeAt = 0;
  let lastPointer = { x: Number.NaN, y: Number.NaN };
  let lastMoved = 0;
  // where the pointer is (screen, DIP); the tests hand in their own
  let pointerAt = (): { x: number; y: number } => screen.getCursorScreenPoint();

  const enabled = (): boolean => handle.settings.get().overlay;

  // ------------------------------------------------------------------------------------------- the reader

  function ensureReader(): void {
    // automated tests may run without the reader (SUBTITLY_MEDIA_SESSION_EXE=none) and hand in the states themselves
    if (!exe && !(test && process.env.SUBTITLY_MEDIA_SESSION_EXE === "none")) return;
    if (exe && !reader) {
      reader = new MediaSessionReader({ exe, onEvent, log, pollMs: 400 });
      log("media session reader started");
    }
    reader?.start();
    if (!tickTimer) {
      tickTimer = setInterval(tick, 500);
      tickTimer.unref?.();
    }
    if (!pointerTimer) {
      pointerTimer = setInterval(watchPointer, POINTER_MS);
      pointerTimer.unref?.();
    }
  }

  function stopReader(): void {
    reader?.stop();
    clearInterval(tickTimer);
    tickTimer = undefined;
    clearInterval(pointerTimer);
    pointerTimer = undefined;
    endFollow("the mode is off");
    surface?.close();
    surface = undefined;
    card?.close();
    card = undefined;
  }

  // the mode follows Settings (checked every couple of seconds: Settings has no change event)
  const settingsTimer = setInterval(() => {
    if (enabled() || forceNext || f?.forced) ensureReader();
    else if (reader?.running() || tickTimer) stopReader();
  }, 2000);
  settingsTimer.unref?.();
  if (enabled()) ensureReader();

  // Automated tests run on a PC that someone uses: a test run follows only its own player, by design. The harness gives
  // a random per-run token that only its own page puts in the title (at least 8 characters) and, when it knows it, the
  // exact app id of its own browser. A test run that uses the real reader without a token follows nothing at all.
  const testToken = test ? (process.env.SUBTITLY_TEST_SESSION_TOKEN ?? "") : "";
  const testApp = test ? (process.env.SUBTITLY_TEST_SESSION_APP ?? "") : "";
  const testOnly = (sessions: MediaSessionInfo[]): MediaSessionInfo[] => {
    if (!test) return sessions;
    if (testToken.length < 8) return exe ? [] : sessions;
    return sessions.filter((s) => s.title.includes(testToken) && (!testApp || s.app === testApp));
  };

  function onEvent(e: ReaderEvent): void {
    if (e.ev === "windows") windows = e.list;
    if (e.ev !== "state") return;
    if (test) e = { ...e, sessions: testOnly(e.sessions) };
    lastState = e;
    const s = chooseSession(e.sessions, e.current, f?.key, forceNext || f?.forced);
    if (!s) {
      const still = f ? e.sessions.find((x) => sameVideo(f!.key, videoKey(x))) : undefined;
      // the video stopped or its tab closed: subtitles go away
      if (f && (!still || still.status === "stopped" || still.status === "closed")) endFollow("the video is gone");
      return;
    }
    const key = videoKey(s);
    if (!f || !sameVideo(f.key, key)) {
      endFollow("another video");
      f = { key, session: s, clock: new MediaClock(), phase: "new", offsetMs: 0, hidden: false, forced: forceNext, browser: sourceOf(s.app).name };
      forceNext = false;
      const mine = f;
      void svc.offset(key).then((ms) => {
        if (f === mine) {
          mine.offsetMs = ms;
          pushSurface();
        }
      });
      log(`following a ${sourceOf(s.app).name} session`);
    }
    if (f.key !== key) {
      // the player filled in the length a moment after it started: the same video, under its full key
      f.key = key;
      const mine = f;
      void svc.offset(key).then((ms) => {
        if (f === mine && ms !== 0) {
          mine.offsetMs = ms;
          pushSurface();
        }
      });
    }
    f.session = s;
    f.clock.update(s);
    if (s.status === "playing") f.playingSince ??= s.recv;
    else if (f.phase === "new") f.playingSince = undefined;
    if (s.status === "stopped" || s.status === "closed") {
      endFollow("the video stopped");
      return;
    }
    pushClock();
  }

  /** The same video, also while the player fills in its length a moment after it starts. */
  function sameVideo(a: string, b: string): boolean {
    if (a === b) return true;
    const cut = (k: string): string => k.slice(0, k.lastIndexOf("|"));
    return cut(a) === cut(b) && (a.endsWith("|0") || b.endsWith("|0"));
  }

  function endFollow(why: string): void {
    if (!f) return;
    f.abort?.abort();
    f = undefined;
    clearTimeout(pillTimer);
    surface?.hide();
    void surface?.push({ visible: false, pill: false, cues: [] });
    if (card?.visible()) closeCard(why);
  }

  // ------------------------------------------------------------------------------------------- the clock tick

  function tick(): void {
    if (!f) return;
    const now = Date.now();
    // the card: once per video, after it has played for a moment
    if (f.phase === "new" && f.playingSince !== undefined && now - f.playingSince >= OFFER_AFTER_MS && f.session.status === "playing") void maybeOffer(f);
    if (now >= placeAt) {
      placeAt = now + 1500;
      void place();
    }
  }

  async function maybeOffer(x: Followed): Promise<void> {
    if (x.checking) return;
    x.checking = true;
    try {
      const known = await svc.known(x.key);
      if (f !== x || x.phase !== "new") return;
      if (known && (await svc.wasOffered(x.key))) {
        // the person said yes for this very video before: on at once, nothing searched
        showSubs(x, known, false);
        return;
      }
      if (!x.forced) {
        if (!enabled()) {
          x.phase = "declined";
          return;
        }
        // the rules for a card that comes by itself (length, music, video sites, "Don't offer for ...")
        x.site = await siteOf(x);
        if (f !== x || x.phase !== "new") return;
        const s = handle.settings.get();
        const why = offerRule({ kind: sourceOf(x.session.app).kind, appName: x.browser ?? sourceOf(x.session.app).name, ...(x.session.type ? { type: x.session.type } : {}), endMs: x.session.end, playedMs: Date.now() - (x.playingSince ?? Date.now()), ...(x.site ? { site: x.site } : {}), minMinutes: s.overlayMinMinutes, videoSites: s.overlayVideoSites, muted: s.overlayMuted });
        if (why === "wait") return;
        if (why) {
          x.phase = "declined";
          x.reason = why;
          log(`not offered by itself (${why})`);
          return;
        }
        if (await svc.wasOffered(x.key)) {
          x.phase = "declined";
          return;
        }
      }
      if (f !== x || x.phase !== "new") return;
      x.phase = "asking";
      await svc.markOffered(x.key);
      if (f !== x) return;
      await showCard("asking", askPatch(x));
    } finally {
      x.checking = false;
    }
  }

  /** The asking card: where it plays, and its quiet "Don't offer for <the site | the app>". */
  function askPatch(x: Followed): Record<string, unknown> {
    return { source: x.browser ?? "", mute: muteName(x.site, x.browser ?? sourceOf(x.session.app).name) };
  }

  /** The video site named by the playing tab's title (" - YouTube" ...), from the window title only, never the address. */
  async function siteOf(x: Followed): Promise<string | undefined> {
    if (sourceOf(x.session.app).kind !== "browser") return undefined;
    const list = reader ? await reader.windows() : [];
    const player = findPlayerWindow(list.length ? list : windows, x.session, sourceOf(x.session.app));
    const tab = player && player.title.toLowerCase().includes(x.session.title.toLowerCase().slice(0, 40)) ? pageTitleOf(player.title) : x.session.title;
    return platformOf(tab);
  }

  // ------------------------------------------------------------------------------------------- the handle

  /**
   * While subtitles show: a pointer that moves over the video shows the handle (the page hides it 2.5 s after the last
   * move, like a player's own controls). The surface only covers the bottom of the video and lets the mouse through, so
   * the app looks at the pointer itself (a cheap position read) and tells the page.
   */
  function watchPointer(): void {
    if (!f || f.phase !== "on" || f.hidden || !surface?.visible()) return;
    const p = pointerAt();
    if (p.x === lastPointer.x && p.y === lastPointer.y) return;
    lastPointer = p;
    const a = videoArea();
    if (!a || p.x < a.x || p.y < a.y || p.x >= a.x + a.width || p.y >= a.y + a.height) return;
    const now = Date.now();
    if (now - lastMoved < MOVED_EVERY_MS) return;
    lastMoved = now;
    void surface.push({ moved: now });
  }

  /** The video's area on screen (DIP): the player's window, else the screen the subtitles are on. */
  function videoArea(): { x: number; y: number; width: number; height: number } | undefined {
    const pl = f?.player;
    if (pl && !pl.min) return screen.screenToDipRect(null, { x: pl.x, y: pl.y, width: pl.w, height: pl.h });
    return surface?.alive() ? screen.getDisplayMatching(surface.win.getBounds()).bounds : undefined;
  }

  // ------------------------------------------------------------------------------------------- placement

  async function place(): Promise<void> {
    if (!f) return;
    if (reader) {
      const list = await reader.windows();
      if (list.length) windows = list;
    }
    if (!f) return;
    const player = findPlayerWindow(windows, f.session, sourceOf(f.session.app));
    f.player = player;
    if (player?.min) {
      surface?.hide();
      return;
    }
    const p = overlayBounds(screen, player);
    const s = handle.settings.get();
    const areaHeight = player ? screen.screenToDipRect(null, { x: player.x, y: player.y, width: player.w, height: player.h }).height : p.bounds.height * 2.4;
    surface?.setBounds(p.bounds);
    // once more above everything (a player that went full screen after the subtitles appeared)
    surface?.keepOnTop();
    void surface?.push({ fontPx: baseFontPx(areaHeight, s.overlayScale, s.vlcBigText), gapPx: p.bottomGap });
    if (card?.visible()) {
      card.setBounds(cardBounds(player, cardState));
      card.keepOnTop();
    }
    if (f.phase === "on" && !f.hidden && surface && !surface.visible()) surface.show();
  }

  function cardBounds(player: WindowInfo | undefined, state: string): { x: number; y: number; width: number; height: number } {
    const size = CARD_SIZES[state] ?? CARD_SIZES.default!;
    const b = bubbleBounds(screen, player ? { x: player.x, y: player.y, w: player.w, h: player.h } : undefined);
    // the bottom-right corner of the player (as the VLC card), grown to the card's size, never off its screen
    const display = screen.getDisplayMatching({ x: b.x, y: b.y, width: b.width, height: b.height }).workArea;
    const x = Math.max(display.x, Math.min(b.x + b.width - size.width, display.x + display.width - size.width));
    const y = Math.max(display.y, Math.min(b.y + b.height - size.height, display.y + display.height - size.height));
    return { x: Math.round(x), y: Math.round(y), width: size.width, height: size.height };
  }

  // ------------------------------------------------------------------------------------------- the card

  async function showCard(state: string, patch: Record<string, unknown> = {}): Promise<void> {
    if (!card || !card.alive()) {
      card = new PageWindow({ uiDir: o.uiDir, page: "overlay-offer.html", bounds: cardBounds(f?.player, state), clickThrough: false, test, onCommand: onCardCommand, log });
    }
    cardState = state;
    card.setBounds(cardBounds(f?.player, state));
    await card.push({ strings: strings(), lang: handle.settings.get().uiLang, rearm: true, lingerMs: CARD_LINGER_MS, state, ...patch });
    card.show();
    const b = card.alive() ? card.win.getBounds() : undefined;
    log(`card: ${state}${b ? ` at ${b.x},${b.y} ${b.width}x${b.height}` : ""}${f?.player ? "" : " (no player window: the screen with the mouse)"}`);
  }

  function closeCard(why: string): void {
    if (!card?.visible()) return;
    log(`card closed (${why})`);
    void card.push({ leave: true });
    const c = card;
    setTimeout(() => c.hide(), 420);
    cardState = "";
  }

  /** The card for the phase the followed video is in (the Home page's and the tray's "bring it back"). */
  async function cardForPhase(x: Followed): Promise<void> {
    // subtitles on, or a search running: there is no question to bring back
    if (x.phase === "on" || x.phase === "searching" || x.phase === "working") return;
    if (x.phase === "confirm" && x.matched) await showCard("confirm", { matched: x.matched });
    else if (x.phase === "paid" && x.paid) await showPaid(x, x.paid);
    else if (x.phase === "platform") await showCard("platform", { browser: x.browser ?? "" });
    else if (x.phase === "none") await showNone(x);
    else {
      x.phase = "asking";
      await showCard("asking", askPatch(x));
    }
  }

  function onCardCommand(cmd: string): void {
    const x = f;
    if (cmd === "close" || cmd === "timeout") {
      if (x && x.phase === "asking") x.phase = "declined";
      closeCard(cmd === "close" ? "closed" : "no answer");
      return;
    }
    if (!x) return closeCard("no video");
    if (cmd === "mute") {
      // "Don't offer for <the site | the app>": kept in Settings (a plain list the person can clear there)
      const name = muteName(x.site, x.browser ?? sourceOf(x.session.app).name);
      void handle.settings.update({ overlayMuted: withMuted(handle.settings.get().overlayMuted, name) });
      x.phase = "declined";
      x.reason = "muted";
      log(`card: not offered again for this ${x.site ? "video site" : "app"}`);
      closeCard("muted");
      return;
    }
    if (cmd === "accept" && (x.phase === "asking" || x.phase === "declined" || x.phase === "new")) void findFor(x);
    else if (cmd === "yes" && x.phase === "confirm") void confirmFor(x);
    else if (cmd === "no" && x.phase === "confirm") void rejectFor(x);
    else if (cmd === "make" && x.phase === "paid") void makeFor(x);
    else if (cmd.startsWith("pick:")) void pickFor(x, Number(cmd.slice(5)));
    else if (cmd === "elsewhere") {
      const q = `${guessTitles(x.session.title)[0]?.title ?? x.session.title} subtitles ${languageName(handle.settings.get().subtitleLang, handle.settings.get().uiLang)}`;
      o.openExternal(`https://duckduckgo.com/?q=${encodeURIComponent(q)}`);
    } else if (cmd === "file") void pickFile(x);
  }

  async function videoOf(x: Followed): Promise<OverlayVideo> {
    let url: string | undefined;
    let pageTitle: string | undefined;
    // the address bar names the playing page only when the active tab is the one that plays (its title is the window's)
    if (sourceOf(x.session.app).kind === "browser") {
      const list = reader ? await reader.windows() : [];
      const player = findPlayerWindow(list.length ? list : windows, x.session, sourceOf(x.session.app));
      if (player && player.title.toLowerCase().includes(x.session.title.toLowerCase().slice(0, 40))) {
        pageTitle = pageTitleOf(player.title);
        if (reader) url = normalizeAddress(await reader.url(player.hwnd));
      }
    }
    const platform = platformOf(pageTitle ?? x.session.title, url);
    return { key: x.key, rawTitle: x.session.title, guesses: guessTitles(x.session.title, url), ...(url ? { url } : {}), ...(x.session.end > 0 ? { durationSec: x.session.end / 1000 } : {}), ...(platform ? { platform } : {}) };
  }

  async function findFor(x: Followed): Promise<void> {
    x.phase = "searching";
    x.turnedDown = false;
    await showCard("searching");
    x.abort = new AbortController();
    try {
      x.video = await videoOf(x);
      log(`looking for subtitles${x.video.url ? " (address read)" : ""}${x.video.platform ? " (a video site's page)" : ""}`);
      await outcome(x, await svc.find(x.video, undefined, x.abort.signal));
    } catch (e) {
      log(`search failed (${(e as { code?: string; name?: string }).code ?? (e as Error).name ?? "error"})`);
      if (f === x) await showNone(x);
    }
  }

  /** What a search, a pick or a paid job came back with, on the card and over the video. */
  async function outcome(x: Followed, r: Awaited<ReturnType<typeof svc.find>>): Promise<void> {
    if (f !== x) return;
    if (r.state === "found") showSubs(x, r.subs, true);
    else if (r.state === "confirm") {
      x.phase = "confirm";
      x.matched = r.matched;
      await showCard("confirm", { matched: r.matched });
    } else if (r.state === "paid") await showPaid(x, r.option);
    else if (r.state === "platform") {
      x.phase = "platform";
      await showCard("platform", { browser: x.browser ?? "" });
    } else await showNone(x);
  }

  async function showPaid(x: Followed, option: PaidOption): Promise<void> {
    x.phase = "paid";
    x.paid = option;
    const ui = handle.settings.get().uiLang;
    await showCard("paid", { route: option.route, price: fmtEur(option.estimateEur, ui), max: option.maxEur ? fmtEur(option.maxEur, ui) : "", fromLang: option.fromLang ? languageName(option.fromLang, ui) : "", matched: option.matched ?? "" });
  }

  async function showNone(x: Followed): Promise<void> {
    x.phase = "none";
    x.alternatives = x.video ? svc.alternatives(x.video) : [];
    if (x.alternatives.length) await showCard("pick", { alternatives: x.alternatives.map((a) => ({ name: a.name, site: a.site, lang: a.lang ? languageName(a.lang, handle.settings.get().uiLang) : "" })) });
    else await showCard("none", { other: !!x.turnedDown });
  }

  async function confirmFor(x: Followed): Promise<void> {
    if (!x.video) return;
    log("title match confirmed");
    await outcome(x, await svc.confirm(x.video));
  }

  async function rejectFor(x: Followed): Promise<void> {
    if (!x.video) return;
    log("title match rejected");
    await svc.reject(x.video);
    x.matched = undefined;
    x.turnedDown = true;
    await showNone(x);
  }

  async function pickFor(x: Followed, index: number): Promise<void> {
    const alt = x.alternatives?.[index];
    if (!alt || !x.video) return;
    x.phase = "searching";
    await showCard("searching");
    await outcome(x, await svc.pick(x.video, alt.id, x.abort?.signal));
  }

  async function makeFor(x: Followed): Promise<void> {
    if (!x.video) return;
    x.phase = "working";
    await showCard("working", { percent: 0 });
    const r = await svc.makePaid(x.video, (p) => void card?.push({ percent: p }), x.abort?.signal);
    if (f !== x) return;
    if (r.state === "found") showSubs(x, r.subs, true);
    else if (r.state === "paid") await showPaid(x, r.option); // dearer than approved: the new price, asked again
    else {
      x.phase = "none";
      await showCard("failed");
    }
  }

  async function pickFile(x: Followed, given?: string): Promise<void> {
    let path = given;
    if (!path) {
      const r = await dialog.showOpenDialog({ title: strings()["overlay.pickTitle"] ?? "Subtitles", properties: ["openFile"], filters: [{ name: "Subtitles", extensions: ["srt", "vtt", "ass", "ssa", "sub", "ttml", "dfxp", "txt"] }] });
      path = r.canceled ? undefined : r.filePaths[0];
    }
    if (!path || f !== x) return;
    x.video ??= await videoOf(x);
    const got = await svc.useFile(x.video, path);
    if (got.state === "found" && f === x) showSubs(x, got.subs, true);
  }

  // ------------------------------------------------------------------------------------------- the subtitles

  function ensureSurface(x: Followed): PageWindow {
    if (!surface || !surface.alive()) surface = new PageWindow({ uiDir: o.uiDir, page: "overlay.html", bounds: overlayBounds(screen, x.player).bounds, clickThrough: true, test, onCommand: onSurfaceCommand, log });
    return surface;
  }

  function showSubs(x: Followed, subs: FoundSubs, announce: boolean): void {
    x.subs = subs;
    x.phase = "on";
    x.hidden = false;
    x.matched = undefined;
    log(`showing ${subs.cues.length} cues (${subs.kind})`);
    const s = ensureSurface(x);
    void s.push({ cues: subs.cues, strings: strings(), offsetMs: x.offsetMs, visible: true, pill: false, note: noteFor(x) });
    flashHandle(x);
    pushClock();
    placeAt = 0;
    void place().then(() => {
      if (f === x && !x.hidden) surface?.show();
    });
    if (announce) void showCard("found", { source: subs.name });
    else closeCard("subtitles known");
  }

  /** The handle (−/+ timing, size, hide) shows by itself for a moment when subtitles start or change. */
  function flashHandle(x: Followed): void {
    const uncertain = x.subs?.timing === "uncertain" || !x.clock.hasTimeline();
    const t = strings();
    void surface?.push({ flash: { ms: uncertain ? HANDLE_FLASH_UNCERTAIN_MS : HANDLE_FLASH_MS, hint: uncertain ? (t["overlay.uncertainHint"] ?? "") : (t["overlay.hoverHint"] ?? ""), warn: uncertain } });
  }

  function noteFor(x: Followed): string {
    return x.clock.hasTimeline() ? "" : strings()["overlay.counted"] ?? "";
  }

  function pushClock(): void {
    if (!f || !surface || f.phase !== "on") return;
    const now = Date.now();
    const r = f.clock.read(now);
    const rate = f.session.rate ?? 1;
    void surface.push({ clock: { posMs: r.posMs ?? 0, at: now, rate: rate > 0 ? rate : 1, playing: r.playing }, visible: !f.hidden && r.posMs !== undefined, note: noteFor(f) });
  }

  function pushSurface(): void {
    if (!f || !surface) return;
    void surface.push({ offsetMs: f.offsetMs });
  }

  function nudge(x: Followed, dir: 1 | -1): void {
    x.offsetMs += dir * NUDGE_MS;
    pushSurface();
    void svc.setOffset(x.key, x.offsetMs);
  }

  function hideSubs(x: Followed): void {
    if (x.phase !== "on" || x.hidden) return;
    x.hidden = true;
    log("subtitles hidden");
    // the pill "Subtitles hidden · Show" stays where they were for a moment: Hide is undone in one click
    void surface?.push({ visible: false, pill: true });
    clearTimeout(pillTimer);
    pillTimer = setTimeout(() => {
      if (f === x && x.hidden) {
        surface?.hide();
        void surface?.push({ pill: false });
      }
    }, PILL_MS);
    pillTimer.unref?.();
  }

  function showHidden(x: Followed): void {
    if (x.phase !== "on" || !x.hidden) return;
    x.hidden = false;
    clearTimeout(pillTimer);
    log("subtitles shown again");
    void surface?.push({ pill: false });
    pushClock();
    flashHandle(x);
    surface?.show();
  }

  function onSurfaceCommand(cmd: string): void {
    const x = f;
    if (!x) return;
    if (cmd === "earlier" || cmd === "later") nudge(x, cmd === "later" ? 1 : -1);
    else if (cmd === "bigger" || cmd === "smaller") {
      const s = handle.settings.get();
      const next = Math.max(0.5, Math.min(3, Math.round((s.overlayScale + (cmd === "bigger" ? 0.1 : -0.1)) * 100) / 100));
      void handle.settings.update({ overlayScale: next }).then(() => {
        placeAt = 0;
      });
    } else if (cmd === "hide") hideSubs(x);
    else if (cmd === "show") showHidden(x);
  }

  // ------------------------------------------------------------------------------------------- tray and Home

  /** Get subtitles for the video playing now (forced: even when the mode is off or it was asked before). */
  function offerNow(): void {
    if (!supported) {
      log("no media session reader in this build");
      return;
    }
    if (f?.phase === "on") {
      if (f.hidden) showHidden(f);
      return;
    }
    if (f) {
      f.forced = true;
      // straight to the search: the person asked for it (a question already on the card is shown again)
      if (f.phase === "confirm" || f.phase === "paid" || f.phase === "none" || f.phase === "platform") void cardForPhase(f);
      else if (f.phase !== "searching" && f.phase !== "working") void findFor(f);
      return;
    }
    forceNext = true;
    ensureReader();
    // with a state already known, re-decide now; otherwise the first state of the reader does it
    if (lastState && chooseSession(lastState.sessions, lastState.current, undefined, true)) {
      onEvent(lastState);
      if (f) {
        const x: Followed = f;
        x.forced = true;
        void findFor(x);
      }
    }
    // nothing playing reports itself to Windows: say so plainly instead of guessing
    setTimeout(() => {
      if (!f && !(lastState && chooseSession(lastState.sessions, lastState.current, undefined, true))) void showCard("nothing");
    }, 3500).unref?.();
  }

  function status(): OverlayStatus {
    const mode = enabled();
    if (!f) return { supported, mode, playing: null, state: "nothing", canAsk: false };
    const x = f;
    const base = { supported, mode, playing: { app: x.browser ?? sourceOf(x.session.app).name, title: x.session.title, status: x.session.status }, offsetMs: x.offsetMs, canAsk: x.phase === "declined" || ((x.phase === "asking" || x.phase === "confirm" || x.phase === "paid" || x.phase === "none" || x.phase === "platform") && !card?.visible()) };
    if (x.phase === "on") return { ...base, state: x.hidden ? "hidden" : "showing", lines: x.subs?.cues.length ?? 0, source: x.subs?.name ?? "", uncertain: x.subs?.timing === "uncertain" || !x.clock.hasTimeline() };
    if (x.phase === "confirm") return { ...base, state: "confirm", ...(x.matched ? { matched: x.matched } : {}) };
    if (x.phase === "none") return { ...base, state: "none", ...(x.turnedDown ? { other: true } : {}) };
    if (x.phase === "declined" && x.reason) return { ...base, state: "declined", reason: x.reason, minMinutes: handle.settings.get().overlayMinMinutes, ...(x.site ? { site: x.site } : {}) };
    return { ...base, state: x.phase };
  }

  async function action(name: string): Promise<void> {
    const x = f;
    switch (name) {
      case "get":
        return offerNow();
      case "show":
        if (x) showHidden(x);
        return;
      case "hide":
        if (x) hideSubs(x);
        return;
      case "earlier":
      case "later":
        if (x && x.phase === "on") nudge(x, name === "later" ? 1 : -1);
        return;
      case "card":
        if (x) await cardForPhase(x);
        return;
      case "wrong":
        if (!x) return;
        // "Wrong subtitles?": these go (not offered again for this video), then other files or other ways
        log("subtitles marked wrong");
        surface?.hide();
        void surface?.push({ visible: false, pill: false });
        x.subs = undefined;
        x.turnedDown = true;
        x.video ??= await videoOf(x);
        await svc.reject(x.video);
        await showNone(x);
        return;
      case "mode-on":
      case "mode-off":
        await handle.settings.update({ overlay: name === "mode-on" });
        if (name === "mode-on") ensureReader();
        return;
      default:
        return;
    }
  }

  function menuItems(t: (key: string) => string): MenuItemConstructorOptions[] {
    const on = f?.phase === "on";
    return [
      { label: t("tray.overlayGet"), click: offerNow, enabled: supported },
      ...(on ? [{ label: f?.hidden ? t("tray.overlayShow") : t("tray.overlayHide"), click: () => void action(f?.hidden ? "show" : "hide") }] : []),
      { label: t("tray.overlayMode"), type: "checkbox" as const, checked: enabled(), enabled: supported, click: () => void action(enabled() ? "mode-off" : "mode-on") },
    ];
  }

  const control: OverlayControl = {
    menuItems,
    offerNow,
    status,
    action,
    stop() {
      clearInterval(settingsTimer);
      stopReader();
    },
    debug: () => ({
      exe,
      running: reader?.running() ?? false,
      following: f ? { key: f.key, title: f.session.title, phase: f.phase, offsetMs: f.offsetMs, hidden: f.hidden, cues: f.subs?.cues.length ?? 0, clock: f.clock.read(Date.now()) } : null,
      surface: surface ? { visible: surface.visible(), bounds: surface.alive() ? surface.win.getBounds() : null } : null,
      card: card ? { visible: card.visible(), state: cardState } : null,
    }),
  };
  svc.attachPanel({ status, action });
  // automated tests (SUBTITLY_TEST) drive it from the main process: the hidden windows, the commands, a file for the video
  if (test) (globalThis as { __subtitlyOverlay?: unknown }).__subtitlyOverlay = { control, surface: () => surface, card: () => card, onEvent, onCardCommand, onSurfaceCommand, useFile: (p: string) => (f ? pickFile(f, p) : Promise.resolve()), menuItems: (t: (k: string) => string) => menuItems(t), setPointer: (p: { x: number; y: number }) => (pointerAt = () => p) };
  current = control;
  return control;
}
