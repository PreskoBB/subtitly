/**
 * yt-dlp wrapper for links: real subtitles first, then automatic captions, else the audio. We only ask yt-dlp for
 * metadata, caption files (WebVTT, parsed by core) and, as the last resort, the audio track.
 */
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createReadStream, existsSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Cue, normalizeLangCode, parseVtt } from "@subtitly/core";
import { ProcessError, ProcessTimeoutError, ffmpegPath, ffprobePath, run } from "@subtitly/core/node";
import { DownloadLimitError, LiveStreamError, YtdlpError } from "./errors.js";
import { DIRECT_FORMATS, type NetPolicy, hostOk, startRelay, urlOk } from "./safe-net.js";
import { type SumsVerifier, verifyYtdlpSums } from "./ytdlp-signature.js";

export interface YtdlpMeta {
  id: string;
  title: string;
  durationSec: number;
  /** Spoken language of the video when the site says so. */
  language?: string;
  /** Manually written subtitle languages: key as yt-dlp names it ("en", "bg", "pt-BR"). */
  subtitles: string[];
  /** Automatic captions: keys as yt-dlp names them ("en-orig", "en", "bg"...). */
  autoCaptions: string[];
  webpageUrl: string;
  /** The site says the video is live or about to start: it has no end to download. (An unknown length alone is NOT live.) */
  live?: boolean;
  /** A live stream that has ended and whose recording the site does not offer: there is nothing to listen to (BUG-214). */
  noRecording?: boolean;
  /** The media address yt-dlp chose (sound first), its request headers and protocol: what measures a length the site does not give. */
  mediaUrl?: string;
  mediaHeaders?: Record<string, string>;
  protocol?: string;
  /** Size (bytes) and total bitrate (kbit/s) when the site gives them: their quotient is a length. */
  sizeBytes?: number;
  bitrateKbps?: number;
}

export interface UrlPlan {
  action: "subs" | "translate-subs" | "auto" | "translate-auto" | "audio";
  /** yt-dlp language key to download. */
  key?: string;
  /** Normalised ISO code of that track. */
  from?: string;
}

const base = (key: string): string => normalizeLangCode(key.split("-")[0]) ?? key.toLowerCase();

/**
 * Cheapest-first choice for a link (same ladder as files, minus the cache which the engine checks):
 * real subtitles in the target language -> real subtitles in another language (English first) ->
 * automatic captions in the spoken language -> audio + speech recognition.
 * YouTube offers "auto-translated" captions in every language; those are worse than ours, so only the
 * original-language automatic track is used, and only as a source to translate.
 */
export function planFromMeta(meta: Pick<YtdlpMeta, "subtitles" | "autoCaptions" | "language">, target: string): UrlPlan {
  const manual = meta.subtitles.filter((k) => k !== "live_chat" && !/^(und|zxx)$/i.test(k));
  const exact = (keys: string[]): string | undefined => keys.find((k) => k.toLowerCase() === target) ?? keys.find((k) => base(k) === target);
  const sameManual = exact(manual);
  if (sameManual) return { action: "subs", key: sameManual, from: target };

  const otherManual = [...manual].sort((a, b) => Number(base(a) !== "en") - Number(base(b) !== "en"))[0];
  if (otherManual) return { action: "translate-subs", key: otherManual, from: base(otherManual) };

  const auto = meta.autoCaptions.filter((k) => k !== "live_chat");
  const spoken = meta.language ? base(meta.language) : undefined;
  const orig = auto.find((k) => /-orig$/i.test(k)) ?? (spoken ? auto.find((k) => k.toLowerCase() === spoken || base(k) === spoken) : undefined);
  if (orig) {
    const from = base(orig.replace(/-orig$/i, ""));
    return from === target ? { action: "auto", key: orig, from } : { action: "translate-auto", key: orig, from };
  }
  return { action: "audio" };
}

/**
 * Automatic YouTube captions repeat each line in the next cue (rolling captions) and contain 10 ms "gap" cues.
 * Keep each line once, in the cue where it first appears, and drop cues that end up empty.
 */
export function dedupeRollingCaptions(cues: readonly Cue[]): Cue[] {
  const out: Cue[] = [];
  let prevLines: string[] = [];
  for (const cue of cues) {
    const lines = cue.text.split("\n").map((l) => l.trim()).filter(Boolean);
    const fresh = lines.filter((l) => !prevLines.includes(l));
    prevLines = lines;
    if (fresh.length === 0) continue;
    if (cue.end - cue.start < 60 && fresh.length === lines.length && out.length > 0) continue;
    out.push({ ...cue, id: out.length + 1, text: fresh.join("\n") });
  }
  // Rolling captions leave each cue's end at the next cue's start; fix overlaps so cues do not stack.
  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i] as Cue;
    const next = out[i + 1] as Cue;
    if (cur.end > next.start) cur.end = Math.max(cur.start + 200, next.start);
  }
  return out;
}

/** Names Windows reserves for devices: "CON.bg.srt" is not a file you can make. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A page or video title as a Windows file name: no characters Windows refuses, no trailing dot or space, no device name,
 * at most 120 characters cut on a character (never in the middle of an emoji), "video" when nothing is left.
 */
export function safeFileName(name: string | undefined): string {
  const cleaned = String(name ?? "")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = Array.from(cleaned).slice(0, 120).join("").replace(/[. ]+$/, "").replace(/^[. ]+/, "");
  if (!cut) return "video";
  return RESERVED_NAME.test(cut) ? `${cut}_` : cut;
}

export interface YtdlpOptions {
  /** Settings path (a person's own yt-dlp); else the newest good copy (see YtdlpUpdater), then SUBTITLY_YTDLP, then PATH. */
  path?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * Only yt-dlp's site extractors (YouTube, Vimeo, ...), never its "generic" one that fetches any address: for addresses a
   * web page handed over (the browser extension's page-track path), so a page cannot make yt-dlp fetch an address on the
   * person's network. Links the person pastes keep the generic extractor. Default off.
   */
  siteExtractorsOnly?: boolean;
  /** Ends the yt-dlp run (its whole process tree) after this long. */
  timeoutMs?: number;
  /** Tests: does a host name resolve (the "offline, or only this address?" check)? */
  resolves?: (host: string) => Promise<boolean>;
  /** Tests: runs the program instead of core's run() (same contract: the tree ends on abort and time-out). */
  runner?: typeof run;
}

/** The copy the updater fetched and checked (set by YtdlpUpdater when it is newer than the one that ships with the app). */
let updatedCopy: string | undefined;

/** Development: the copy `npm run fetch-ytdlp` puts into packages/app/bin (the one the installer ships). */
function devCopy(): string | undefined {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  } catch {
    return undefined;
  }
}

export function resolveYtdlp(path: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  for (const p of [path, updatedCopy, env.SUBTITLY_YTDLP, devCopy()]) {
    if (p && existsSync(p)) return p;
  }
  return path || env.SUBTITLY_YTDLP || "yt-dlp";
}

/** Arguments that beat YouTube's bot check without cookies (tested 2026-10: web_embedded client + Node as JS runtime). */
export const COMMON_ARGS = ["--no-playlist", "--no-warnings", "--no-progress", "--js-runtimes", "node", "--extractor-args", "youtube:player_client=web_embedded"];

/**
 * YouTube needs a JavaScript runtime to solve its challenges, and a person's PC has no Node on its path. The desktop app
 * is Electron, which IS Node when started with ELECTRON_RUN_AS_NODE=1: SUBTITLY_JS_RUNTIME names that program and
 * yt-dlp is told to use it ("--js-runtimes node:<path>"). Without it yt-dlp looks for `node` on the path (development).
 */
export function jsRuntimeArgs(env: NodeJS.ProcessEnv = process.env): { args: string[]; env: Record<string, string> } {
  const runtime = env.SUBTITLY_JS_RUNTIME;
  const args = [...COMMON_ARGS];
  if (!runtime) return { args, env: {} };
  const i = args.indexOf("--js-runtimes");
  args[i + 1] = `node:${runtime}`;
  return { args, env: { ELECTRON_RUN_AS_NODE: "1" } };
}

/** yt-dlp / Python network failures, as they appear on stderr (Windows and Linux wording). */
export const NETWORK_FAILURE = /getaddrinfo failed|failed to resolve|name or service not known|temporary failure in name resolution|nodename nor servname|network is unreachable|no route to host|connection (?:refused|reset|aborted)|remotedisconnected|timed out|timeout|ssl: |certificate verify failed|errno 1100[0-9]|\[errno (?:-2|-3|101|104|110|111)\]|unable to download (?:webpage|api page|json metadata|m3u8 information)[^\n]*(?:urlopen error|connection|resolve|ssl|timed)/i;

export function classifyFailure(stderr: string): YtdlpError {
  const msg = stderr.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
  if (/sign in to confirm|not a bot|confirm you.re not/i.test(stderr)) return new YtdlpError("bot", msg);
  // the link could not be reached at all: a dead address, no connection, a name that does not resolve, a stalled server
  // (whether this PC is offline or only that address is dead is told apart afterwards: reachability)
  if (NETWORK_FAILURE.test(stderr)) return new YtdlpError("network", msg);
  if (/video unavailable|private video|has been removed|this video is not available|unsupported url|unable to extract|does not exist/i.test(stderr)) return new YtdlpError("unavailable", msg);
  return new YtdlpError("failed", msg || "yt-dlp failed");
}

/** No route at all (as opposed to a name that does not resolve or a server that refuses). */
const NO_ROUTE = /network is unreachable|no route to host|\[errno (?:101|113)\]|errno 1005[01]|errno 10065/i;

/** The host the app talks to anyway (OpenRouter): when its name resolves, this PC has a working connection. */
export const REFERENCE_HOST = "openrouter.ai";

async function hostResolves(host: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      dnsLookup(host),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("lookup timed out")), 3000);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A link that could not be reached: is this PC offline, or is only that address dead? Two name lookups, nothing more:
 * the link's own host and the host the app talks to anyway. "Offline" only when neither resolves (no DNS at all), or
 * there is no route and the reference does not resolve; a name that does not resolve or a server that refuses while
 * other names resolve is "that address can't be reached".
 */
export async function reachability(url: string, stderr: string, resolves: (host: string) => Promise<boolean> = hostResolves): Promise<"offline" | "unreachable"> {
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    /* no host to look up */
  }
  const [linkOk, refOk] = await Promise.all([host && !isIP(host) ? resolves(host) : Promise.resolve(false), resolves(REFERENCE_HOST)]);
  if (refOk) return "unreachable";
  return linkOk && !NO_ROUTE.test(stderr) ? "unreachable" : "offline";
}

interface YtdlpRun {
  stdout: string;
  stderr: string;
}

async function ytdlpRun(args: string[], o: YtdlpOptions): Promise<YtdlpRun> {
  const bin = resolveYtdlp(o.path, o.env);
  const js = jsRuntimeArgs(o.env ?? process.env);
  try {
    const res = await (o.runner ?? run)(bin, [...js.args, ...(o.siteExtractorsOnly ? ["--use-extractors", "default,-generic"] : []), ...args], {
      signal: o.signal,
      binaryStdout: true,
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      env: { ...(o.env ?? process.env), ...js.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    if (res.code !== 0) {
      const err = classifyFailure(res.stderrTail);
      // the link is always the last argument
      if (err.kind === "network" && (await reachability(args[args.length - 1] ?? "", res.stderrTail, o.resolves)) === "unreachable") throw new YtdlpError("unreachable", err.message);
      throw err;
    }
    return { stdout: res.stdout.toString("utf8"), stderr: res.stderrTail };
  } catch (e) {
    if (e instanceof YtdlpError) throw e;
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new YtdlpError("missing", `${bin} was not found`);
    throw e;
  }
}

async function ytdlp(args: string[], o: YtdlpOptions): Promise<string> {
  return (await ytdlpRun(args, o)).stdout;
}

/** What yt-dlp's live_status says about a video that has no end (or no beginning yet). Nothing else means live. */
export const LIVE_STATES: ReadonlySet<string> = new Set(["is_live", "is_upcoming"]);

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** The format yt-dlp would download for the sound (one with sound and no picture first), from its JSON. */
function chosenFormat(j: Record<string, unknown>): Record<string, unknown> {
  const req = Array.isArray(j.requested_formats) ? (j.requested_formats as Record<string, unknown>[]) : [];
  return req.find((f) => f && f.vcodec === "none" && typeof f.url === "string") ?? req.find((f) => f && typeof f.url === "string") ?? j;
}

export async function fetchMeta(url: string, o: YtdlpOptions = {}): Promise<YtdlpMeta> {
  // subtitles and metadata need no video format: a moment when YouTube lists none ("Requested format is not available") is no error here
  const out = await ytdlp(["-J", "--skip-download", "--ignore-no-formats-error", url], o);
  const j = JSON.parse(out) as Record<string, unknown>;
  const keys = (v: unknown): string[] => (v && typeof v === "object" ? Object.keys(v as object) : []);
  const language = typeof j.language === "string" ? j.language : undefined;
  return {
    id: String(j.id ?? "video"),
    title: String(j.title ?? j.id ?? "video"),
    // 0 = unknown (a live stream, a site that does not say): nothing paid is ever started on it
    durationSec: Number.isFinite(Number(j.duration)) && Number(j.duration) > 0 ? Number(j.duration) : 0,
    ...(language ? { language } : {}),
    subtitles: keys(j.subtitles),
    autoCaptions: keys(j.automatic_captions),
    webpageUrl: String(j.webpage_url ?? ""),
    ...(j.is_live === true || LIVE_STATES.has(String(j.live_status ?? "")) ? { live: true } : {}),
    // an ended live stream with nothing to download (the length the site reports for it is the stream's whole life)
    ...((j.live_status === "post_live" || j.live_status === "was_live") && (!Array.isArray(j.formats) || j.formats.length === 0) ? { noRecording: true } : {}),
    ...mediaOf(j),
  };
}

function mediaOf(j: Record<string, unknown>): Partial<YtdlpMeta> {
  const f = chosenFormat(j);
  const url = typeof f.url === "string" && /^https?:\/\//i.test(f.url) ? f.url : undefined;
  if (!url) return {};
  const h = f.http_headers ?? j.http_headers;
  const headers = h && typeof h === "object" ? Object.fromEntries(Object.entries(h as Record<string, unknown>).filter((x): x is [string, string] => typeof x[1] === "string" && !/[\r\n]/.test(x[0] + x[1]))) : undefined;
  const size = num(f.filesize) ?? num(f.filesize_approx) ?? num(j.filesize) ?? num(j.filesize_approx);
  const kbps = num(f.tbr) ?? num(j.tbr) ?? num(f.abr) ?? num(j.abr);
  return {
    mediaUrl: url,
    ...(headers && Object.keys(headers).length ? { mediaHeaders: headers } : {}),
    ...(typeof f.protocol === "string" ? { protocol: f.protocol } : {}),
    ...(size ? { sizeBytes: size } : {}),
    ...(kbps ? { bitrateKbps: kbps } : {}),
  };
}

export interface MeasureOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * The address did NOT come from the person (the extension, the overlay, any other program): it is checked by safe-net
   * (urlOk, hostOk, a vetted lookup at every connection) and ffprobe reads it only through the one-target relay. Only an
   * address the person typed or pasted in the window leaves this off.
   */
  page?: boolean;
  net?: Omit<NetPolicy, "allowOrigin">;
  /** Tests: runs ffprobe. */
  runner?: typeof run;
  timeoutMs?: number;
}

/**
 * The length of a video whose site does not say it (an archive page, a plain file on a server): ffprobe reads the media
 * address yt-dlp chose (its header: a few kilobytes, never the whole file), else size / bitrate. Undefined when neither
 * works: the job then offers a capped price instead of guessing. An address a web page handed over is read only through
 * safe-net's relay, as a plain container; one the person typed or pasted is read directly (web protocols only).
 */
export async function measureLength(meta: Pick<YtdlpMeta, "mediaUrl" | "mediaHeaders" | "protocol" | "sizeBytes" | "bitrateKbps">, o: MeasureOptions = {}): Promise<number | undefined> {
  const env = o.env ?? process.env;
  const url = meta.mediaUrl;
  const hls = /m3u8|dash|f4m|ism/i.test(meta.protocol ?? "") || /\.(m3u8|mpd)(\?|$)/i.test(url ?? "");
  if (url && !(o.page && hls)) {
    let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
    try {
      // a header value with CR or LF is never forwarded
      const headers = Object.fromEntries(Object.entries(meta.mediaHeaders ?? {}).filter(([k, v]) => typeof v === "string" && !/[\r\n]/.test(k + v)));
      let input = url;
      let args: string[];
      if (o.page) {
        // safe-net first: an address on this PC or the home network is refused before any connection
        const policy = o.net ?? {};
        if (!urlOk(url, policy) || !(await hostOk(url, policy))) throw new Error("refused address");
        relay = await startRelay(url, headers, policy);
        input = relay.url;
        args = ["-protocol_whitelist", "http,tcp", "-format_whitelist", DIRECT_FORMATS];
      } else {
        const h = Object.entries(headers).filter(([k]) => /^(referer|origin|user-agent|cookie|accept-language)$/i.test(k)).map(([k, v]) => `${k}: ${v}\r\n`).join("");
        args = ["-protocol_whitelist", "http,https,tcp,tls,crypto", ...(h ? ["-headers", h] : [])];
      }
      const r = await (o.runner ?? run)(ffprobePath(env), ["-v", "error", ...args, "-rw_timeout", "15000000", "-show_entries", "format=duration", "-of", "json", input], { binaryStdout: true, signal: o.signal, timeoutMs: o.timeoutMs ?? 45_000 });
      if (r.code === 0) {
        const d = Number((JSON.parse(r.stdout.toString("utf8") || "{}") as { format?: { duration?: unknown } }).format?.duration);
        if (Number.isFinite(d) && d > 0) return d;
      }
    } catch (e) {
      if (o.signal?.aborted) throw e;
      /* not readable that way: the size and bitrate may still tell */
    } finally {
      await relay?.close().catch(() => undefined);
    }
  }
  if (meta.sizeBytes && meta.bitrateKbps) return (meta.sizeBytes * 8) / (meta.bitrateKbps * 1000);
  return undefined;
}

/** Download one caption track (manual or automatic) as WebVTT and parse it. */
export async function fetchCaptions(url: string, key: string, auto: boolean, workDir: string, id: string, o: YtdlpOptions = {}): Promise<Cue[]> {
  const dir = join(workDir, `yt-${id}`.replace(/[^\w.-]/g, "_"));
  await mkdir(dir, { recursive: true });
  try {
    await ytdlp(["--skip-download", "--ignore-no-formats-error", auto ? "--write-auto-subs" : "--write-subs", "--sub-langs", key, "--sub-format", "vtt", "-o", join(dir, "c.%(ext)s"), url], o);
    const file = (await readdir(dir)).find((f) => f.endsWith(".vtt"));
    if (!file) throw new YtdlpError("unavailable", "no caption file was written");
    const cues = parseVtt(await readFile(join(dir, file), "utf8"));
    return auto ? dedupeRollingCaptions(cues) : cues;
  } finally {
    await removeFolder(dir);
  }
}

/** The longest video whose sound is downloaded and listened to. */
export const AUDIO_MAX_SEC = 6 * 3600;
/** The most sound a download may write (all of its pieces together). */
export const AUDIO_MAX_BYTES = 3 * 1024 ** 3;
/** How long a download may take: ten minutes plus twice the video's length (a slow site), never more than a day. */
export const audioTimeoutMs = (durationSec: number): number => Math.min(24 * 3600_000, 10 * 60_000 + 2 * Math.max(0, durationSec) * 1000);

export interface AudioLimits {
  /** The video's length as the site reported it (fetchMeta) or as measured. Required, unless `lengthUnknown`. */
  durationSec?: number;
  /**
   * The length could not be found out and the person agreed to the capped price: the download starts anyway (still never a
   * live stream), within the size and time limits for the longest allowed video; the caller measures the file afterwards.
   */
  lengthUnknown?: boolean;
  maxDurationSec?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** How often the size of the download is looked at (ms). */
  checkEveryMs?: number;
}

/** The size of everything in a folder (a download in pieces writes several files). */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const f of await readdir(dir, { recursive: true }).catch(() => [] as string[])) {
    total += await stat(join(dir, String(f))).then((s) => (s.isFile() ? s.size : 0), () => 0);
  }
  return total;
}

/** A folder removed even while a program that was just stopped still holds a file in it for a moment (Windows). */
const removeFolder = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);

/**
 * Download the best audio-only stream. The caller deletes the file (and its folder) afterwards. Hard limits, whatever
 * the site says: a video with no known end (live) or longer than six hours is never started, the download stops when
 * it passes 3 GB or takes longer than its time, and a stopped, cancelled or failed download leaves nothing behind.
 */
export async function fetchAudio(url: string, workDir: string, id: string, o: YtdlpOptions & AudioLimits = {}): Promise<string> {
  const maxSec = o.maxDurationSec ?? AUDIO_MAX_SEC;
  const maxBytes = o.maxBytes ?? AUDIO_MAX_BYTES;
  const dur = o.durationSec ?? 0;
  if (!(dur > 0) && !o.lengthUnknown) throw new LiveStreamError();
  if (dur > maxSec) throw new DownloadLimitError("duration");
  const dir = join(workDir, `yt-${id}`.replace(/[^\w.-]/g, "_"));
  await mkdir(dir, { recursive: true });
  // the person's Cancel stops the download, and so does a download that grows past its size
  const ac = new AbortController();
  const onAbort = (): void => ac.abort(o.signal?.reason);
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener("abort", onAbort, { once: true });
  let tooBig = false;
  const watch = setInterval(() => {
    void folderBytes(dir).then((n) => {
      if (n > maxBytes && !ac.signal.aborted) {
        tooBig = true;
        ac.abort();
      }
    });
  }, o.checkEveryMs ?? 2000);
  watch.unref?.();
  let ran: YtdlpRun;
  try {
    ran = await ytdlpRun(
      [
        "-f", "bestaudio[ext=m4a]/bestaudio/best",
        // yt-dlp's own checks as well: nothing live, nothing longer than the limit, no file bigger than the limit
        // (with an unknown length "<=?" lets a missing duration through; a live stream never)
        "--match-filters", `!is_live & duration ${dur > 0 ? "<=" : "<=?"} ${Math.floor(maxSec)}`,
        "--max-filesize", String(maxBytes),
        "-o", join(dir, "audio.%(ext)s"),
        url,
      ],
      { ...o, signal: ac.signal, timeoutMs: o.timeoutMs ?? audioTimeoutMs(dur > 0 ? dur : maxSec) },
    );
  } catch (e) {
    await removeFolder(dir);
    if (tooBig) throw new DownloadLimitError("size");
    if (e instanceof ProcessTimeoutError) throw new DownloadLimitError("time");
    throw e;
  } finally {
    clearInterval(watch);
    o.signal?.removeEventListener("abort", onAbort);
  }
  const file = (await readdir(dir)).find((f) => f.startsWith("audio.") && !/\.part|\.ytdl$|-Frag\d/i.test(f));
  if (file && o.lengthUnknown) {
    // belt and braces for a length nobody could tell: never more than the limit reaches the paid listening
    const full = join(dir, file);
    const cut = join(dir, `cut${file.slice(file.indexOf("."))}`);
    const r = await (o.runner ?? run)(ffmpegPath(o.env ?? process.env), ["-hide_banner", "-nostdin", "-v", "error", "-i", full, "-t", String(Math.floor(maxSec)), "-map", "0:a:0", "-vn", "-sn", "-dn", "-c", "copy", "-y", cut], { signal: o.signal, timeoutMs: 15 * 60_000 }).catch((e: unknown) => {
      if (o.signal?.aborted) throw e;
      return undefined;
    });
    if (!r || r.code !== 0 || !existsSync(cut)) {
      await removeFolder(dir);
      throw new ProcessError("the sound could not be cut to the time limit", r?.code ?? null, r?.stderrTail ?? "");
    }
    await rm(full, { force: true });
    return cut;
  }
  if (!file) {
    await removeFolder(dir);
    const said = `${ran.stdout}\n${ran.stderr}`;
    if (/does not pass filter[^\n]*is_live/i.test(said)) throw new LiveStreamError("yt-dlp says the video is live");
    if (/larger than max-filesize/i.test(said)) throw new DownloadLimitError("size");
    if (/does not pass filter/i.test(said)) throw new DownloadLimitError("duration");
    throw new YtdlpError("failed", "no audio file was written");
  }
  return join(dir, file);
}

export async function removeDownload(file: string): Promise<void> {
  await removeFolder(dirname(file));
}

/**
 * At start (no job runs yet): the half-written downloads an earlier run left in the work folder after a crash or a
 * forced quit (a link's sound, a stream's sound, the prepared sound for listening). The translation checkpoints stay:
 * they hold paid work.
 */
export async function clearStaleWork(workDir: string): Promise<string[]> {
  const gone: string[] = [];
  for (const name of await readdir(workDir).catch(() => [] as string[])) {
    if (!/^(yt-|stream-|sync-|arch-)|^audio-\d+-\d+-\d+\.ogg$/.test(name)) continue;
    await removeFolder(join(workDir, name));
    gone.push(name);
  }
  return gone;
}

// ------------------------------------------------------------------ yt-dlp keeps itself current

/**
 * Video sites change every few weeks and yt-dlp follows them with a new release, so the copy that ships with the app
 * ages fast. At most once a day (and never while a job runs) the newest release is fetched into a folder the person
 * can write to, checked against the release's own SHA2-256SUMS and test-run; only then is it used. The switch is the
 * rename of a small state file, the older fetched copy is removed afterwards, and the copy that came with the app stays
 * as the fallback. Offline or anything unexpected: nothing changes, nothing is shown, the next try is a day later.
 */
export const YTDLP_ASSETS: Readonly<Record<string, string>> = { win32: "yt-dlp.exe", linux: "yt-dlp_linux" };
export const YTDLP_RELEASES = "https://github.com/yt-dlp/yt-dlp/releases";
export const YTDLP_CHECK_EVERY_MS = 24 * 3600_000;

export interface YtdlpCopyState {
  /** The fetched copy (absolute path) and its version ("2026.11.10"). */
  file?: string;
  version?: string;
  sha256?: string;
  /** When the last check ended (epoch ms), whatever its result. */
  checkedAt?: number;
  /** The shipped copy, recognised by size and time, and its version (so it is run once, not on every start). */
  bundledKey?: string;
  bundledVersion?: string;
}

export interface YtdlpUpdaterOptions {
  /** Folder for the fetched copies and state.json. */
  dir: string;
  /** The copy that ships with the app (SUBTITLY_YTDLP): the fallback. */
  bundled?: string;
  platform?: NodeJS.Platform;
  /** Base of the release pages (tests point it at a local server). */
  releases?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** True while a job runs: the check waits for a quiet moment. */
  busy?: () => boolean;
  log?: (line: string) => void;
  /** Runs `<file> --version` (tests replace it). */
  version?: (file: string) => Promise<string | undefined>;
  /** Checks SHA2-256SUMS.sig; default: yt-dlp's pinned release key (tests use a key of their own). */
  verifySums?: SumsVerifier;
}

/** Where the fetched copies live: with the app's other machine-local data, never inside the program folder. */
export function ytdlpCopyDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.SUBTITLY_YTDLP_DIR) return env.SUBTITLY_YTDLP_DIR;
  if (env.SUBTITLY_HOME) return join(env.SUBTITLY_HOME, "yt-dlp");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Subtitly", "yt-dlp");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "subtitly", "yt-dlp");
}

/** "2026.11.10" > "2026.10.01"; "2026.11.10.1" > "2026.11.10"; a version beats anything that is not one. */
export function compareYtdlpVersions(a: string | undefined, b: string | undefined): number {
  const parse = (v: string | undefined): number[] | undefined => (v && /^\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$/.test(v) ? v.split(".").map(Number) : undefined);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 4; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** "<64 hex>  <file>" lines (sha256sum format) -> Map(file -> hash). */
export function parseYtdlpSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line);
    if (m) out.set(m[2] as string, (m[1] as string).toLowerCase());
  }
  return out;
}

const sha256Of = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

async function runVersion(file: string): Promise<string | undefined> {
  try {
    const r = await run(file, ["--version"], { binaryStdout: true, env: { ...process.env, PYTHONUTF8: "1" } });
    const v = r.stdout.toString("utf8").trim().split(/\s+/)[0];
    return r.code === 0 && v && /^\d{4}\.\d/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const OFFLINE = /fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|ETIMEDOUT|timed? ?out|aborted|network/i;

export class YtdlpUpdater {
  private state: YtdlpCopyState = {};
  private running: Promise<string> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly versionOf: (file: string) => Promise<string | undefined>;
  private readonly verifySums: SumsVerifier;

  constructor(private readonly o: YtdlpUpdaterOptions) {
    this.platform = o.platform ?? process.platform;
    this.now = o.now ?? Date.now;
    this.fetchImpl = o.fetch ?? fetch;
    this.versionOf = o.version ?? runVersion;
    this.verifySums = o.verifySums ?? verifyYtdlpSums;
  }

  private get stateFile(): string {
    return join(this.o.dir, "state.json");
  }

  private bundledKey(): string | undefined {
    try {
      const s = this.o.bundled ? statSync(this.o.bundled) : undefined;
      return s ? `${s.size}:${Math.round(s.mtimeMs)}` : undefined;
    } catch {
      return undefined;
    }
  }

  private bundledOk(): boolean {
    return !!this.o.bundled && existsSync(this.o.bundled);
  }

  /** The copy jobs use: the fetched one when it is there and newer than the shipped one, else the shipped one. */
  best(): string | undefined {
    const s = this.state;
    const fetchedOk = !!s.file && existsSync(s.file);
    // the shipped copy changes with an app update: until its version is known again, it is the one to trust
    const shippedKnown = s.bundledKey !== undefined && s.bundledKey === this.bundledKey();
    if (fetchedOk && (!this.bundledOk() || (shippedKnown && compareYtdlpVersions(s.version, s.bundledVersion) > 0))) return s.file;
    return this.bundledOk() ? this.o.bundled : fetchedOk ? s.file : undefined;
  }

  /** What Settings shows: the version in use, and whether it is a fetched one. */
  info(): { version?: string; updated: boolean; checkedAt?: number } {
    const best = this.best();
    const updated = !!best && best === this.state.file;
    const version = updated ? this.state.version : this.state.bundledKey === this.bundledKey() ? this.state.bundledVersion : undefined;
    return { ...(version ? { version } : {}), updated, ...(this.state.checkedAt ? { checkedAt: this.state.checkedAt } : {}) };
  }

  /** Read the state and point resolveYtdlp() at the newest good copy. */
  async load(): Promise<void> {
    try {
      this.state = JSON.parse(await readFile(this.stateFile, "utf8")) as YtdlpCopyState;
    } catch {
      this.state = {};
    }
    this.apply();
  }

  private apply(): void {
    const best = this.best();
    updatedCopy = best && best === this.state.file ? best : undefined;
  }

  private async save(): Promise<void> {
    await mkdir(this.o.dir, { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), "utf8");
    await rename(tmp, this.stateFile);
  }

  /**
   * Check now unless the last check is less than a day old (force: check anyway). Resolves with what happened:
   * "recent" | "current" | "updated" | "offline" | "failed" | "unsupported". Never rejects.
   */
  check(force = false): Promise<string> {
    this.running ??= this.doCheck(force).finally(() => (this.running = undefined));
    return this.running;
  }

  /** First check a few minutes after the start, then once a day; a running job postpones it by ten minutes. */
  start(firstDelayMs = 3 * 60_000): void {
    const tick = (delay: number): void => {
      this.timer = setTimeout(() => {
        if (this.o.busy?.()) return tick(10 * 60_000);
        void this.check().then(() => tick(Math.max(60_000, YTDLP_CHECK_EVERY_MS - (this.now() - (this.state.checkedAt ?? 0)))));
      }, delay);
      this.timer.unref?.();
    };
    tick(firstDelayMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  private async doCheck(force: boolean): Promise<string> {
    const asset = YTDLP_ASSETS[this.platform];
    if (!asset) return "unsupported";
    if (!force && this.state.checkedAt && this.now() - this.state.checkedAt < YTDLP_CHECK_EVERY_MS) return "recent";
    const log = this.o.log ?? (() => undefined);
    const base = (this.o.releases ?? YTDLP_RELEASES).replace(/\/+$/, "");
    try {
      // the version of the shipped copy (run once per shipped file)
      const key = this.bundledKey();
      if (key && key !== this.state.bundledKey && this.o.bundled) {
        const v = await this.versionOf(this.o.bundled);
        if (v) Object.assign(this.state, { bundledKey: key, bundledVersion: v });
      }
      // the newest release: GitHub answers /releases/latest with a redirect to /releases/tag/<version>
      const latest = await this.fetchImpl(`${base}/latest`, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
      const version = /\/tag\/([^/?#]+)/.exec(latest.headers.get("location") ?? "")?.[1];
      if (!version || compareYtdlpVersions(version, "2000.01.01") <= 0) throw new Error(`no release version (HTTP ${latest.status})`);
      const have = this.best() === this.state.file ? this.state.version : this.state.bundledVersion;
      if (have && compareYtdlpVersions(version, have) <= 0) {
        this.state.checkedAt = this.now();
        await this.save();
        this.apply();
        return "current";
      }
      const sumsRes = await this.fetchImpl(`${base}/download/${version}/SHA2-256SUMS`, { signal: AbortSignal.timeout(60_000) });
      if (!sumsRes.ok) throw new Error(`SHA2-256SUMS: HTTP ${sumsRes.status}`);
      const sums = new Uint8Array(await sumsRes.arrayBuffer());
      // the list must be signed by yt-dlp's own key (pinned in ytdlp-signature.ts): a checksum next to the file proves nothing
      // about who put both there. Missing or wrong signature: no update, the copy in use stays, never an unsigned fallback.
      const sigRes = await this.fetchImpl(`${base}/download/${version}/SHA2-256SUMS.sig`, { signal: AbortSignal.timeout(60_000) });
      const sig = sigRes.ok ? new Uint8Array(await sigRes.arrayBuffer()) : undefined;
      if (!sig || sig.length === 0 || !(await this.verifySums(sums, sig))) {
        this.state.checkedAt = this.now();
        await this.save().catch(() => undefined);
        log(`yt-dlp: ${version} refused, its SHA2-256SUMS ${sig ? "signature is not yt-dlp's" : "has no signature"}; keeping the copy in use`);
        return "unsigned";
      }
      const expected = parseYtdlpSums(Buffer.from(sums).toString("utf8")).get(asset);
      if (!expected) throw new Error(`SHA2-256SUMS has no ${asset}`);
      const folder = join(this.o.dir, version.replace(/[^\w.-]/g, "_"));
      const file = join(folder, this.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
      await mkdir(folder, { recursive: true });
      if (!existsSync(file) || (await sha256Of(file)) !== expected) {
        const res = await this.fetchImpl(`${base}/download/${version}/${asset}`, { signal: AbortSignal.timeout(10 * 60_000) });
        if (!res.ok) throw new Error(`${asset}: HTTP ${res.status}`);
        const tmp = `${file}.download`;
        await writeFile(tmp, Buffer.from(await res.arrayBuffer()));
        const got = await sha256Of(tmp);
        if (got !== expected) {
          await rm(tmp, { force: true });
          throw new Error(`${asset}: checksum mismatch (release ${expected.slice(0, 12)}, download ${got.slice(0, 12)})`);
        }
        if (this.platform !== "win32") await chmod(tmp, 0o755);
        await rename(tmp, file);
      }
      const ran = await this.versionOf(file);
      if (!ran) throw new Error(`${asset} ${version} does not run`);
      Object.assign(this.state, { file, version: ran, sha256: expected, checkedAt: this.now() });
      await this.save();
      this.apply();
      log(`yt-dlp: now using ${ran} (checked against the release's SHA2-256SUMS)`);
      // older fetched copies go (Windows keeps one that a job still runs: it goes next time)
      for (const name of await readdir(this.o.dir).catch(() => [] as string[])) {
        const p = join(this.o.dir, name);
        if (p !== folder && /^\d{4}\./.test(name)) await rm(p, { recursive: true, force: true }).catch(() => undefined);
      }
      return "updated";
    } catch (e) {
      // offline, GitHub busy, a bad download: keep what works, say nothing; the next try is a day later
      this.state.checkedAt = this.now();
      await this.save().catch(() => undefined);
      const msg = `${(e as Error)?.message ?? e} ${String((e as { cause?: unknown })?.cause ?? "")}`;
      log(`yt-dlp: update check skipped (${msg.trim().slice(0, 160)})`);
      return OFFLINE.test(msg) ? "offline" : "failed";
    }
  }
}
