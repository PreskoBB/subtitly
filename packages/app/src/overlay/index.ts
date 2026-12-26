/**
 * Subtitles over any player (Windows), with no browser extension: Windows' media session says what a browser or app
 * plays and where it is; Subtitly finds subtitles for that title and shows them in its own window over the video.
 *
 * Flow (the product's rules): the mode is on ("Offer subtitles when a video plays": wizard, Settings, tray) and a video
 * starts -> a calm "Need subtitles?" card; nothing is searched or made before the click. An answer (yes, or its x) is
 * kept for that video; a card nobody answered comes back when the video starts again, a few times at most. Then the
 * helper's MediaSessionService finds them: page subtitles through the link path when the address can be read, the free
 * search by title (never on a video platform page, and a title-only match is confirmed by the person first: "Found
 * subtitles for "X (2014)". Is that what you're watching?"), then the paid ways, each only with its price: translating
 * what was found in another language, or making them FROM THE SOUND of the video's own stream. For a page yt-dlp does
 * not read, the app finds that stream itself: it opens the page a second time in its own hidden, muted window
 * (page-reader.ts) after the click on the price. That offer, priced from the length the player reports, is one click
 * away on every card where the person could end up without subtitles (nothing found, the list of other files, after
 * "No" and "Wrong subtitles?"), on the Home page's panel and in the tray; when it cannot be had the card says why in
 * one plain sentence. While it runs the card says which step and how far, and the first minutes show over the video
 * while the rest is still being made. The cues follow the session's clock (extrapolated with the rate,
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
import { type Alternative, type FoundSubs, type HelperHandle, MediaClock, type MediaSessionInfo, type OverlayVideo, type PaidFailure, type PaidOption, type PaidProgress, type ReaderEvent, type SoundOffer, type WindowInfo, chooseSession, sourceOf, stringTable, videoKey } from "@subtitly/helper";
import { bubbleBounds } from "../bubble.js";
import { baseFontPx, findPlayerWindow, guessPlayerWindow, overlayBounds, tabShows } from "./placement.js";
import { MediaSessionReader, findReader, readerCandidates } from "./reader.js";
import { guessTitles, normalizeAddress, pageTitleOf, platformOf, siteName } from "./title.js";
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
  /** Brings up Subtitly's own window, at a page of it ("/settings"): the monthly limit, connecting OpenRouter. */
  showApp?(hash?: string): void;
  test?: boolean;
}

/** What the tray and the Home page show (the live title is shown, never stored). */
export interface OverlayStatus {
  supported: boolean;
  mode: boolean;
  playing: { app: string; title: string; status: string } | null;
  state: "nothing" | "new" | "asking" | "searching" | "confirm" | "paid" | "working" | "showing" | "hidden" | "none" | "platform" | "declined" | "failed";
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
  /** "From the sound" for this video: its price, what stops it (the monthly limit, no key), or why there is none */
  sound?: SoundView;
  /** a paid job runs: which step, how far, and how many minutes already show over the video */
  work?: { percent: number; step: string; minutes?: number };
  /** a paid job did not finish: the error's code (error.<code>.title / .body) and what helps */
  failure?: { code: string; fix: string };
}

/** The sound offer as the card and the Home page show it (prices as text in the interface language). */
export type SoundView =
  /** site: the address is the tab in front, as a guess: the card names its site, and the click is the yes for that site only */
  | { state: "ready"; price: string; max: string; site?: string }
  | { state: "blocked"; block: "noKey" | "cap"; price: string; cap?: string; left?: string }
  /** the player does not say how long the video is: one free look at the page gives the price */
  | { state: "measure" }
  | { state: "no"; why: string };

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

type Phase = "new" | "asking" | "searching" | "confirm" | "paid" | "working" | "on" | "none" | "platform" | "declined" | "failed";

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
  /** not looked at again before this time (the rules said "wait") */
  checkAt?: number;
  /** the card went by without an answer: it may ask again when the video is paused and played again */
  ignored?: boolean;
  /** "from the sound" for this video, as last worked out (after a search, a "No", a failure) */
  sound?: SoundOffer;
  /** how far the paid job is (phase "working") */
  progress?: PaidProgress;
  /** the step the paid job is in, in the card's words (kept between two steps: the card never falls back to "Starting") */
  step?: string;
  /** the first minutes show while the rest is made: up to here (ms) */
  partialUntil?: number;
  /** ...and where they start, when not at the video's start (the minutes the person was at came first) */
  partialFrom?: number;
  /** Firefox: the hint about a jump was shown for this video */
  jumpHinted?: boolean;
  /** why the paid job did not finish (phase "failed") */
  failure?: PaidFailure;
  /** the person pressed Stop on the working card */
  stopped?: boolean;
}

const OFFER_AFTER_MS = 2000;
/** how often a video whose card has to wait (its length or its tab is not known yet) is looked at again */
const RECHECK_MS = 1500;
const NUDGE_MS = 500;
/** an unanswered card stays this long (or until the video changes); the Home page and the tray bring it back */
const CARD_LINGER_MS = 60_000;
/** from this length on, the first minutes are translated and shown while the rest is still being heard (core's fast start) */
const EARLY_FROM_SEC = 600;
/** once the first minutes are over the video, the working card stays this long and then leaves the picture free */
const FIRST_MINUTES_CARD_MS = 8000;
/** after Hide: the "Subtitles hidden · Show" pill stays this long where the subtitles were */
const PILL_MS = 6000;
/** the handle shows by itself when subtitles start or change; longer when their timing may be off */
const HANDLE_FLASH_MS = 4000;
const HANDLE_FLASH_UNCERTAIN_MS = 12_000;
/** the position moved this far from where the clock had it: the person jumped (a pause and a play correct it by less) */
const JUMP_MS = 5000;
/** while subtitles show, the pointer is looked at this often: the handle shows when it moves over the video */
const POINTER_MS = 150;
/** at most one "the mouse moved" a this often to the page (it hides the handle 2.5 s after the last one) */
const MOVED_EVERY_MS = 300;
const CARD_SIZES: Record<string, { width: number; height: number }> = {
  default: { width: 400, height: 128 },
  asking: { width: 400, height: 146 },
  confirm: { width: 420, height: 156 },
  platform: { width: 440, height: 160 },
  // the cards below say sentences of very different lengths (16 languages, prices, reasons): these are their widths
  // and their least heights; the window then grows to what the card says (fitCard)
  none: { width: 440, height: 140 },
  pick: { width: 440, height: 200 },
  paid: { width: 420, height: 150 },
  working: { width: 420, height: 128 },
  failed: { width: 440, height: 150 },
};
/** The cards whose window is sized by their text, and the tallest such a window gets. */
const FITTED = new Set(["none", "pick", "paid", "working", "failed"]);
const CARD_MAX_HEIGHT = 460;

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
  /** the height the card's text needs right now (a fitted card), else 0: the state's own size */
  let cardHeight = 0;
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
  // automated tests without the reader program (a headless browser has no address bar to read): the playing page's address
  let testAddress: string | undefined;
  /** ...and whether that address is only a guess (the tab in front is not titled after the video) */
  let testAddressGuess = false;
  /** Subtitles are over the video: the whole result, or the first minutes while the rest is still being made. */
  // (also while the price of the translation that is left is asked: the lines already made stay where they are)
  const showing = (x: Followed | undefined): x is Followed => !!x && (x.phase === "on" || ((x.phase === "working" || (x.phase === "paid" && !!x.paid?.rest)) && !!x.subs));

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
    // a paused video with nothing asked or shown for it gives way to one that plays
    const hold = !!f && (f.forced || card?.visible() === true || f.phase === "on" || f.phase === "searching" || f.phase === "working");
    // a paid job runs for the followed video: it is kept whatever else starts to play
    if (f?.phase === "working" && e.sessions.some((x) => sameVideo(f!.key, videoKey(x)) && x.status !== "closed" && x.status !== "stopped")) forceNext = false;
    const s = chooseSession(e.sessions, e.current, f?.key, forceNext || f?.forced, hold);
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
      // it was not offered because nobody knew its length (a slow stream, an ad first): now it is decided again
      if (f.phase === "declined" && f.reason === "unknown" && s.end > 0) askAgain(f);
    }
    const before = f.session.status === "playing" ? f.clock.read(s.recv).posMs : undefined;
    f.session = s;
    f.clock.update(s);
    if (before !== undefined && s.status === "playing") hintAfterJump(f, Math.abs((f.clock.read(s.recv).posMs ?? before) - before));
    if (s.status === "playing") {
      // nobody answered the card, the video was paused and goes on: it may ask again
      if (f.phase === "declined" && f.ignored && f.playingSince === undefined) askAgain(f);
      f.playingSince ??= s.recv;
    } else if (f.phase === "new" || f.phase === "declined") f.playingSince = undefined;
    if (s.status === "stopped" || s.status === "closed") {
      endFollow("the video stopped");
      return;
    }
    pushClock();
  }

  /** Back to "not decided yet": the clock tick looks at the rules again. */
  function askAgain(x: Followed): void {
    x.phase = "new";
    x.reason = undefined;
    x.ignored = false;
    x.checkAt = undefined;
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
    if (x.checking || Date.now() < (x.checkAt ?? 0)) return;
    x.checking = true;
    x.checkAt = Date.now() + RECHECK_MS;
    try {
      const known = await svc.known(x.key);
      if (f !== x || x.phase !== "new") return;
      if (known) {
        // subtitles are only kept for a video after the person's yes: on at once, nothing searched
        showSubs(x, known, false);
        return;
      }
      if (!x.forced) {
        if (!enabled()) {
          x.phase = "declined";
          return;
        }
        // the rules for a card that comes by itself (length, music, video sites, "Don't offer for ...")
        const where = await siteOf(x);
        if (f !== x || x.phase !== "new") return;
        // it plays in a tab nobody looks at, and names a channel or an artist, as YouTube and music sites do: which site
        // it is shows when its tab is in front, so the card waits for that
        if (!where.seen && x.session.artist.trim()) return;
        x.site = where.site;
        const s = handle.settings.get();
        const why = offerRule({ kind: sourceOf(x.session.app).kind, appName: x.browser ?? sourceOf(x.session.app).name, ...(x.session.type ? { type: x.session.type } : {}), endMs: x.session.end, playedMs: Date.now() - (x.playingSince ?? Date.now()), ...(x.site ? { site: x.site } : {}), minMinutes: s.overlayMinMinutes, videoSites: s.overlayVideoSites, muted: s.overlayMuted });
        if (why === "wait") return;
        if (why) {
          x.phase = "declined";
          x.reason = why;
          log(`not offered by itself (${why})`);
          return;
        }
        const ask = await svc.mayAsk(x.key);
        if (f !== x || x.phase !== "new") return;
        if (!ask) {
          x.phase = "declined";
          log("not offered by itself (answered before, or ignored a few times)");
          return;
        }
      }
      x.phase = "asking";
      await showCard("asking", askPatch(x));
    } finally {
      x.checking = false;
    }
  }

  /** The asking card: where it plays, and its quiet "Don't offer for <the site | the app>". */
  function askPatch(x: Followed): Record<string, unknown> {
    return { source: x.browser ?? "", mute: muteName(x.site, x.browser ?? sourceOf(x.session.app).name) };
  }

  /**
   * The video site named by the playing tab's title (" - YouTube" ...), from the window title only, never the address.
   * seen: a window shows the playing tab (a browser's window is titled after its tab in front).
   */
  async function siteOf(x: Followed): Promise<{ site?: string; seen: boolean }> {
    if (sourceOf(x.session.app).kind !== "browser") return { seen: true };
    const list = reader ? await reader.windows() : [];
    const all = list.length ? list : windows;
    const player = findPlayerWindow(all, x.session, sourceOf(x.session.app));
    const seen = !!player && tabShows(player.title, x.session.title);
    const site = platformOf(seen ? pageTitleOf(player.title) : x.session.title);
    // no list of windows at all: nothing says the tab is hidden
    return { ...(site ? { site } : {}), seen: seen || !all.length };
  }

  // ------------------------------------------------------------------------------------------- the handle

  /**
   * While subtitles show: a pointer that moves over the video shows the handle (the page hides it 2.5 s after the last
   * move, like a player's own controls). The surface only covers the bottom of the video and lets the mouse through, so
   * the app looks at the pointer itself (a cheap position read) and tells the page.
   */
  function watchPointer(): void {
    if (!showing(f) || f.hidden || !surface?.visible()) return;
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
    if (showing(f) && !f.hidden && surface && !surface.visible()) surface.show();
  }

  function cardBounds(player: WindowInfo | undefined, state: string): { x: number; y: number; width: number; height: number } {
    const base = CARD_SIZES[state] ?? CARD_SIZES.default!;
    const size = { width: base.width, height: FITTED.has(state) ? Math.min(CARD_MAX_HEIGHT, Math.max(base.height, cardHeight)) : base.height };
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
    cardHeight = 0;
    card.setBounds(cardBounds(f?.player, state));
    await card.push({ strings: strings(), lang: handle.settings.get().uiLang, rearm: true, lingerMs: CARD_LINGER_MS, state, ...patch });
    await fitCard(state);
    card.show();
    const b = card.alive() ? card.win.getBounds() : undefined;
    log(`card: ${state}${b ? ` at ${b.x},${b.y} ${b.width}x${b.height}` : ""}${f?.player ? "" : " (no player window: the screen with the mouse)"}`);
  }

  /**
   * A card that says whole sentences is as tall as its text needs, in whatever language: the page says how tall that
   * is (at the card's width), and the window follows, still at the player's bottom-right corner.
   */
  async function fitCard(state: string): Promise<void> {
    if (!FITTED.has(state) || !card?.alive()) return;
    const need = await card.evaluate<number>("window.subtitly && window.subtitly.height ? window.subtitly.height() : 0").catch(() => 0);
    if (cardState !== state || !card.alive() || !(need > 0)) return;
    cardHeight = Math.ceil(need);
    card.setBounds(cardBounds(f?.player, state));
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
    if (x.phase === "on" || x.phase === "searching") return;
    if (x.phase === "working") await showCard("working", workPatch(x));
    else if (x.phase === "confirm" && x.matched) await showCard("confirm", { matched: x.matched });
    else if (x.phase === "paid" && x.paid) await showPaid(x, x.paid);
    else if (x.phase === "platform") await showCard("platform", { browser: x.browser ?? "" });
    else if (x.phase === "none") await showNone(x);
    else if (x.phase === "failed") await showFailed(x);
    else {
      x.phase = "asking";
      await showCard("asking", askPatch(x));
    }
  }

  function onCardCommand(cmd: string): void {
    const x = f;
    if (cmd === "close" || cmd === "timeout") {
      if (x && x.phase === "asking") {
        x.phase = "declined";
        // its x is an answer; a card that only timed out is not (the person may not even have seen it)
        x.ignored = cmd === "timeout";
        void (x.ignored ? svc.markIgnored(x.key) : svc.markAnswered(x.key));
      }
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
    else if (cmd === "no" && (x.phase === "confirm" || x.phase === "paid")) void rejectFor(x);
    else if (cmd === "make" && x.phase === "paid") void makeFor(x);
    // the price of "from the sound" was on the button: that click is the yes for it
    else if (cmd === "sound" && (x.phase === "none" || x.phase === "failed" || x.phase === "paid")) void soundFor(x);
    // a player without a length: one free look at the page, then the price
    else if (cmd === "measure" && (x.phase === "none" || x.phase === "failed")) void measureFor(x);
    else if (cmd === "stop" && x.phase === "working") stopFor(x);
    // "Try again": the search once more (the address is read again: the video's tab may be in front now)
    else if (cmd === "again" && (x.phase === "none" || x.phase === "failed")) void findFor(x);
    else if (cmd === "settings") o.showApp?.("/settings");
    else if (cmd === "app") o.showApp?.();
    else if (cmd.startsWith("pick:")) void pickFor(x, Number(cmd.slice(5)));
    else if (cmd === "elsewhere") {
      const q = `${guessTitles(x.session.title)[0]?.title ?? x.session.title} subtitles ${languageName(handle.settings.get().subtitleLang, handle.settings.get().uiLang)}`;
      o.openExternal(`https://duckduckgo.com/?q=${encodeURIComponent(q)}`);
    } else if (cmd === "file") void pickFile(x);
  }

  async function videoOf(x: Followed): Promise<OverlayVideo> {
    let url: string | undefined;
    let pageTitle: string | undefined;
    let guess = false;
    if (sourceOf(x.session.app).kind === "browser") {
      const source = sourceOf(x.session.app);
      const list = reader ? await reader.windows() : [];
      const all = list.length ? list : windows;
      const player = findPlayerWindow(all, x.session, source);
      if (player && tabShows(player.title, x.session.title)) {
        // the address bar names the playing page when the tab in front is the one that plays (its title is the window's)
        pageTitle = pageTitleOf(player.title);
        if (reader) url = normalizeAddress(await reader.url(player.hwnd));
      } else if (reader && !test) {
        // no window is titled after the video: a site that names its media itself (an episode's name under the series'
        // tab), or it plays in a tab behind. The address in front is read as a guess: it is used only where what is
        // found there can be checked against the length of what plays, and never for a search by title.
        // (Never in an automated test: a test run follows only its own player, and the window in front of that browser
        // may be one of the person who uses this PC. A test hands its guess in with setAddress.)
        const front = guessPlayerWindow(all, source);
        if (front) url = normalizeAddress(await reader.url(front.hwnd));
        guess = !!url;
      }
      if (!url && test && testAddress) {
        url = normalizeAddress(testAddress);
        guess = !!url && testAddressGuess;
      }
    }
    const platform = platformOf(pageTitle ?? x.session.title, guess ? undefined : url);
    return { key: x.key, rawTitle: x.session.title, guesses: guessTitles(x.session.title, guess ? undefined : url), ...(url ? { url } : {}), ...(guess ? { urlGuess: true } : {}), ...(x.session.end > 0 ? { durationSec: x.session.end / 1000 } : {}), ...(platform ? { platform } : {}) };
  }

  async function findFor(x: Followed): Promise<void> {
    x.phase = "searching";
    x.turnedDown = false;
    x.failure = undefined;
    x.sound = undefined;
    void svc.markAnswered(x.key);
    await showCard("searching");
    x.abort = new AbortController();
    try {
      x.video = await videoOf(x);
      log(`looking for subtitles${x.video.url ? (x.video.urlGuess ? " (the address in front, as a guess)" : " (address read)") : ""}${x.video.platform ? " (a video site's page)" : ""}`);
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
    } else if (r.state === "paid" && r.option.route === "translate") await showPaid(x, r.option);
    else if (r.state === "platform") {
      x.phase = "platform";
      await showCard("platform", { browser: x.browser ?? "" });
    } else if (r.state === "failed") {
      x.failure = r.failure;
      await showFailed(x);
      // nothing found (or only the sound is left, whatever fetches it): the card that offers the sound with its price
    } else await showNone(x);
  }

  /** The site of an address that is only a guess (the tab in front): it is named before the click that would open it. */
  const guessedSite = (v: OverlayVideo | undefined): string | undefined => (v?.urlGuess ? siteName(v.url) : undefined);

  /** The sound offer in the interface language, for the card, the Home page and the tray. */
  function soundView(offer: SoundOffer | undefined, v?: OverlayVideo): SoundView | undefined {
    if (!offer) return undefined;
    const ui = handle.settings.get().uiLang;
    const site = guessedSite(v);
    if (offer.state === "ready") return { state: "ready", price: fmtEur(offer.option.estimateEur, ui), max: fmtEur(offer.option.maxEur, ui), ...(site ? { site } : {}) };
    if (offer.state === "blocked") return { state: "blocked", block: offer.block, price: fmtEur(offer.option.estimateEur, ui), ...(offer.capEur !== undefined ? { cap: fmtEur(offer.capEur, ui) } : {}), ...(offer.leftEur !== undefined ? { left: fmtEur(offer.leftEur, ui) } : {}) };
    if (offer.state === "measure") return { state: "measure" };
    // a video site whose page nothing reads, or a build without the page reader: no sound and nothing useful to say
    if (offer.why === "platform" || offer.why === "unavailable") return undefined;
    return { state: "no", why: offer.why };
  }

  /** Work out "from the sound" for this video anew (the monthly limit and the key are looked at every time). */
  async function refreshSound(x: Followed): Promise<void> {
    x.video ??= await videoOf(x);
    const offer = await svc.sound(x.video);
    if (f === x) x.sound = offer;
  }

  async function showPaid(x: Followed, option: PaidOption): Promise<void> {
    x.phase = "paid";
    x.paid = option;
    const ui = handle.settings.get().uiLang;
    await showCard("paid", { route: option.route, rest: !!option.rest, price: fmtEur(option.estimateEur, ui), max: option.maxEur ? fmtEur(option.maxEur, ui) : "", fromLang: option.fromLang ? languageName(option.fromLang, ui) : "", matched: option.matched ?? "" });
  }

  /**
   * No subtitles to show (nothing found, "No", "Wrong subtitles?", a stopped job): other files of the title when there
   * are some, and always the sound with its price, or the one sentence that says why it cannot be had.
   */
  async function showNone(x: Followed, note = ""): Promise<void> {
    x.phase = "none";
    x.alternatives = x.video ? svc.alternatives(x.video) : [];
    await refreshSound(x);
    if (f !== x) return;
    const sound = soundView(x.sound, x.video) ?? null;
    if (sound?.state === "no") log(`no sound for this video (${sound.why})`);
    if (x.alternatives.length) await showCard("pick", { sound, early: early(x), alternatives: x.alternatives.map((a) => ({ name: a.name, site: a.site, lang: a.lang ? languageName(a.lang, handle.settings.get().uiLang) : "" })) });
    else await showCard("none", { other: !!x.turnedDown, sound, early: early(x), note });
  }

  /** A video this long gets its first minutes over the picture while the rest is still being made (the card says so). */
  const early = (x: Followed): boolean => (x.video?.durationSec ?? 0) >= EARLY_FROM_SEC;

  /** A paid job did not finish: why, in the plain words of its error, and what helps (the sound again when it still can). */
  async function showFailed(x: Followed): Promise<void> {
    x.phase = "failed";
    x.progress = undefined;
    const fail = x.failure ?? { code: "generic", fix: "retry" as const };
    log(`could not make subtitles (${fail.code})`);
    await refreshSound(x);
    if (f !== x) return;
    const ui = handle.settings.get().uiLang;
    // the address was the tab in front, as a guess, and the video was not there: it plays in another tab
    const front = !!x.video?.urlGuess && (fail.code === "pageOtherVideo" || fail.code === "pageNoVideo");
    await showCard("failed", { code: fail.code, fix: fail.fix, front, cap: fail.capEur !== undefined ? fmtEur(fail.capEur, ui) : "", left: fail.leftEur !== undefined ? fmtEur(fail.leftEur, ui) : "", sound: soundView(x.sound, x.video) ?? null });
  }

  /** What the working card shows: the step, how far, and the first minutes once they are over the video. */
  function workPatch(x: Followed): Record<string, unknown> {
    const p = x.progress;
    return { percent: p?.percent ?? 0, step: x.step ?? "start", ...partMinutes(x) };
  }

  /** How many minutes are over the video while the rest is made, and whether they are the first ones or the ones from where the person is. */
  function partMinutes(x: Followed): { minutes: number; next: boolean } {
    if (!x.partialUntil) return { minutes: 0, next: false };
    const from = x.partialFrom ?? 0;
    return { minutes: Math.max(1, Math.round((x.partialUntil - from) / 60_000)), next: from >= 60_000 };
  }

  /** The step of a paid job in the card's words: the page, the sound, listening, translating, saving. */
  function stepOf(p: PaidProgress): string {
    if (p.step === "find") return "page";
    // fetching the sound, until the step reports how far the listening is
    if (p.step === "read") return (p.detail?.key === "detail.streamAudio" || p.detail?.key === "detail.urlAudio") && !p.measured ? "sound" : "listen";
    if (p.step === "translate") return "translate";
    return p.step === "save" ? "save" : "start";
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
    x.paid = undefined;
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

  /** The translation whose price the card showed ("Make them"). */
  async function makeFor(x: Followed): Promise<void> {
    if (!x.video) return;
    const v = x.video;
    await runPaid(x, (on) => svc.makePaid(v, on));
  }

  /** "From the sound", after the click on its price (the card, the Home page, the tray). */
  async function soundFor(x: Followed): Promise<void> {
    // (a guessed address is read anew: the person may have brought the video's tab in front since)
    if (!x.video || x.video.urlGuess) {
      const named = guessedSite(x.video);
      x.video = await videoOf(x);
      if (f !== x) return;
      const site = guessedSite(x.video);
      if (site && site !== named) {
        // the click was the yes for the site the card named, and another one is in front now: nothing of it is opened,
        // the card names it and asks again
        log("from the sound: another site is in front than the one the card named, asking again");
        await showNone(x);
        return;
      }
    }
    const v = x.video;
    log("from the sound: started after the click on its price");
    // where the person is in the video: a long one gets the minutes from there first
    const at = x.clock.hasTimeline() ? (x.clock.read(Date.now()).posMs ?? 0) / 1000 : 0;
    await runPaid(x, (on) => svc.makeSound(v, on, at));
  }

  /**
   * "See the price" for a player that does not say how long its video is: the page is opened once, hidden and free, to
   * find that out; then the usual card with the price shows, and only a click on that price starts anything paid.
   */
  async function measureFor(x: Followed): Promise<void> {
    if (!x.video) x.video = await videoOf(x);
    const v = x.video;
    x.phase = "searching";
    x.failure = undefined;
    log("from the sound: reading the page for the video's length (free)");
    await showCard("searching");
    x.abort = new AbortController();
    const r = await svc.measureSound(v, x.abort.signal);
    if (f !== x || x.phase !== "searching") return;
    await outcome(x, r);
  }

  /** Stop on the working card: the job ends, what was already heard stays paid, nothing more is. */
  function stopFor(x: Followed): void {
    if (!x.video) return;
    x.stopped = true;
    log("paid job stopped by the person");
    svc.stopPaid(x.video);
  }

  /**
   * One paid job from the click to the subtitles: the card says which step and how far; the first minutes go over the
   * video as soon as they are translated, the whole result replaces them when it is done.
   */
  async function runPaid(x: Followed, start: (on: (p: PaidProgress) => void) => Promise<Awaited<ReturnType<typeof svc.find>>>): Promise<void> {
    x.phase = "working";
    x.progress = { percent: 0 };
    x.step = undefined;
    x.partialUntil = undefined;
    x.partialFrom = undefined;
    x.failure = undefined;
    x.stopped = false;
    const startedAt = Date.now();
    await showCard("working", workPatch(x));
    const r = await start((p) => {
      if (f !== x || x.phase !== "working") return;
      // the whole job only moves forward: a moment between two steps does not take the bar back
      x.progress = { ...p, percent: Math.max(p.percent, x.progress?.percent ?? 0) };
      if (p.partial && x.partialUntil && p.partial.untilMs !== x.partialUntil) {
        // the next part followed: more minutes over the video, without a word (the card's count goes up)
        showPartial(x, p.partial.subs, p.partial.untilMs, p.partial.fromMs ?? 0, false);
        if (cardState === "working") void showCard("working", workPatch(x));
      } else if (p.partial && !x.partialUntil) {
        log(`${p.partial.fromMs ? "the minutes being watched" : "the first minutes"} are over the video ${((Date.now() - startedAt) / 1000).toFixed(0)} s after the click`);
        showPartial(x, p.partial.subs, p.partial.untilMs, p.partial.fromMs ?? 0);
        // the person can watch now: the card says so for a moment and then leaves the picture free (the Home page and
        // the tray still show how far the rest is, and "Subtitles on" comes when it is done)
        setTimeout(() => {
          if (f === x && x.phase === "working" && cardState === "working") closeCard("the first minutes are on");
        }, FIRST_MINUTES_CARD_MS).unref?.();
      }
      const stepChanged = !!p.step && stepOf(p) !== x.step;
      if (p.step && stepChanged) {
        x.step = stepOf(p);
        log(`paid job: ${x.step}`);
      }
      // (a new step or the first minutes: another sentence, so the card is fitted again)
      void card?.push(workPatch(x)).then(() => (stepChanged || p.partial ? fitCard("working") : undefined));
    });
    if (f !== x) return;
    x.progress = undefined;
    if (r.state === "found") {
      log(`subtitles made ${((Date.now() - startedAt) / 1000).toFixed(0)} s after the click`);
      showSubs(x, r.subs, true);
    } else if (r.state === "paid" && r.option.rest) {
      // the film was heard, the translation of the rest costs more than the yes still covered: the lines already made
      // stay over the video, and the card asks for the rest with its price (one click finishes it)
      log("the translation that is left needs a new yes");
      x.partialUntil = undefined;
      await showPaid(x, r.option);
    } else if (r.state === "paid") {
      // dearer than approved: the new price, asked again (nothing was paid)
      hidePartial(x);
      if (r.option.route === "translate") await showPaid(x, r.option);
      else await showNone(x);
    } else if (x.stopped) {
      x.stopped = false;
      hidePartial(x);
      await showNone(x, strings()["overlay.stopped"] ?? "");
    } else {
      hidePartial(x);
      x.failure = r.state === "failed" ? r.failure : { code: "generic", fix: "retry" };
      await showFailed(x);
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

  /** The first minutes, while the rest is still being made: over the video now, the card keeps reporting. */
  function showPartial(x: Followed, subs: FoundSubs, untilMs: number, fromMs = 0, first = true): void {
    x.subs = subs;
    x.partialUntil = untilMs;
    x.partialFrom = fromMs > 0 ? fromMs : undefined;
    if (!first) {
      // more minutes for subtitles that are already over the video: only the lines change (hidden stays hidden)
      void surface?.push({ cues: subs.cues, note: noteFor(x) });
      pushClock();
      return;
    }
    x.hidden = false;
    const s = ensureSurface(x);
    void s.push({ cues: subs.cues, strings: strings(), offsetMs: x.offsetMs, visible: true, pill: false, note: noteFor(x) });
    flashHandle(x);
    pushClock();
    placeAt = 0;
    void place().then(() => {
      if (f === x && !x.hidden && showing(x)) surface?.show();
    });
  }

  /** The job that made the first minutes did not finish: they go again (half a film of subtitles helps nobody). */
  function hidePartial(x: Followed): void {
    if (!x.partialUntil) return;
    x.partialUntil = undefined;
    x.subs = undefined;
    surface?.hide();
    void surface?.push({ visible: false, pill: false, cues: [] });
  }

  function showSubs(x: Followed, subs: FoundSubs, announce: boolean): void {
    x.subs = subs;
    x.phase = "on";
    x.partialUntil = undefined;
    x.progress = undefined;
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

  /**
   * Firefox tells Windows where a jump goes when it starts, and nothing when the picture goes on: the subtitles then run
   * early by the time the player needed to load. Nothing here can see that, but a pause and a play set it right, so the
   * handle says that, once per video. Chromium browsers report the moment the picture goes on.
   */
  function hintAfterJump(x: Followed, jumpedMs: number): void {
    if (jumpedMs < JUMP_MS || x.jumpHinted || x.browser !== "Firefox" || !showing(x) || x.hidden || !x.clock.hasTimeline()) return;
    x.jumpHinted = true;
    void surface?.push({ flash: { ms: HANDLE_FLASH_UNCERTAIN_MS, hint: strings()["overlay.jumpHint"] ?? "", warn: false } });
  }

  function noteFor(x: Followed): string {
    if (!x.clock.hasTimeline()) return strings()["overlay.counted"] ?? "";
    // the video is past the minutes that are ready: say so instead of showing nothing without a word
    const pos = x.clock.read(Date.now()).posMs ?? 0;
    const at = pos - x.offsetMs;
    return x.partialUntil && x.phase === "working" && (at > x.partialUntil || at < (x.partialFrom ?? 0)) ? strings()["overlay.restComing"] ?? "" : "";
  }

  function pushClock(): void {
    if (!showing(f) || !surface) return;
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
    if (!showing(x) || x.hidden) return;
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
    if (!showing(x) || !x.hidden) return;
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
      if (f.phase === "confirm" || f.phase === "paid" || f.phase === "none" || f.phase === "platform" || f.phase === "working" || f.phase === "failed") void cardForPhase(f);
      else if (f.phase !== "searching") void findFor(f);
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
    const sound = soundView(x.sound, x.video);
    const asks = x.phase === "asking" || x.phase === "confirm" || x.phase === "paid" || x.phase === "none" || x.phase === "platform" || x.phase === "failed";
    const base = { supported, mode, playing: { app: x.browser ?? sourceOf(x.session.app).name, title: x.session.title, status: x.session.status }, offsetMs: x.offsetMs, canAsk: x.phase === "declined" || ((asks || x.phase === "working") && !card?.visible()) };
    if (x.phase === "on") return { ...base, state: x.hidden ? "hidden" : "showing", lines: x.subs?.cues.length ?? 0, source: x.subs?.name ?? "", uncertain: x.subs?.timing === "uncertain" || !x.clock.hasTimeline() };
    if (x.phase === "working") return { ...base, state: "working", work: { percent: x.progress?.percent ?? 0, step: x.step ?? "start", ...(x.partialUntil ? partMinutes(x) : {}) } };
    if (x.phase === "confirm") return { ...base, state: "confirm", ...(x.matched ? { matched: x.matched } : {}) };
    if (x.phase === "none") return { ...base, state: "none", ...(x.turnedDown ? { other: true } : {}), ...(sound ? { sound } : {}) };
    if (x.phase === "failed") return { ...base, state: "failed", failure: { code: x.failure?.code ?? "generic", fix: x.failure?.fix ?? "retry" }, ...(sound ? { sound } : {}) };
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
        if (showing(x)) nudge(x, name === "later" ? 1 : -1);
        return;
      case "sound":
        // the Home page's and the tray's "from the sound": the price was on the button
        if (x && (x.phase === "none" || x.phase === "failed" || x.phase === "paid")) await soundFor(x);
        return;
      case "measure":
        // "See the price" on the Home page, for a player without a length: one free look at the page
        if (x && (x.phase === "none" || x.phase === "failed")) await measureFor(x);
        return;
      case "stop":
        if (x && x.phase === "working") stopFor(x);
        return;
      case "settings":
        o.showApp?.("/settings");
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
        x.partialUntil = undefined;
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
    const on = showing(f);
    // no subtitles for what plays, and the sound has a price: one click here too (the price is in the label)
    const sound = f && (f.phase === "none" || f.phase === "failed") ? soundView(f.sound, f.video) : undefined;
    return [
      { label: t("tray.overlayGet"), click: offerNow, enabled: supported },
      ...(sound?.state === "ready" ? [{ label: `${t("tray.overlaySound").replace("{price}", sound.price)}${sound.site ? ` · ${sound.site}` : ""}`, click: () => void action("sound") }] : []),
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
      following: f ? { key: f.key, title: f.session.title, phase: f.phase, offsetMs: f.offsetMs, hidden: f.hidden, cues: f.subs?.cues.length ?? 0, clock: f.clock.read(Date.now()), partialUntil: f.partialUntil ?? 0, partialFrom: f.partialFrom ?? 0, percent: f.progress?.percent ?? 0, failure: f.failure?.code ?? "", sound: f.sound?.state ?? "" } : null,
      surface: surface ? { visible: surface.visible(), bounds: surface.alive() ? surface.win.getBounds() : null } : null,
      card: card ? { visible: card.visible(), state: cardState } : null,
    }),
  };
  svc.attachPanel({ status, action });
  // automated tests (SUBTITLY_TEST) drive it from the main process: the hidden windows, the commands, a file for the video
  if (test) (globalThis as { __subtitlyOverlay?: unknown }).__subtitlyOverlay = { control, surface: () => surface, card: () => card, onEvent, onCardCommand, onSurfaceCommand, useFile: (p: string) => (f ? pickFile(f, p) : Promise.resolve()), menuItems: (t: (k: string) => string) => menuItems(t), setPointer: (p: { x: number; y: number }) => (pointerAt = () => p), setAddress: (url: string | undefined, guess = false) => ((testAddressGuess = guess), (testAddress = url)) };
  current = control;
  return control;
}
