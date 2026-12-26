/**
 * The page reader: how "from the sound" reaches a video that plays in ANY browser, Firefox included, with no extension.
 *
 * The overlay knows what plays (Windows' media session) and, after the person's click, the page's address. The sound
 * itself is the video's own stream, so somebody has to see which stream the page's player loads. The browser extension
 * does that inside Chromium browsers; here the app does it itself: it opens the same address a second time in its own
 * hidden, muted window, watches what that window requests (HLS, DASH, a plain video file; in iframes too), starts the
 * player if it waits for a click (with events made by script: the page never gets a real user gesture), and hands the streams it saw to the job engine (helper jobs.ts runPage), which takes
 * the one whose length is the video's and listens to it through safe-net.ts like any page stream. Then the window is
 * gone. No audio is ever recorded: nothing here touches a sound device.
 *
 * The page is untrusted, and it is opened only after the person clicked the price:
 *   - its own in-memory session: none of the person's cookies or sign-ins, nothing kept afterwards (storage, cache and
 *     connections are cleared when the window closes), no HTTP cache on disk;
 *   - sandboxed, context-isolated, no Node, no bridge: the page cannot call the app. A preload that exposes nothing
 *     (page-preload.ts) puts a few lines into every frame before the page's first script (page-scripts.ts: no print
 *     dialog, no file picker; the extension's own page hook); the app only ever asks them what they saw, and treats
 *     every answer as untrusted data;
 *   - every request goes through the helper's checked proxy (safe-proxy.ts): this PC and the local network are refused,
 *     by address, after a redirect and whatever a name resolves to (the engine does no lookups of its own); an IP
 *     literal or a local name is cancelled before it even gets there; only http(s) and WebSocket addresses load;
 *     WebRTC may use no socket outside that proxy;
 *   - every permission is denied (camera, microphone, location, notifications, full screen, opening other programs...),
 *     popups and downloads are refused, leaving the site after a click is stopped; every document of the page is
 *     opened under a sandbox policy the app adds (page-streams.ts PAGE_SANDBOX), so no message box, no print dialog
 *     and no file picker can ever come up on the person's screen, whatever the page's scripts try;
 *   - muted from the first moment, never shown, never focusable, no taskbar button; it does not sign in, does not
 *     answer a "not a robot" check and does not get around a paywall: a page that wants one of those is reported as
 *     such and nothing more happens;
 *   - a hard time limit: the window is destroyed when it ends, whatever the page does.
 * The log names no address, no title and no stream (as the rest of the overlay): only what kind of thing happened.
 */
import { BrowserWindow, type OnBeforeSendHeadersListenerDetails, type OnHeadersReceivedListenerDetails, type Session, type WebContents, type WebFrameMain, session } from "electron";
import { type NetPolicy, type PageReading, type PageStreamCandidate, type SafeProxy, hostOk, startSafeProxy, urlOk } from "@subtitly/helper";
// the extension's page hook, as text: the same file the extension runs in every page (bundled by the build, see raw.d.ts)
import HOOK from "../../../extension/src/hook.js?raw";
import { CLICK, DRAIN, DRAIN_INSTALL, GUARDS, PLAY_ALL } from "./page-scripts.js";
import { CHALLENGE_URL, type PageSigns, StreamBook, keptHeaders, kindOfType, kindOfUrl, pageProblem, plainUserAgent, sameSite, withPageSandbox } from "./page-streams.js";

export interface PageReaderOptions {
  /** This app's own ports on 127.0.0.1 (the helper's server): no page may ever reach them. */
  selfPorts: number[];
  /** Automated tests: the name lookup and what counts as private (safe-net.ts testNetPolicy). */
  net?: Omit<NetPolicy, "allowOrigin" | "selfPorts">;
  log(line: string): void;
  /** The hard time limit of one reading (ms). */
  limitMs?: number;
  /** The window's preload file (dist/page-preload.cjs): the guards and the page hook, in place before the page's scripts. */
  preload?: string;
}

/** What one reading did, for the tests (numbers only: nothing about the page). */
export interface ReadStats {
  /** the hidden window was made, and is gone again */
  opened: boolean;
  closed: boolean;
  ms: number;
  popupsRefused: number;
  downloadsRefused: number;
  permissionsRefused: number;
  navigationsStopped: number;
  /** requests refused because they pointed at this PC or the local network (cancelled at once, or by the proxy) */
  localRefused: number;
  clicks: number;
  streams: number;
  endedBy: "stream" | "limit" | "quiet" | "failed" | "protected" | "stopped" | "local" | "";
}

/** One reading may take this long, whatever the page does. */
export const READ_LIMIT_MS = 60_000;
const TICK_MS = 400;
/** After the page is there: play() on what is there, then clicks where a person would click: three quick ones, then slower. */
const PLAY_AFTER_MS = 2000;
const CLICK_EVERY_MS = 2500;
const QUICK_CLICKS = 3;
const SLOW_CLICK_EVERY_MS = 6000;
const MAX_CLICKS = 6;
/** Nothing played and nothing loaded this long after the last click: the page has no video for us... */
const QUIET_AFTER_CLICKS_MS = 6000;
/**
 * ...but not before this long after it was opened, and never while it is still loading (then the time limit decides). The
 * person is watching a video on this very page, so "no video" is far more often a slow player than the truth.
 */
const PATIENCE_MS = 35_000;
/** Streams were seen, none was taken, and nothing new came for this long (an advert break is shorter). */
const STALE_MS = 30_000;
/** The player asked for a key system (DRM) and no readable stream followed. */
const DRM_GRACE_MS = 5000;
/** How long after the time limit the last guard waits before it ends a reading that did not end by itself. */
const LAST_GUARD_MS = 15_000;
const PARTITION = "subtitly-page-reader";
/** The kinds of request a stream is asked for with (the extension watches the same three). */
const STREAM_REQUESTS = new Set(["xhr", "media", "other"]);

interface Run {
  stats: ReadStats;
  book: StreamBook;
  signs: PageSigns;
  policy: NetPolicy;
  /** the host the main frame is loading right now (a refusal of it means "the page itself is local") */
  mainHost: string;
  localMain: boolean;
  /** requests of the page's player (script, media) that got no answer at all: the connection, not the page */
  netFailed: number;
  recent: Map<number, Record<string, string>>;
  onStream(): void;
}

export class PageReader {
  private queue: Promise<unknown> = Promise.resolve();
  private ses: Session | undefined;
  private current: Run | undefined;
  /** the hidden window of the reading that runs now */
  private win: BrowserWindow | undefined;
  private lastStats: ReadStats | undefined;
  private readonly userAgent = plainUserAgent(process.versions.chrome ?? "", process.platform);

  constructor(private readonly o: PageReaderOptions) {}

  /** For the tests: what the last reading did. */
  stats(): ReadStats | undefined {
    return this.lastStats;
  }

  /**
   * Open the page hidden and say which streams its player loads. `accept` is asked whenever new streams show up: the
   * index of the one to listen to ends the reading at once. One page at a time; a second call waits for the first.
   */
  read(pageUrl: string, r: { signal: AbortSignal; accept(candidates: PageStreamCandidate[]): Promise<number | undefined> }): Promise<PageReading> {
    const run = this.queue.then(() => this.guarded(pageUrl, r));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * One reading under a last guard of its own: whatever happens inside (a step of Electron's that never answers), the
   * caller gets an answer a little after the time limit, and the window is gone.
   */
  private guarded(pageUrl: string, r: { signal: AbortSignal; accept(candidates: PageStreamCandidate[]): Promise<number | undefined> }): Promise<PageReading> {
    const limitMs = (this.o.limitMs ?? READ_LIMIT_MS) + LAST_GUARD_MS;
    return new Promise<PageReading>((resolve, reject) => {
      const guard = setTimeout(() => {
        this.o.log("page reader: did not end by itself; its window is closed");
        this.current = undefined;
        try {
          if (this.win && !this.win.isDestroyed()) this.win.destroy();
        } catch {
          /* already gone */
        }
        resolve({ candidates: [], problem: "failed" });
      }, limitMs);
      this.readNow(pageUrl, r).then(
        (v) => {
          clearTimeout(guard);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(guard);
          // stopped by the caller: its own error; anything else is a page that could not be read
          if (r.signal.aborted) reject(e instanceof Error ? e : new Error(String(e)));
          else resolve({ candidates: [], problem: "failed" });
        },
      );
    });
  }

  /** The reader's own session: in memory only, locked down, its requests watched. Made once, cleared after every page. */
  private session(): Session {
    if (this.ses) return this.ses;
    const ses = session.fromPartition(PARTITION, { cache: false });
    const refusePermission = (): boolean => {
      if (this.current) this.current.stats.permissionsRefused += 1;
      return false;
    };
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(refusePermission()));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setUserAgent(this.userAgent);
    ses.setSpellCheckerEnabled(false);
    ses.on("will-download", (e) => {
      e.preventDefault();
      if (this.current) this.current.stats.downloadsRefused += 1;
    });
    ses.webRequest.onBeforeRequest((d, cb) => {
      const run = this.current;
      const u = d.url;
      if (/^(data|blob|about):/i.test(u)) return cb({});
      // nothing but web addresses: no file:, no other program's protocol
      if (!run || !/^(https?|wss?):\/\//i.test(u)) return cb({ cancel: true });
      // this PC or the local network by the address alone: cancelled here, before any connection (the proxy checks the
      // names: what they resolve to, at the moment of connecting)
      if (!urlOk(u.replace(/^ws/i, "http"), run.policy)) {
        run.stats.localRefused += 1;
        if (d.resourceType === "mainFrame") run.localMain = true;
        return cb({ cancel: true });
      }
      if (CHALLENGE_URL.test(u)) run.signs.challenge = true;
      cb({});
    });
    ses.webRequest.onBeforeSendHeaders((d, cb) => {
      this.sawRequest(d);
      cb({ requestHeaders: d.requestHeaders });
    });
    // a request of the player that the network dropped (no answer at all): when nothing of a video is seen in the end,
    // the page is told apart from one that simply has no video ("the page didn't open", which can be tried again)
    ses.webRequest.onErrorOccurred((d) => {
      const run = this.current;
      if (!run || d.fromCache) return;
      if (STREAM_REQUESTS.has(d.resourceType) && /ERR_(CONNECTION|INTERNET|NETWORK|NAME_NOT_RESOLVED|TIMED_OUT|EMPTY_RESPONSE|SOCKET|ADDRESS_UNREACHABLE)/.test(d.error)) run.netFailed += 1;
    });
    ses.webRequest.onHeadersReceived((d, cb) => {
      this.sawAnswer(d);
      // every document of the page (and of its frames) is opened sandboxed: no dialogs, no print, no popups, no downloads
      if (d.resourceType === "mainFrame" || d.resourceType === "subFrame") return cb({ responseHeaders: withPageSandbox(d.responseHeaders) });
      cb({});
    });
    this.ses = ses;
    return ses;
  }

  private sawRequest(d: OnBeforeSendHeadersListenerDetails): void {
    const run = this.current;
    if (!run) return;
    const headers = keptHeaders(d.requestHeaders);
    run.recent.set(d.id, headers);
    if (run.recent.size > 400) run.recent.delete(run.recent.keys().next().value as number);
    // what a player asks for: a script's request, a media element's, or another fetch; never the page itself, a frame, a
    // script or a picture (a page's own address can have "m3u8" in it, as a demo player's "?src=...m3u8" has)
    if (!STREAM_REQUESTS.has(d.resourceType)) return;
    const kind = kindOfUrl(d.url);
    if (!kind) return;
    // a video file a script asked for is one piece of a stream; only a media element's own request is the video
    run.book.add({ url: d.url, kind, via: "request", headers, ...(frameUrlOf(d) ? { frameUrl: frameUrlOf(d) as string } : {}), weak: kind === "media" && d.resourceType !== "media" });
    run.onStream();
  }

  private sawAnswer(d: OnHeadersReceivedListenerDetails): void {
    const run = this.current;
    if (!run) return;
    if (d.resourceType === "mainFrame") run.signs.status = d.statusCode;
    if (!STREAM_REQUESTS.has(d.resourceType)) return;
    const raw = d.responseHeaders ?? {};
    const name = Object.keys(raw).find((k) => k.toLowerCase() === "content-type");
    const type = name ? String(raw[name]?.[0] ?? "") : "";
    const kind = kindOfType(type);
    if (!kind || (kind === "media" && d.resourceType !== "media")) return;
    const headers = run.recent.get(d.id);
    run.book.add({ url: d.url, kind, via: "request:type", type: type.slice(0, 80), ...(headers ? { headers } : {}), ...(frameUrlOf(d) ? { frameUrl: frameUrlOf(d) as string } : {}) });
    run.onStream();
  }

  private async readNow(pageUrl: string, r: { signal: AbortSignal; accept(candidates: PageStreamCandidate[]): Promise<number | undefined> }): Promise<PageReading> {
    const t0 = Date.now();
    const stats: ReadStats = { opened: false, closed: false, ms: 0, popupsRefused: 0, downloadsRefused: 0, permissionsRefused: 0, navigationsStopped: 0, localRefused: 0, clicks: 0, streams: 0, endedBy: "" };
    this.lastStats = stats;
    const policy: NetPolicy = { ...(this.o.net ?? {}), selfPorts: this.o.selfPorts };
    r.signal.throwIfAborted();
    // the page itself on this PC or the local network: never opened
    if (!/^https?:\/\//i.test(pageUrl) || !(await hostOk(pageUrl, policy))) {
      stats.endedBy = "local";
      this.o.log("page reader: not opened (an address on this PC or the local network)");
      return { candidates: [], problem: "local" };
    }
    const limitMs = this.o.limitMs ?? READ_LIMIT_MS;
    const run: Run = { stats, book: new StreamBook(this.userAgent), signs: { status: 0, loadFailed: false, challenge: false, password: false }, policy, mainHost: hostOf(pageUrl), localMain: false, netFailed: 0, recent: new Map(), onStream: () => undefined };
    let proxy: SafeProxy | undefined;
    let win: BrowserWindow | undefined;
    const ses = this.session();
    const close = async (): Promise<void> => {
      this.current = undefined;
      try {
        if (win && !win.isDestroyed()) win.destroy();
      } catch {
        /* already gone */
      }
      this.win = undefined;
      stats.closed = true;
      stats.ms = Date.now() - t0;
      // nothing of the page stays: its cookies, its storage, its connections (each step may take a moment, never for ever)
      const soon = (p: Promise<unknown>): Promise<unknown> => within(p, 5000).catch(() => undefined);
      await soon(ses.clearStorageData());
      await soon(ses.clearCache());
      await soon(ses.clearAuthCache());
      await soon(ses.closeAllConnections());
      await soon(proxy?.close() ?? Promise.resolve());
    };

    try {
      proxy = await startSafeProxy(policy, {
        onRefused: (host) => {
          stats.localRefused += 1;
          if (host && host === run.mainHost) run.localMain = true;
        },
      });
      // every request of this session leaves through the checked proxy, loopback included (no implicit bypass); a proxy
      // that is gone means no request at all, never a direct one
      await within(ses.setProxy({ mode: "fixed_servers", proxyRules: proxy.address, proxyBypassRules: "<-loopback>" }), 10_000);
      await within(ses.closeAllConnections(), 5000).catch(() => undefined);
      this.current = run;
      win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 720,
        frame: false,
        skipTaskbar: true,
        focusable: false,
        fullscreenable: false,
        minimizable: false,
        maximizable: false,
        title: "Subtitly",
        webPreferences: {
          session: ses,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          // no Node anywhere; this only lets the preload (which exposes nothing) run in the page's frames too
          nodeIntegrationInSubFrames: true,
          nodeIntegrationInWorker: false,
          ...(this.o.preload ? { preload: this.o.preload } : {}),
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          plugins: false,
          experimentalFeatures: false,
          spellcheck: false,
          disableDialogs: true,
          navigateOnDragDrop: false,
          devTools: false,
          // the player starts as it would for a visitor who pressed play; the window is muted and never shown
          autoplayPolicy: "no-user-gesture-required",
          backgroundThrottling: false,
        },
      });
      stats.opened = true;
      this.win = win;
      const w = win;
      const wc = w.webContents;
      wc.setAudioMuted(true);
      // WebRTC opens sockets of its own, past the proxy: only through it, so never UDP and never this PC or the LAN
      wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      w.setMenu(null);
      return await this.watch(w, wc, pageUrl, run, limitMs, t0, r);
    } finally {
      await close();
      this.o.log(`page reader: closed after ${((Date.now() - t0) / 1000).toFixed(1)} s (${stats.endedBy || "ended"}; ${stats.streams} stream(s) seen)`);
    }
  }

  private watch(win: BrowserWindow, wc: WebContents, pageUrl: string, run: Run, limitMs: number, t0: number, r: { signal: AbortSignal; accept(candidates: PageStreamCandidate[]): Promise<number | undefined> }): Promise<PageReading> {
    const { stats, book, signs } = run;
    return new Promise<PageReading>((resolve, reject) => {
      let ended = false;
      let busy = false;
      let asked = -1;
      let drm = false;
      let drmAt = 0;
      let playing = false;
      let loadedAt = 0;
      let playedAt = 0;
      let lastClick = 0;
      let lastNew = Date.now();
      let streamsSeen = 0;

      const result = (): PageReading => {
        // a page that never got as far as having a document did not open
        if (!loadedAt) signs.loadFailed = true;
        const problem = run.localMain ? "local" : (pageProblem(signs) ?? (book.count() === 0 && run.netFailed > 0 ? "failed" : undefined));
        return { candidates: book.ranked(), ...(drm ? { drm: true } : {}), ...(problem ? { problem } : {}) };
      };
      const end = (how: ReadStats["endedBy"], out: PageReading | Error): void => {
        if (ended) return;
        ended = true;
        clearInterval(timer);
        clearTimeout(limit);
        r.signal.removeEventListener("abort", onAbort);
        stats.endedBy = how;
        stats.streams = book.count();
        if (out instanceof Error) reject(out);
        else resolve(out);
      };
      const onAbort = (): void => end("stopped", r.signal.reason instanceof Error ? r.signal.reason : new Error("stopped"));
      r.signal.addEventListener("abort", onAbort, { once: true });
      // the hard limit: whatever the page does, the reading ends here (and the window with it)
      const limit = setTimeout(() => end("limit", result()), limitMs);
      run.onStream = () => {
        const n = book.count();
        if (n > streamsSeen) {
          streamsSeen = n;
          lastNew = Date.now();
        }
      };

      // ---- the window's own guards
      wc.setWindowOpenHandler(() => {
        stats.popupsRefused += 1;
        return { action: "deny" };
      });
      wc.on("will-navigate", (e, url) => {
        // after a click of ours the page stays on its site (a click that sends the whole page to an advert is stopped)
        if (!/^https?:\/\//i.test(url) || (lastClick > 0 && !sameSite(url, wc.getURL() || pageUrl))) {
          e.preventDefault();
          stats.navigationsStopped += 1;
        }
      });
      wc.on("will-frame-navigate", (e) => {
        if (!/^(https?|about|data|blob):/i.test(e.url)) e.preventDefault();
      });
      wc.on("will-prevent-unload", (e) => e.preventDefault());
      wc.on("did-start-navigation", (e) => {
        if (e.isMainFrame && !e.isSameDocument) run.mainHost = hostOf(e.url);
      });
      wc.on("will-redirect", (e) => {
        if (e.isMainFrame) run.mainHost = hostOf(e.url);
      });
      wc.on("did-fail-load", (_e, code, _desc, _url, isMainFrame) => {
        // -3: a navigation that was replaced by another one
        if (isMainFrame && code !== -3) signs.loadFailed = true;
      });
      wc.on("render-process-gone", () => {
        signs.loadFailed = true;
        end("failed", result());
      });
      win.on("closed", () => end("failed", result()));
      const inject = (frame: WebFrameMain | null | undefined): void => {
        if (!frame || ended) return;
        try {
          frame.executeJavaScript(`${GUARDS}\n${HOOK}\n${DRAIN_INSTALL}`).catch(() => undefined);
        } catch {
          /* the frame is gone */
        }
      };
      wc.on("did-frame-navigate", (_e, _url, status, _text, isMainFrame, processId, routingId) => {
        if (isMainFrame && status > 0) signs.status = status;
        inject(frameById(wc, processId, routingId));
      });
      wc.on("dom-ready", () => {
        loadedAt ||= Date.now();
        for (const f of framesOf(wc)) inject(f);
      });
      wc.on("did-frame-finish-load", (_e, _isMainFrame, processId, routingId) => inject(frameById(wc, processId, routingId)));

      // ---- what the page's frames saw (the hook's notes, the media elements)
      const drainFrames = async (): Promise<void> => {
        let anyPlaying = false;
        await Promise.all(
          framesOf(wc).map(async (frame) => {
            let d: Drained | undefined;
            let frameUrl = "";
            try {
              frameUrl = frame.url;
              d = drained(await within(frame.executeJavaScript(DRAIN), 1500));
            } catch {
              return;
            }
            if (!d) return;
            for (const m of d.msgs) {
              if (m.kind === "eme") drm = true;
              else if ((m.kind === "hls" || m.kind === "dash" || m.kind === "media") && m.url) book.add({ url: m.url, kind: m.kind, via: "hook", ...(m.role ? { role: m.role } : {}), ...(m.type ? { type: m.type } : {}), weak: m.weak, ...(frameUrl ? { frameUrl } : {}) });
            }
            for (const v of d.videos) {
              // a media element that plays a plain address names its stream itself
              if (v.src) book.add({ url: v.src, kind: kindOfUrl(v.src) ?? "media", via: "video", ...(frameUrl ? { frameUrl } : {}) });
              if (v.drm) drm = true;
              if (!v.paused && v.t > 0) anyPlaying = true;
            }
            if (d.pw && frame === mainFrameOf(wc)) signs.password = true;
          }),
        );
        playing = anyPlaying;
        if (drm && !drmAt) drmAt = Date.now();
        run.onStream();
      };

      // neither of the two gives the page a user activation (no real input event, no "user gesture" flag): without one
      // a browser refuses file choosers, popups and full screen, whatever the page's scripts try
      const playAll = async (): Promise<void> => {
        await Promise.all(framesOf(wc).map((f) => within(f.executeJavaScript(PLAY_ALL), 1500).catch(() => undefined)));
      };
      const click = async (): Promise<void> => {
        const round = stats.clicks;
        stats.clicks += 1;
        await Promise.all(framesOf(wc).map((f) => within(f.executeJavaScript(`${CLICK}(${round})`), 1500).catch(() => undefined)));
      };

      const tick = async (): Promise<void> => {
        if (ended || busy || win.isDestroyed()) return;
        busy = true;
        try {
          await drainFrames();
          if (ended) return;
          // new streams: is one of them the video? (the job engine measures them through safe-net)
          if (book.version !== asked && book.count() > 0) {
            asked = book.version;
            const ranked = book.ranked();
            const i = await r.accept(ranked);
            if (ended) return;
            const hit = i === undefined ? undefined : ranked[i];
            if (hit) return end("stream", { candidates: [hit, ...ranked.filter((c) => c !== hit)], ...(drm ? { drm: true } : {}) });
          }
          const now = Date.now();
          // the page did not open at all: nothing to wait for
          if ((signs.loadFailed || signs.status >= 400 || run.localMain) && now - t0 > 1500 && book.count() === 0) return end(run.localMain ? "local" : "failed", result());
          // a protected video and no stream that can be read
          if (drm && now - drmAt > DRM_GRACE_MS) return end("protected", result());
          const quiet = book.count() === 0 && !playing;
          if (quiet && loadedAt) {
            // a player that waits: play() on what is there, then a click where a person would click (a popup it opens is
            // refused; the next click usually starts the video)
            if (!playedAt) {
              if (now - loadedAt >= PLAY_AFTER_MS) {
                playedAt = now;
                await playAll();
              }
            } else if (stats.clicks < MAX_CLICKS && now - Math.max(playedAt, lastClick) >= (stats.clicks < QUICK_CLICKS ? CLICK_EVERY_MS : SLOW_CLICK_EVERY_MS)) {
              lastClick = now;
              await click();
            } else if (stats.clicks >= QUICK_CLICKS && now - lastClick >= QUIET_AFTER_CLICKS_MS && now - t0 >= PATIENCE_MS && !wc.isLoading()) return end("quiet", result());
          }
          // streams were seen, none is the video, and nothing new comes (an advert break is shorter than this)
          if (book.count() > 0 && now - lastNew >= STALE_MS) return end("quiet", result());
        } catch (e) {
          if (r.signal.aborted) end("stopped", e as Error);
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => void tick(), TICK_MS);

      wc.loadURL(pageUrl).catch(() => {
        // did-fail-load has said why; a navigation that was replaced is no failure
      });
    });
  }
}

// ------------------------------------------------------------------------------------------------ small helpers

interface Drained {
  msgs: Array<{ kind: string; url: string; role?: "master" | "media"; type?: string; weak: boolean }>;
  videos: Array<{ d: number; t: number; paused: boolean; src: string; drm: boolean }>;
  pw: boolean;
}

/** What a frame answered, as data that is checked field by field (the page can answer anything). */
function drained(raw: unknown): Drained | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as { msgs?: unknown; videos?: unknown; pw?: unknown };
  const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const msgs: Drained["msgs"] = [];
  for (const m of Array.isArray(o.msgs) ? o.msgs.slice(0, 500) : []) {
    if (!m || typeof m !== "object") continue;
    const x = m as Record<string, unknown>;
    const role = x.role === "master" || x.role === "media" ? x.role : undefined;
    const type = str(x.type, 80);
    msgs.push({ kind: str(x.kind, 12), url: str(x.url, 8192), ...(role ? { role } : {}), ...(type ? { type } : {}), weak: x.weak === true });
  }
  const videos: Drained["videos"] = [];
  for (const v of Array.isArray(o.videos) ? o.videos.slice(0, 24) : []) {
    if (!v || typeof v !== "object") continue;
    const x = v as Record<string, unknown>;
    videos.push({ d: num(x.d), t: num(x.t), paused: x.paused !== false, src: str(x.src, 8192), drm: x.drm === true });
  }
  return { msgs, videos, pw: o.pw === true };
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no answer")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function mainFrameOf(wc: WebContents): WebFrameMain | undefined {
  try {
    return wc.isDestroyed() ? undefined : wc.mainFrame;
  } catch {
    return undefined;
  }
}

function framesOf(wc: WebContents): WebFrameMain[] {
  try {
    return mainFrameOf(wc)?.framesInSubtree ?? [];
  } catch {
    return [];
  }
}

function frameById(wc: WebContents, processId: number, routingId: number): WebFrameMain | undefined {
  return framesOf(wc).find((f) => f.processId === processId && f.routingId === routingId);
}

function frameUrlOf(d: { frame?: WebFrameMain | null; referrer?: string }): string | undefined {
  try {
    const u = d.frame?.url;
    if (u && /^https?:/i.test(u)) return u;
  } catch {
    /* the frame is gone */
  }
  return d.referrer && /^https?:/i.test(d.referrer) ? d.referrer : undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}
