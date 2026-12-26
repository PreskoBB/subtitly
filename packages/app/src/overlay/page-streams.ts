/**
 * What the page reader (page-reader.ts) knows about the streams a page's player loaded, kept out of the Electron module
 * so it is tested without Electron. The rules are the browser extension's own (extension/src/lib/diagnostics.js, the
 * same pure JavaScript the extension ships): what an address or an answer's type says it is, which stream is the one to
 * listen to (rankStreams), and which headers go with it. A request a script made for a video file is one piece of a
 * stream ("weak"), never the video itself; only a media element's own request counts.
 */
import type { PageStreamCandidate } from "@subtitly/helper";
// @ts-ignore: plain JavaScript shared with the browser extension (no type declarations); bundled by esbuild
import { headersFor, kindOfStreamUrl, rankStreams } from "../../../extension/src/lib/diagnostics.js";

type Kind = "hls" | "dash" | "media";

/** One sighting of a stream: from the window's own request list, from the page hook, or a media element's address. */
export interface Sighting {
  url: string;
  kind: Kind;
  via: "request" | "request:type" | "hook" | "video";
  role?: "master" | "media";
  /** the answer's content type */
  type?: string;
  /** the headers the window really sent for it */
  headers?: Record<string, string>;
  /** the frame that asked for it (stands in for the headers when they were not seen) */
  frameUrl?: string;
  weak?: boolean;
}

interface Entry {
  url: string;
  kind: Kind;
  via: string[];
  role?: "master" | "media";
  type?: string;
  headers: Record<string, string>;
  realHeaders: boolean;
  frameUrl?: string;
  weak: boolean;
  at: number;
}

/** The request headers a player's stream needs again when the app fetches it (the extension keeps the same four). */
export const KEEP_HEADERS = ["referer", "origin", "user-agent", "cookie"];
const MAX_URL = 8192;
const KEEP: Record<Kind, number> = { hls: 40, dash: 20, media: 24 };
const KEEP_WEAK = 10;

/** What an answer's content type says it is (the extension's table: background.js SNIFF_TYPES, hook.js TYPE_KINDS). */
export function kindOfType(contentType: string | undefined): Kind | undefined {
  const ct = contentType ?? "";
  if (/mpegurl/i.test(ct)) return "hls";
  if (/dash\+xml/i.test(ct)) return "dash";
  if (/^(video|audio)\//i.test(ct)) return "media";
  return undefined;
}

/** What an address says it is: a playlist, a manifest or a video file (subtitle files are not streams). */
export function kindOfUrl(url: string): Kind | undefined {
  const k = kindOfStreamUrl(url) as string | undefined;
  return k === "hls" || k === "dash" || k === "media" ? k : undefined;
}

/** Only the headers a stream needs, by their usual names; values with a line break are never kept. */
export function keptHeaders(all: Record<string, string | string[] | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all ?? {})) {
    const value = Array.isArray(v) ? v.join(", ") : v;
    if (typeof value !== "string" || !KEEP_HEADERS.includes(k.toLowerCase()) || /[\r\n]/.test(value) || value.length > 16_384) continue;
    out[k] = value;
  }
  return out;
}

export class StreamBook {
  private readonly list: Entry[] = [];
  /** goes up whenever something new could change the answer (a new stream, a role, real headers) */
  version = 0;

  constructor(
    private readonly userAgent: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  add(s: Sighting): void {
    if (!s.url || s.url.length > MAX_URL || !/^https?:\/\//i.test(s.url)) return;
    const real = !!s.headers && Object.keys(s.headers).length > 0;
    const have = this.list.find((x) => x.url === s.url);
    if (have) {
      let changed = false;
      if (!have.via.includes(s.via)) have.via.push(s.via);
      if (s.role && !have.role) {
        have.role = s.role;
        changed = true;
      }
      if (s.type && !have.type) have.type = s.type;
      if (real && !have.realHeaders) {
        have.headers = s.headers as Record<string, string>;
        have.realHeaders = true;
        changed = true;
      }
      if (s.kind === "hls" && have.kind !== "hls") {
        have.kind = "hls";
        changed = true;
      }
      // one sighting as the video itself is enough
      if (!s.weak && have.weak) {
        have.weak = false;
        changed = true;
      }
      if (s.via.startsWith("request")) have.at = this.now();
      if (changed) this.version += 1;
      return;
    }
    this.list.push({ url: s.url, kind: s.kind, via: [s.via], ...(s.role ? { role: s.role } : {}), ...(s.type ? { type: s.type } : {}), headers: real ? (s.headers as Record<string, string>) : {}, realHeaders: real, ...(s.frameUrl ? { frameUrl: s.frameUrl } : {}), weak: !!s.weak, at: this.now() });
    // a flood of pieces never pushes the playlist out: the oldest of its own kind goes, a master playlist last
    const same = this.list.filter((x) => x.kind === s.kind && x.weak === !!s.weak);
    const cap = s.weak ? KEEP_WEAK : KEEP[s.kind];
    if (same.length > cap) {
      const drop = same.find((x) => x.role !== "master") ?? same[0];
      if (drop) this.list.splice(this.list.indexOf(drop), 1);
    }
    if (!s.weak) this.version += 1;
  }

  /** How many streams count (not the pieces a script loaded). */
  count(): number {
    return this.list.filter((x) => !x.weak).length;
  }

  /** The streams to listen to, best first, each with the headers the app sends for it. */
  ranked(): PageStreamCandidate[] {
    const ordered = rankStreams(this.list.map((x) => ({ ...x }))) as Entry[];
    return ordered.map((x) => {
      const h = Object.keys(x.headers).length ? x.headers : (headersFor({}, x.frameUrl ?? "", this.userAgent) as Record<string, string>);
      const lines = Object.entries(h)
        .filter(([k, v]) => typeof v === "string" && !/[\r\n]/.test(k + v))
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");
      return { url: x.url, kind: x.kind, ...(x.role ? { role: x.role } : {}), ...(lines ? { headers: lines } : {}) };
    });
  }
}

/** What the page itself showed, for the reason when no stream was taken. */
export interface PageSigns {
  /** the main document's HTTP status (0: none came) */
  status: number;
  /** the main document did not load (a network error, a crash, the time limit before anything came) */
  loadFailed: boolean;
  /** a request whose address names a "not a robot" check */
  challenge: boolean;
  /** a password field on the page */
  password: boolean;
}

/**
 * Why a page gave no stream, as far as its own signs say: blocked (the site refused, or wants a sign-in or a "not a
 * robot" check: Subtitly never does those), failed (it did not open), or undefined (it opened and showed no video).
 */
export function pageProblem(s: PageSigns): "blocked" | "failed" | undefined {
  if (s.status === 401 || s.status === 403 || s.status === 407 || s.status === 429 || s.status === 451) return "blocked";
  if (s.loadFailed || s.status >= 400) return "failed";
  if (s.challenge || s.password) return "blocked";
  return undefined;
}

/** A request address that names a "prove you are not a robot" check (generic words, no site names). */
export const CHALLENGE_URL = /captcha|\/challenge[-_/.?]|challenge-platform|turnstile|\/botcheck|are-you-human/i;

/** A browser's plain user agent for this engine version (no app name in it: players read it to pick a format). */
export function plainUserAgent(chromeVersion: string, platform: NodeJS.Platform): string {
  const major = /^(\d+)/.exec(chromeVersion)?.[1] ?? "130";
  const os = platform === "win32" ? "Windows NT 10.0; Win64; x64" : platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** The same site (registrable domain, roughly: the last two labels, three for a two-letter second level like co.uk). */
export function sameSite(a: string, b: string): boolean {
  const site = (u: string): string => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      const p = h.split(".");
      if (p.length <= 2 || /^\d+$/.test(p[p.length - 1] ?? "")) return h;
      const twoLevel = (p[p.length - 2] ?? "").length <= 3 && (p[p.length - 1] ?? "").length === 2;
      return p.slice(twoLevel ? -3 : -2).join(".");
    } catch {
      return "";
    }
  };
  const x = site(a);
  return x !== "" && x === site(b);
}

/**
 * The page reader's window opens every document under this sandbox (a Content-Security-Policy header the app adds to
 * the answers of the page and its frames; Blink itself enforces it, in every frame and in every empty frame a script
 * creates, so no script can get around it): scripts, the page's own origin and forms work, so a player plays; there
 * are no modal dialogs (alert, confirm, prompt and PRINT do nothing), no popups, no downloads, and no frame may send
 * the whole page elsewhere. A page's own policy stays in force next to it.
 */
export const PAGE_SANDBOX = "sandbox allow-scripts allow-same-origin allow-forms";

/** The answer's headers with the sandbox policy added (next to any policy the page sends itself). */
export function withPageSandbox(headers: Record<string, string[]> | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = { ...(headers ?? {}) };
  const name = Object.keys(out).find((k) => k.toLowerCase() === "content-security-policy");
  if (name) out[name] = [...(out[name] ?? []), PAGE_SANDBOX];
  else out["Content-Security-Policy"] = [PAGE_SANDBOX];
  return out;
}
