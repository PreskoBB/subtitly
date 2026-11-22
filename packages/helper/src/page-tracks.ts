/**
 * The captions a video platform keeps for a page (YouTube and the other sites yt-dlp knows), read for the browser
 * extension when the browser itself cannot (YouTube hands most captions to a browser only with a token its own player
 * makes). Free: yt-dlp only reads the caption file, never the video. Human-written tracks and automatic ones are told
 * apart; the extension uses the human ones first and marks automatic ones as made by a machine.
 *
 * The address comes from a web page (through the extension), so it is never trusted to point anywhere: yt-dlp runs with
 * its site extractors only (`--use-extractors default,-generic`: an address no extractor knows is "no tracks", never a
 * fetch), and before that the address must be a public web address: http(s), no IP literal or name of this PC or the
 * local network, and every address its name resolves to public too (helper/src/safe-net.ts).
 * The name is not pinned for yt-dlp's own connections (DNS rebinding between our check and its fetch): accepted on
 * purpose, because without the generic extractor yt-dlp only fetches the domains of the sites it has an extractor for.
 */
import { randomUUID } from "node:crypto";
import { type Cue, normalizeLangCode } from "@subtitly/core";
import { YtdlpError } from "./errors.js";
import { type Lookup, hostOk, urlOk } from "./safe-net.js";
import { fetchCaptions, fetchMeta, type YtdlpOptions } from "./ytdlp.js";

export interface PageTrackRequest {
  pageUrl: string;
  /** The track's language as the page named it ("en", "pt-BR"). */
  lang: string;
  /** An automatic (machine-made) track. */
  auto: boolean;
}

export interface PageTrackDeps {
  meta(url: string, o: YtdlpOptions): Promise<{ subtitles: string[]; autoCaptions: string[] }>;
  captions(url: string, key: string, auto: boolean, workDir: string, id: string, o: YtdlpOptions): Promise<Cue[]>;
}

export const realPageTrackDeps: PageTrackDeps = { meta: fetchMeta, captions: fetchCaptions };

export { ipBlocked, type Lookup } from "./safe-net.js";

/** The first check, on the address alone: http(s), a public name with a dot, or a public IP literal. */
export const pageTrackUrlOk = (u: string): boolean => urlOk(u);

/** The second check: every address the name resolves to is public (a name that points at this PC or the LAN is refused). */
export const pageTrackHostOk = (u: string, lookup?: Lookup): Promise<boolean> => hostOk(u, lookup ? { lookup } : {});

export function parsePageTrackRequest(body: Record<string, unknown>): PageTrackRequest | undefined {
  const pageUrl = typeof body.pageUrl === "string" ? body.pageUrl.slice(0, 2000) : "";
  const lang = typeof body.lang === "string" ? body.lang.slice(0, 20) : "";
  if (!pageUrl || !pageTrackUrlOk(pageUrl) || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(lang)) return undefined;
  return { pageUrl, lang, auto: body.auto === true };
}

/** yt-dlp's key for the track: the same name, else the same base language ("pt-BR" for "pt", "en-orig" for an automatic "en"). */
export function pickKey(keys: readonly string[], lang: string, auto: boolean): string | undefined {
  const want = lang.toLowerCase();
  const base = (k: string): string => normalizeLangCode(k.split("-")[0] ?? k) ?? k.toLowerCase();
  const usable = keys.filter((k) => k !== "live_chat");
  if (auto) {
    // an automatic track in the spoken language is "<lang>-orig"; plain "<lang>" there is YouTube's machine translation of it
    const orig = usable.find((k) => k.toLowerCase() === `${want}-orig`) ?? usable.find((k) => /-orig$/i.test(k) && base(k) === base(want));
    if (orig) return orig;
  }
  return usable.find((k) => k.toLowerCase() === want) ?? usable.find((k) => base(k) === base(want));
}

export class PageTrackService {
  private readonly metaCache = new Map<string, { at: number; meta: Promise<{ subtitles: string[]; autoCaptions: string[] }> }>();

  constructor(
    private readonly deps: PageTrackDeps,
    private readonly o: { workDir: () => string; env?: NodeJS.ProcessEnv; lookup?: Lookup; retryDelayMs?: number },
  ) {}

  private opts(signal?: AbortSignal): YtdlpOptions {
    // never yt-dlp's generic extractor here: a page could otherwise make it fetch any address
    return { siteExtractorsOnly: true, ...(this.o.env ? { env: this.o.env } : {}), ...(signal ? { signal } : {}) };
  }

  private meta(url: string, signal?: AbortSignal): Promise<{ subtitles: string[]; autoCaptions: string[] }> {
    const hit = this.metaCache.get(url);
    if (hit && Date.now() - hit.at < 15 * 60_000) return hit.meta;
    const meta = this.deps.meta(url, this.opts(signal));
    meta.catch(() => this.metaCache.delete(url));
    this.metaCache.set(url, { at: Date.now(), meta });
    if (this.metaCache.size > 30) this.metaCache.delete(this.metaCache.keys().next().value as string);
    return meta;
  }

  /**
   * Can yt-dlp (its site extractors only) read this page's video? Free: the same list request as read(), kept 15 minutes.
   * The extension asks when it sees no stream address on a page (a player fed in pieces): then the app can still listen
   * to the page through yt-dlp, and "Make subtitles from the sound" is offered as anywhere else (BUG-207).
   */
  async readable(pageUrl: string, signal?: AbortSignal): Promise<boolean> {
    if (!pageTrackUrlOk(pageUrl) || !(await pageTrackHostOk(pageUrl, this.o.lookup))) return false;
    try {
      await this.meta(pageUrl, signal);
      return true;
    } catch (e) {
      if (signal?.aborted) throw e;
      return false;
    }
  }

  /** The cues of one track of the page, or an empty list when the platform has no such track (or is no platform yt-dlp knows). */
  async read(req: PageTrackRequest, signal?: AbortSignal): Promise<{ cues: Cue[]; key?: string }> {
    if (!(await pageTrackHostOk(req.pageUrl, this.o.lookup))) return { cues: [] };
    let meta: { subtitles: string[]; autoCaptions: string[] };
    try {
      meta = await this.meta(req.pageUrl, signal);
    } catch (e) {
      // "Unsupported URL" (no site extractor for it) and the like: no tracks, not an error
      if (e instanceof YtdlpError && (e.kind === "unavailable" || /no suitable extractor|unsupported url/i.test(e.message))) return { cues: [] };
      throw e;
    }
    const key = pickKey(req.auto ? meta.autoCaptions : meta.subtitles, req.lang, req.auto);
    if (!key) return { cues: [] };
    const once = (): Promise<Cue[]> => this.deps.captions(req.pageUrl, key, req.auto, this.o.workDir(), `pt-${randomUUID().slice(0, 8)}`, this.opts(signal));
    try {
      return { cues: await once(), key };
    } catch (e) {
      // YouTube refuses a caption file now and then ("429 Too Many Requests": yt-dlp warns, writes nothing and exits 0):
      // a second try a moment later usually gets it
      if (signal?.aborted || !(e instanceof YtdlpError && e.kind === "unavailable")) throw e;
      await new Promise((r) => setTimeout(r, this.o.retryDelayMs ?? 2500));
      return { cues: await once(), key };
    }
  }
}
