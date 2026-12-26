/**
 * The helper's HTTP server on 127.0.0.1. It serves the window (index.html with the token injected) and the JSON API.
 *
 * Why random websites cannot use it:
 *  - it only listens on the loopback address;
 *  - the Host header must be 127.0.0.1 / localhost (blocks DNS rebinding);
 *  - a request carrying an Origin header from another site is refused;
 *  - every /api call except /api/ping needs the X-Subtitly-Token header (a random value in %APPDATA%\Subtitly\token
 *    that only the served window and local programs can read). No CORS headers are sent to web pages, so another
 *    site cannot read responses, and a custom header forces a pre-flight that is refused;
 *  - the browser extension is the one exception: /api/ext/* takes no token but only answers an Origin of
 *    chrome-extension://<id> for an id the app knows (see extension-info.ts), which no web page can forge.
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { type Cue, writeSrt, writeVtt } from "@subtitly/core";
import { readSubtitleFile } from "@subtitly/core/node";
import { accountView } from "./account.js";
import { type Desktop, realDesktop } from "./desktop.js";
import { classifyError } from "./errors.js";
import { DEV_EXTENSION_ID, EXTENSION_ORIGIN_RE, EXTENSION_SEEN_WITHIN_MS } from "./extension-info.js";
import { type BrowserId, type BrowserInfo, openInBrowser } from "./browsers.js";
import { type PageTrackService, parsePageTrackRequest } from "./page-tracks.js";
import { BRAND, type Locale, UI_LOCALES, helperKeys, ht, isLocale, stringTable } from "./i18n.js";
import type { OfferManager } from "./offer.js";
import type { MediaSessionService } from "./media-session-service.js";
import { type JobManager, type Job, fileUriToPath } from "./jobs.js";
import { type KeyStore } from "./keystore.js";
import { FALLBACK_TRANSLATION_MODEL, TRANSCRIPTION_MODELS, TRANSLATION_MODELS } from "./models.js";
import { EUR_PER_USD, estimateUsd, maxUsdFor, withLivePrices } from "./estimate.js";
import { type StreamSyncDeps, parseStreamSyncRequest, syncCuesToStream } from "./stream-sync.js";
import { type TitleSearchService, parseTitleRequest, parseTrackToVerify } from "./title-search.js";
import { type AccountInfo, fetchAccountInfo, type OpenRouterConnect } from "./openrouter-account.js";
import { type SetupManager, isSetupItem } from "./setup.js";
import type { SpendLedger } from "./spend.js";
import type { SettingsStore } from "./settings.js";
import { tokenMatches } from "./token.js";
import { type UpdatesControl, noUpdates } from "./updates.js";
import type { TvController } from "./tv/controller.js";
import { type VlcBridge, VLC_HOTKEY, matchesVideo, vlcStatusLine } from "./vlc-bridge.js";

export interface AppContext {
  token: string;
  port: number;
  version: string;
  /** When this build was made (ISO time): shown next to the version so the person can tell whether it is the newest. */
  builtAt?: string;
  uiDir: string;
  settings: SettingsStore;
  keys: KeyStore;
  jobs: JobManager;
  /** Month-to-date spending, for the account panel (and the cap the engine enforces). */
  ledger?: SpendLedger;
  tv: TvController;
  bridge: VlcBridge;
  connect: OpenRouterConnect;
  setup: SetupManager;
  /** Folder of the unpacked browser extension, shown in the "get the extension" steps. */
  extensionDir?: string;
  /** The browsers on this PC (the wizard's browser step). Left out: none are listed. */
  browsers?: () => Promise<BrowserInfo[]>;
  /** Start a browser with one address (the person clicked "Open the extensions page"). */
  openBrowser?: (b: BrowserInfo, url: string) => boolean;
  /** Captions a video platform keeps for a page, read with yt-dlp (YouTube). Left out: the endpoint has none. */
  pageTracks?: PageTrackService;
  /** The free subtitle search by title for the browser extension. Left out: the endpoint answers "disabled". */
  titleSearch?: TitleSearchService;
  /** Decodes short windows of a web video's audio to time found subtitles to the sound (ffmpeg; replaced in tests). */
  streamSync?: StreamSyncDeps;
  /** The "Need subtitles?" bubble over VLC. Left out: the endpoint answers "unsupported". */
  offers?: OfferManager;
  /** The overlay over any player: its Home panel (GET /api/overlay, POST /api/overlay/action). */
  mediaSessions?: MediaSessionService;
  desktop?: Desktop;
  /** Called after the language changed (tests replace it to avoid touching the registry). */
  onLanguageChanged?: (locale: Locale) => Promise<void>;
  onQuit?: () => void;
  /** The desktop app's updater (Settings > Updates). Left out: the window shows the version and no update controls. */
  updates?: UpdatesControl;
  /** The yt-dlp copy in use (Settings > Updates shows its version). */
  ytdlpInfo?: () => { version?: string; updated: boolean; checkedAt?: number };
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Params = Record<string, string>;
type Handler = (c: Call) => Promise<unknown> | unknown;
interface Call {
  req: IncomingMessage;
  res: ServerResponse;
  params: Params;
  query: URLSearchParams;
  body: Record<string, unknown>;
}
interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
}

function route(method: string, pattern: string, handler: Handler): Route {
  const keys: string[] = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_m, k: string) => (keys.push(k), "([^/]+)"))}$`);
  return { method, re, keys, handler };
}

export const API_PATH_PING = "/api/ping";

/** Display name of a language in the given interface language ("bg" -> "Bulgarian" / "български"). */
export function langName(code: string, locale: Locale): string {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function originAllowed(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === `http://[::1]:${port}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extraHeaders });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 8_000_000) throw new HttpError(413, "request too large");
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function createApp(ctx: AppContext): { server: Server; listen(): Promise<void>; close(): Promise<void> } {
  const desktop = ctx.desktop ?? realDesktop;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const now = ctx.now ?? (() => Date.now());
  const locale = (): Locale => ctx.settings.get().uiLang;
  /** The account numbers change slowly and cost two requests: keep them for half a minute (cleared when a job ends). */
  let accountCache: { at: number; last4: string; info: AccountInfo } | undefined;
  ctx.jobs.subscribe((j) => {
    if (j.state === "done" || j.state === "error") accountCache = undefined;
  });

  const publicJob = (j: Job): Job & { canPlay: boolean } => ({ ...j, canPlay: j.input.kind === "file" && !!j.output });
  const outputOf = (id: string | undefined): { job: Job; path: string } => {
    const job = id ? ctx.jobs.get(id) : undefined;
    if (!job) throw new HttpError(404, "no such job");
    if (!job.output) throw new HttpError(409, "the subtitles are not ready yet");
    return { job, path: job.output.path };
  };


  /** What the window needs to know about the browser extension: seen lately? asked to stop reminding? */
  function extensionState(): Record<string, unknown> {
    const e = ctx.settings.get().extension;
    const t = now();
    const installed = e.lastSeen > 0 && t - e.lastSeen < EXTENSION_SEEN_WITHIN_MS;
    return {
      installed,
      lastSeen: e.lastSeen,
      version: e.version,
      browser: e.browser,
      ask: e.ask,
      snoozed: e.snoozeUntil > t,
      /** The window shows a "Get it" reminder when this is true. */
      remind: !installed && e.ask === "ask" && e.snoozeUntil <= t,
      folder: ctx.extensionDir ?? "",
    };
  }

  async function setupState(): Promise<Record<string, unknown>> {
    return { supported: ctx.setup.supported, items: await ctx.setup.status(), done: ctx.settings.get().setupDone, extension: extensionState(), vlcFound: ctx.setup.vlcFound() };
  }

  // -------------------------------------------------------------- the window's API (needs the token)
  const routes: Route[] = [
    route("GET", "/api/ping", () => ({ app: "subtitly", version: ctx.version, ...(ctx.builtAt ? { builtAt: ctx.builtAt } : {}) })),

    route("GET", "/api/bootstrap", () => bootstrap()),
    route("GET", "/api/strings/:lang", (c) => stringTable(isLocale(c.params.lang) ? c.params.lang : "en")),

    route("GET", "/api/settings", () => ctx.settings.get()),
    route("PUT", "/api/settings", async (c) => {
      const was = ctx.settings.get();
      const next = await ctx.settings.updateFromWindow(c.body);
      if (next.autoUpdate !== was.autoUpdate) ctx.updates?.setAuto(next.autoUpdate);
      if (next.uiLang !== was.uiLang) {
        await ctx.bridge.writeLabels();
        await ctx.onLanguageChanged?.(next.uiLang).catch(() => undefined);
      }
      // VLC's own settings follow the subtitle language, the "use it" switch and the text-size option
      if (next.subtitleLang !== was.subtitleLang || next.vlcUseLang !== was.vlcUseLang || next.vlcBigText !== was.vlcBigText) {
        const r = await ctx.setup.reapplyVlc().catch(() => ({ warnings: [] as string[] }));
        return { ...next, warnings: r.warnings };
      }
      return next;
    }),
    // Settings > Updates (the updater itself is the desktop app's)
    route("GET", "/api/updates", () => ({ ...(ctx.updates?.status() ?? noUpdates(ctx.version, ctx.settings.get().autoUpdate)), ...(ctx.ytdlpInfo ? { ytdlp: ctx.ytdlpInfo() } : {}) })),
    route("POST", "/api/updates/check", async () => (ctx.updates ? ctx.updates.check() : noUpdates(ctx.version, ctx.settings.get().autoUpdate))),
    route("POST", "/api/updates/install", async () => (ctx.updates ? ctx.updates.install() : noUpdates(ctx.version, ctx.settings.get().autoUpdate))),
    route("POST", "/api/updates/seen", async () => {
      await ctx.updates?.seen();
      return { ok: true };
    }),
    // with the prices of OpenRouter's live model list when it was read (prices.ts), else the table's
    route("GET", "/api/models", () => ({ translation: withLivePrices(TRANSLATION_MODELS), transcription: withLivePrices(TRANSCRIPTION_MODELS), fallback: FALLBACK_TRANSLATION_MODEL })),

    route("GET", "/api/key", async (c) => keyStatus(c.query.get("fresh") === "1")),
    route("PUT", "/api/key", async (c) => {
      const key = str(c.body.key);
      if (!key) throw new HttpError(400, "no key given");
      const info = await fetchAccountInfo(key, fetchImpl);
      if (info.problem === "invalid") throw new HttpError(422, "invalid");
      if (info.problem === "unreachable") throw new HttpError(502, "unreachable");
      await ctx.keys.save(key);
      accountCache = undefined;
      return keyStatus();
    }),
    route("DELETE", "/api/key", async () => {
      await ctx.keys.clear();
      accountCache = undefined;
      return keyStatus();
    }),
    route("POST", "/api/key/connect", async () => {
      const url = await ctx.connect.start();
      desktop.openExternal(url);
      return { url, state: ctx.connect.state };
    }),
    route("GET", "/api/key/connect", () => ({ state: ctx.connect.state })),

    // first-run checklist and its undo switches in Settings
    route("GET", "/api/setup", () => setupState()),
    route("POST", "/api/setup/done", async () => {
      await ctx.settings.update({ setupDone: true });
      return setupState();
    }),
    route("POST", "/api/setup/:item", async (c) => {
      if (!isSetupItem(c.params.item)) throw new HttpError(404, "unknown setup item");
      const warnings = c.body.on === false ? (await ctx.setup.undo(c.params.item), []) : (await ctx.setup.apply(c.params.item)).warnings;
      return { ...(await setupState()), warnings };
    }),

    // the browser extension, seen from the window
    route("GET", "/api/extension", () => extensionState()),
    route("POST", "/api/extension/choice", async (c) => {
      const choice = c.body.choice;
      const e = ctx.settings.get().extension;
      if (choice === "never") await ctx.settings.update({ extension: { ...e, ask: "never" } });
      else if (choice === "ask") await ctx.settings.update({ extension: { ...e, ask: "ask", snoozeUntil: 0 } });
      else if (choice === "later") await ctx.settings.update({ extension: { ...e, snoozeUntil: now() + 3 * 24 * 3600 * 1000 } });
      else throw new HttpError(400, "unknown choice");
      return extensionState();
    }),
    route("POST", "/api/extension/open-folder", () => {
      const dir = ctx.extensionDir;
      if (!dir) throw new HttpError(404, "no extension folder");
      desktop.openFolder(join(dir, "manifest.json"));
      return { ok: true };
    }),
    // the Chromium browsers on this PC, the default one first: the optional extension's steps (there is no Firefox add-on;
    // the overlay is the way in every browser)
    route("GET", "/api/extension/browsers", async () => {
      const browsers = ctx.browsers ? await ctx.browsers().catch(() => []) : [];
      return { browsers: browsers.filter((b) => b.family === "chromium") };
    }),
    // the person clicked "Open the extensions page": that Chromium browser opens that one page
    route("POST", "/api/extension/open-page", async (c) => {
      const id = String(c.body.browser ?? "") as BrowserId;
      const b = (ctx.browsers ? await ctx.browsers().catch(() => []) : []).find((x) => x.id === id && x.family === "chromium");
      if (!b) throw new HttpError(404, "no such browser");
      const url = b.extensionsUrl;
      if (!url) throw new HttpError(404, "nothing to open");
      return { ok: (ctx.openBrowser ?? openInBrowser)(b, url), url };
    }),

    // what a request would do and cost, before the button spends anything
    route("POST", "/api/precheck", async (c) => {
      try {
        const lang = str(c.body.lang);
        const uri = str(c.body.uri);
        const path = str(c.body.path) ?? (uri ? fileUriToPath(uri) : undefined);
        // typed: the window's link field (typed or pasted by the person); resendOf: the price of a resend, with that job's
        // origin. Anything else is a page's address (safe-net, jobs.ts): fail closed
        const resendOf = str(c.body.resendOf);
        return { ...(await ctx.jobs.precheck({ path, url: str(c.body.url), lang, typed: c.body.typed === true, source: "window", ...(resendOf ? { resendOf } : {}) })), eurPerUsd: EUR_PER_USD };
      } catch (e) {
        c.res.statusCode = 422;
        return { problem: classifyError(e) };
      }
    }),
    route("GET", "/api/jobs", () => ({ jobs: ctx.jobs.list().map(publicJob) })),
    route("POST", "/api/jobs", (c) => {
      const job = ctx.jobs.create({
        path: str(c.body.path),
        uri: str(c.body.uri),
        url: str(c.body.url),
        lang: str(c.body.lang),
        force: c.body.force === true,
        confirmPaid: c.body.confirmPaid === true,
        // the price the yes was given for: a paid step that costs more asks again (jobs.ts gate)
        ...(typeof c.body.approvedUsd === "number" ? { approvedUsd: c.body.approvedUsd } : {}),
        // the fallback model the window offered with its price after a failed translation (only a known model is taken)
        ...(typeof c.body.model === "string" ? { model: c.body.model } : {}),
        // where the link came from: the window's link field (typed), or the job this request repeats (its origin is kept)
        ...(c.body.typed === true ? { typed: true } : {}),
        ...(typeof c.body.resendOf === "string" ? { resendOf: c.body.resendOf.slice(0, 40) } : {}),
        // a manual way (translate / listen) is paid work the person picked: it only starts with their go-ahead
        ...(c.body.way === "translate" || c.body.way === "listen" ? { way: c.body.way } : {}),
        source: ["window", "shell", "vlc", "api"].includes(String(c.body.source)) ? (c.body.source as Job["source"]) : "api",
      });
      c.res.statusCode = 201;
      return { job: publicJob(job) };
    }),
    route("GET", "/api/jobs/:id", (c) => {
      const job = ctx.jobs.get(c.params.id as string);
      if (!job) throw new HttpError(404, "no such job");
      return { job: publicJob(job) };
    }),
    route("DELETE", "/api/jobs/:id", (c) => {
      if (!ctx.jobs.remove(c.params.id as string)) throw new HttpError(409, "cannot remove this job");
      return { ok: true };
    }),
    route("POST", "/api/jobs/:id/cancel", (c) => ({ ok: ctx.jobs.cancel(c.params.id as string) })),
    // the version picker
    route("GET", "/api/jobs/:id/versions", async (c) => {
      try {
        return await ctx.jobs.versions(c.params.id as string);
      } catch {
        throw new HttpError(409, "no versions here");
      }
    }),
    // the two manual ways (translate the other-language subtitles / make them from the sound) and their prices
    route("GET", "/api/jobs/:id/ways", async (c) => {
      try {
        return { ...(await ctx.jobs.ways(c.params.id as string)), eurPerUsd: EUR_PER_USD };
      } catch {
        throw new HttpError(409, "no ways here");
      }
    }),
    route("POST", "/api/jobs/:id/version", async (c) => {
      const versionId = str(c.body.id);
      if (!versionId) throw new HttpError(400, "no version given");
      try {
        return { job: publicJob(await ctx.jobs.useVersion(c.params.id as string, versionId)) };
      } catch (e) {
        throw new HttpError(409, (e as Error).message === "busy" ? "busy" : "could not use that version");
      }
    }),
    route("POST", "/api/jobs/:id/version/next", async (c) => {
      try {
        return { job: publicJob(await ctx.jobs.useNext(c.params.id as string)) };
      } catch {
        throw new HttpError(409, "no next version");
      }
    }),
    // "Subtitles early/late?": the saved file moves by the given milliseconds (the window sends half seconds)
    route("POST", "/api/jobs/:id/shift", async (c) => {
      const ms = typeof c.body.ms === "number" ? Math.round(c.body.ms) : Number.NaN;
      if (!Number.isFinite(ms) || Math.abs(ms) > 10_000) throw new HttpError(400, "bad shift");
      try {
        return { job: publicJob(await ctx.jobs.shift(c.params.id as string, ms)) };
      } catch {
        throw new HttpError(409, "nothing to shift");
      }
    }),
    route("POST", "/api/jobs/:id/open-folder", (c) => {
      desktop.openFolder(outputOf(c.params.id).path);
      return { ok: true };
    }),
    route("POST", "/api/jobs/:id/play-vlc", (c) => {
      const { job, path } = outputOf(c.params.id);
      if (job.input.kind !== "file" || !job.input.path) throw new HttpError(409, "this job has no video file");
      if (!desktop.playInVlc(job.input.path, path)) throw new HttpError(404, "vlc-missing");
      return { ok: true };
    }),
    route("POST", "/api/jobs/:id/play-tv", async (c) => {
      const { job, path } = outputOf(c.params.id);
      if (job.input.kind !== "file" || !job.input.path) throw new HttpError(409, "this job has no video file");
      const s = ctx.settings.get();
      const ip = str(c.body.ip) ?? s.tvIp;
      if (!ip) throw new HttpError(422, "no-tv");
      try {
        const r = await ctx.tv.play({ tvIp: ip, videoPath: job.input.path, subtitlePath: path, lang: job.lang, title: job.input.title, fontScale: s.tvFontScale });
        return { ok: true, compatibility: r.compatibility };
      } catch (e) {
        throw new HttpError(502, `tv: ${(e as Error).message}`);
      }
    }),
    route("POST", "/api/tv/stop", async (c) => {
      const ip = str(c.body.ip) ?? ctx.settings.get().tvIp;
      return { ok: ip ? await ctx.tv.stop(ip) : false };
    }),

    route("POST", "/api/pick-file", async () => ({ path: (await desktop.pickVideoFile(ht("home.pickerTitle", undefined, locale()))) ?? null })),
    route("POST", "/api/resolve-file", async (c) => {
      const name = str(c.body.name);
      const size = typeof c.body.size === "number" ? c.body.size : NaN;
      if (!name || !Number.isFinite(size)) throw new HttpError(400, "name and size needed");
      return { path: (await desktop.resolveDropped(name, size)) ?? null };
    }),

    // plain text for the VLC menu extension: id TAB state TAB percent TAB label TAB subtitleUri TAB interfaceScriptRunning
    route("GET", "/api/vlc/status", async (c) => {
      const uri = c.query.get("uri") ?? "";
      const job = ctx.jobs.list().find((j) => matchesVideo(j, uri));
      const line = job ? vlcStatusLine(job, locale(), await ctx.bridge.interfaceAlive()) : "";
      if (!line) throw new HttpError(404, "no job for this film");
      c.res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(line), "Cache-Control": "no-store" });
      c.res.end(line);
      return undefined;
    }),

    // a film opened in VLC (from the interface script): maybe show the bubble. The answer says why not, for the script's log.
    route("POST", "/api/vlc/offer", async (c) => {
      if (!ctx.offers) return { shown: false, reason: "unsupported" };
      const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const [x, y, w, h] = [num(c.body.x), num(c.body.y), num(c.body.w), num(c.body.h)];
      return ctx.offers.offer({ uri: str(c.body.uri), ...(x !== undefined && y !== undefined && w !== undefined && h !== undefined && w > 50 && h > 50 ? { hint: { x, y, w, h } } : {}) });
    }),
    route("GET", "/api/offer/:id", (c) => {
      const v = ctx.offers?.view(c.params.id as string);
      if (!v) throw new HttpError(404, "no such offer");
      return v;
    }),
    route("POST", "/api/offer/:id/accept", (c) => {
      const v = ctx.offers?.accept(c.params.id as string);
      if (!v) throw new HttpError(404, "no such offer");
      return v;
    }),
    route("POST", "/api/offer/:id/dismiss", (c) => {
      ctx.offers?.dismiss(c.params.id as string);
      return { ok: true };
    }),

    // the overlay over any player (Windows): what plays now and the Home page's buttons (the title is shown, never stored)
    route("GET", "/api/overlay", () => ctx.mediaSessions?.panelStatus() ?? { supported: false }),
    route("POST", "/api/overlay/action", async (c) => (ctx.mediaSessions ? ctx.mediaSessions.panelAction((str(c.body.action) ?? "").slice(0, 40)) : { supported: false })),

    route("POST", "/api/quit", () => {
      setTimeout(() => ctx.onQuit?.(), 200);
      return { ok: true };
    }),
  ];

  // -------------------------------------------------------------- the browser extension's API (Origin-checked, no token)
  const extRoutes: Route[] = [
    // every call is a POST: Chrome leaves the Origin header off GET requests from an extension, and the Origin is the credential
    route("POST", "/api/ext/ping", async (c) => {
      const e = ctx.settings.get().extension;
      const version = str(c.body.version)?.slice(0, 40) ?? "";
      const browser = str(c.body.browser)?.slice(0, 40) ?? "";
      const t = now();
      // remember it, without rewriting settings.json on every ping
      if (t - e.lastSeen > 60_000 || e.version !== version || e.browser !== browser) await ctx.settings.update({ extension: { ...e, lastSeen: t, version, browser } });
      const s = ctx.settings.get();
      return { app: "subtitly", version: ctx.version, ...(ctx.builtAt ? { builtAt: ctx.builtAt } : {}), uiLang: s.uiLang, subtitleLang: s.subtitleLang, connected: !!(await ctx.keys.get()), paired: true };
    }),
    route("POST", "/api/ext/jobs", (c) => {
      const job = ctx.jobs.create({
        url: str(c.body.pageUrl),
        streamUrl: str(c.body.streamUrl),
        ...(typeof c.body.videoSec === "number" && Number.isFinite(c.body.videoSec) && c.body.videoSec > 0 ? { videoSec: Math.min(c.body.videoSec, 24 * 3600) } : {}),
        headers: str(c.body.headers),
        cues: Array.isArray(c.body.cues) ? (c.body.cues as Cue[]) : undefined,
        sourceLang: str(c.body.sourceLang),
        title: str(c.body.title),
        lang: str(c.body.lang),
        force: c.body.force === true,
        // the popup showed the price and the person said yes: only then may a paid step run for an extension job, and only
        // for about that price (approvedUsd, in US dollars as the app works them out): a dearer step asks again (N1)
        confirmPaid: c.body.confirmPaid === true,
        ...(typeof c.body.approvedUsd === "number" ? { approvedUsd: c.body.approvedUsd } : {}),
        source: "extension",
      });
      c.res.statusCode = 201;
      return { job: publicJob(job) };
    }),
    // the free search for subtitles by the page's title (no file, no sound): ranked candidates and the chosen one as cues
    route("POST", "/api/ext/find-by-title", async (c) => {
      const req = parseTitleRequest(c.body, ctx.settings.get().subtitleLang);
      if (!req) throw new HttpError(400, "no title given");
      if (!ctx.titleSearch) return { outcome: "disabled", lang: req.lang, query: { title: req.title, kind: req.season !== undefined ? "episode" : "movie" }, sources: [], candidates: [] };
      const ac = new AbortController();
      c.req.once("close", () => !c.res.writableEnded && ac.abort());
      try {
        return await ctx.titleSearch.find(req, ac.signal);
      } catch (e) {
        if (ac.signal.aborted) throw e;
        // a source being down never breaks the popup: it is "unavailable", and the ladder goes on to the next rung
        c.res.statusCode = 200;
        return { outcome: "sources-unavailable", lang: req.lang, query: { title: req.title, kind: req.season !== undefined ? "episode" : "movie" }, sources: [], candidates: [], problem: (e as Error).message.slice(0, 200) };
      }
    }),
    // is the subtitle track that came with the page really for this video? Free: compared with the sites' files for the same title
    route("POST", "/api/ext/verify-track", async (c) => {
      const req = parseTitleRequest(c.body, ctx.settings.get().subtitleLang);
      const track = parseTrackToVerify(c.body.track);
      if (!req || !track) throw new HttpError(400, "no title or track given");
      if (!ctx.titleSearch) return { verdict: "unchecked", reason: "no-candidates", checked: 0, results: [] };
      const ac = new AbortController();
      c.req.once("close", () => !c.res.writableEnded && ac.abort());
      try {
        return await ctx.titleSearch.verify(req, track, ac.signal);
      } catch (e) {
        if (ac.signal.aborted) throw e;
        // a source being down is "could not check", never an error in the popup
        return { verdict: "unchecked", reason: "no-candidates", checked: 0, results: [], problem: (e as Error).message.slice(0, 200) };
      }
    }),
    // subtitles found by title are timed for some release: line them up with the sound of THIS stream (free; a few minutes of audio)
    route("POST", "/api/ext/sync-stream", async (c) => {
      // free, but this PC then fetches the address the extension names (only a known extension gets this far)
      const req = parseStreamSyncRequest(c.body);
      if (!req) throw new HttpError(400, "no stream or subtitles given");
      if (!ctx.streamSync) return { basis: "unchecked", applied: false, alreadyInSync: false, offsetMs: 0, ratio: 1, confidence: 0, level: "low", windows: [], reason: "stream", cues: req.cues.map((x) => ({ start: x.start, end: x.end, text: x.text })) };
      const ac = new AbortController();
      c.req.once("close", () => !c.res.writableEnded && ac.abort());
      // a stream that stalls is the connection's problem: never longer than three minutes for the two windows
      const timer = setTimeout(() => ac.abort(), 180_000);
      try {
        return await syncCuesToStream(req, ctx.streamSync, ac.signal);
      } catch (e) {
        if (c.req.destroyed) throw e;
        return { basis: "unchecked", applied: false, alreadyInSync: false, offsetMs: 0, ratio: 1, confidence: 0, level: "low", windows: [], reason: "stream", cues: req.cues.map((x) => ({ start: x.start, end: x.end, text: x.text })) };
      } finally {
        clearTimeout(timer);
      }
    }),
    // the captions a video platform keeps for the page (YouTube), read with yt-dlp when the browser cannot read them (free)
    // can the app's yt-dlp (site extractors only) read this page's video? Asked when the page shows no stream address (BUG-207)
    route("POST", "/api/ext/page-readable", async (c) => {
      const pageUrl = str(c.body.pageUrl)?.slice(0, 2000);
      if (!pageUrl || !ctx.pageTracks) return { readable: false };
      const ac = new AbortController();
      c.req.once("close", () => !c.res.writableEnded && ac.abort());
      return { readable: await ctx.pageTracks.readable(pageUrl, ac.signal).catch(() => false) };
    }),
    route("POST", "/api/ext/page-track", async (c) => {
      const req = parsePageTrackRequest(c.body);
      if (!req) throw new HttpError(400, "no page or language given");
      if (!ctx.pageTracks) return { cues: [] };
      const ac = new AbortController();
      c.req.once("close", () => !c.res.writableEnded && ac.abort());
      try {
        const r = await ctx.pageTracks.read(req, ac.signal);
        return { cues: r.cues.map((x) => ({ start: x.start, end: x.end, text: x.text })), ...(r.key ? { key: r.key } : {}) };
      } catch (e) {
        if (ac.signal.aborted) throw e;
        return { cues: [], problem: (e as Error).message.slice(0, 200) };
      }
    }),
    // what a paid step would cost, to show before the person agrees (USD from the models in Settings, EUR for the window)
    route("POST", "/api/ext/estimate", (c) => {
      const s = ctx.settings.get();
      const route = c.body.route === "listen" ? "transcribe" : "translate";
      const dur = typeof c.body.durationSec === "number" && Number.isFinite(c.body.durationSec) ? Math.max(0, Math.min(c.body.durationSec, 8 * 3600)) : 0;
      const usd = estimateUsd(route, dur, { translationModel: s.translationModel, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass });
      // "about usd, at most maxUsd": the popup shows both and says yes to the most (approvedUsd = maxUsd)
      const maxUsd = maxUsdFor(usd);
      return { route: c.body.route === "listen" ? "listen" : "translate", usd, eur: usd * EUR_PER_USD, maxUsd, maxEur: maxUsd * EUR_PER_USD, eurPerUsd: EUR_PER_USD, durationSec: dur };
    }),
    route("POST", "/api/ext/jobs/:id", (c) => {
      const job = ctx.jobs.get(c.params.id as string);
      if (!job) throw new HttpError(404, "no such job");
      return { job: publicJob(job) };
    }),
    route("POST", "/api/ext/jobs/:id/cancel", (c) => {
      return { ok: ctx.jobs.cancel(c.params.id as string) };
    }),
    route("POST", "/api/ext/jobs/:id/cues", async (c) => {
      const { job, path } = outputOf(c.params.id);
      const cues = await readSubtitleFile(path);
      return { lang: job.lang, cues: cues.map((x) => ({ start: x.start, end: x.end, text: x.text })) };
    }),
  ];

  async function keyStatus(fresh = false): Promise<Record<string, unknown>> {
    const k = await ctx.keys.get();
    if (!k) return { connected: false, state: ctx.connect.state };
    const t = now();
    let info = !fresh && accountCache && accountCache.last4 === k.key.slice(-4) && t - accountCache.at < 30_000 ? accountCache.info : undefined;
    if (!info) {
      info = await fetchAccountInfo(k.key, fetchImpl);
      if (info.connected) accountCache = { at: t, last4: k.key.slice(-4), info };
    }
    return { ...accountView(info, ctx.settings.get(), ctx.ledger?.monthUsd() ?? 0), source: k.source, last4: k.key.slice(-4), hasKey: true, state: ctx.connect.state };
  }

  /**
   * What the window's page gets inline: only what anyone may see (texts, version, languages). Never the token, the
   * settings or the history: any program on this PC can fetch "/", so the page loads those with the token, which the
   * app's own windows get from the app (a request header its main process adds), not from a response.
   */
  function bootstrap(): Record<string, unknown> {
    const uiLang = ctx.settings.get().uiLang;
    return {
      version: ctx.version,
      builtAt: ctx.builtAt ?? "",
      eurPerUsd: EUR_PER_USD,
      uiLang,
      strings: stringTable(uiLang),
      stringKeys: helperKeys().length,
      brand: BRAND,
      uiLocales: UI_LOCALES,
      vlcHotkey: VLC_HOTKEY,
    };
  }

  // subtitle downloads are GET routes that need the file content, so they are handled outside the JSON table
  async function subtitleDownload(id: string, ext: "srt" | "vtt", res: ServerResponse): Promise<void> {
    const { path, job } = outputOf(id);
    const cues = await readSubtitleFile(path);
    const text = ext === "vtt" ? writeVtt(cues) : writeSrt(cues);
    const name = `${(job.input.title || "subtitles").replace(/[^\w.\- ]+/g, "_")}.${job.lang}.${ext}`;
    res.writeHead(200, {
      "Content-Type": ext === "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    });
    res.end(ext === "srt" ? `\ufeff${text}` : text);
  }

  async function serveIndex(res: ServerResponse): Promise<void> {
    let html = await readFile(join(ctx.uiDir, "index.html"), "utf8");
    const boot = JSON.stringify(bootstrap()).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, " ");
    html = html.replace("<!--BOOT-->", `<script type="application/json" id="boot">${boot}</script>`);
    res.writeHead(200, {
      "Content-Type": MIME[".html"] as string,
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
  }

  /** The bubble's page: a tiny page with its texts inlined (never the token: the bubble window gets it from the app). */
  async function serveOffer(id: string, res: ServerResponse): Promise<void> {
    let html = await readFile(join(ctx.uiDir, "offer.html"), "utf8");
    const table = stringTable(ctx.settings.get().uiLang);
    const strings = Object.fromEntries(Object.entries(table).filter(([k]) => k.startsWith("offer.")));
    const boot = JSON.stringify({ id, strings, lang: ctx.settings.get().uiLang, brand: BRAND }).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, " ");
    html = html.replace("<!--BOOT-->", `<script type="application/json" id="boot">${boot}</script>`);
    res.writeHead(200, {
      "Content-Type": MIME[".html"] as string,
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
  }

  async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
    const rel = normalize(decodeURIComponent(pathname).replace(/^\/+/, ""));
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`) || !MIME[extname(rel).toLowerCase()]) return false;
    try {
      const data = await readFile(join(ctx.uiDir, rel));
      res.writeHead(200, { "Content-Type": MIME[extname(rel).toLowerCase()] as string, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(data);
      return true;
    } catch {
      return false;
    }
  }

  /** The id of a known extension named by the Origin header, or undefined. */
  function knownExtension(origin: string | undefined): string | undefined {
    // only Chrome ids: there is no Firefox add-on, and a moz-extension:// origin (a random id per Firefox profile that any
    // Firefox add-on can send) is never answered, so no add-on can pose as Subtitly in Firefox
    const id = origin ? EXTENSION_ORIGIN_RE.exec(origin)?.[1] : undefined;
    if (!id) return undefined;
    return id === DEV_EXTENSION_ID || ctx.settings.get().extensionIds.includes(id) ? id : undefined;
  }

  async function dispatch(list: Route[], req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams, extra: Record<string, string> = {}): Promise<boolean> {
    const method = req.method ?? "GET";
    for (const r of list) {
      if (r.method !== method) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      const params: Params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] as string)));
      const body = method === "GET" || method === "DELETE" ? {} : await readJsonBody(req);
      const out = await r.handler({ req, res, params, query, body });
      if (!res.writableEnded) sendJson(res, res.statusCode, out, extra);
      return true;
    }
    return false;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!hostAllowed(req.headers.host, ctx.port)) throw new HttpError(403, "bad host");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${ctx.port}`);
      const method = req.method ?? "GET";

      // the browser extension: no token, but an Origin only a known extension can have
      if (url.pathname.startsWith("/api/ext/")) {
        // a Chrome id is fixed (the manifest key) and known; anything else, every moz-extension:// origin included, gets 403
        const id = knownExtension(req.headers.origin);
        if (!id) throw new HttpError(403, "unknown extension");
        const cors = { "Access-Control-Allow-Origin": req.headers.origin as string, Vary: "Origin" };
        if (method === "OPTIONS") {
          res.writeHead(204, { ...cors, "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "600" }).end();
          return;
        }
        if (await dispatch(extRoutes, req, res, url.pathname, url.searchParams, cors)) return;
        throw new HttpError(404, "no such endpoint");
      }

      if (!originAllowed(req.headers.origin, ctx.port)) throw new HttpError(403, "bad origin");

      if (!url.pathname.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "method not allowed");
        if (url.pathname === "/" || url.pathname === "/index.html") return await serveIndex(res);
        if (url.pathname === "/offer.html") return await serveOffer((url.searchParams.get("id") ?? "").replace(/[^\w-]/g, "").slice(0, 40), res);
        if (await serveStatic(url.pathname, res)) return;
        throw new HttpError(404, "not found");
      }

      if (url.pathname !== API_PATH_PING && !tokenMatches(ctx.token, req.headers["x-subtitly-token"])) throw new HttpError(401, "missing or wrong token");

      const sub = /^\/api\/jobs\/([^/]+)\/subtitles\.(srt|vtt)$/.exec(url.pathname);
      if (sub && method === "GET") return await subtitleDownload(sub[1] as string, sub[2] as "srt" | "vtt", res);

      if (await dispatch(routes, req, res, url.pathname, url.searchParams)) return;
      throw new HttpError(404, "no such endpoint");
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
      sendJson(res, 500, { error: "internal error" });
    }
  }

  const server = createServer((req, res) => void handle(req, res));
  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(ctx.port, "127.0.0.1", resolve);
      }),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
