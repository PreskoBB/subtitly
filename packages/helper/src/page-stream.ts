/**
 * The sound of a stream a WEB PAGE handed over (the browser extension's "listen to this video"), fetched through the same
 * layers as the stream timing (safe-net.ts): the address is checked (scheme, IP literals, local names, the app's own port),
 * its name must resolve to public addresses only, and every connection, redirect, playlist, key and piece is checked again
 * when its socket opens. The one exception is the person's own media server: media from the very origin (scheme, host,
 * port) of the private page they are on.
 *
 * ffmpeg itself never opens an address the page chose:
 *   - an HLS playlist is read here (hls-window.ts: master, media playlist, AES-128 keys, byte ranges, pieces) and its pieces
 *     are handed to ffmpeg as ONE plain stream from a local relay (init + pieces, in order, decrypted);
 *   - a DASH manifest the same way (its audio: one file, or an init and numbered / timed pieces);
 *   - a direct file through the one-target relay (startRelay: redirects followed and checked by the relay).
 * ffmpeg is allowed the http and tcp protocols only (to 127.0.0.1) and plain containers that open no nested address.
 *
 * Links a person typed or pasted, and files on this PC, never come here (deps.ts streamAudio's old path, jobs.ts runUrl).
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { ffmpegPath, runChecked } from "@subtitly/core/node";
import { StreamFetchError } from "./errors.js";
import { type HlsWindowOptions, UnsupportedHlsError, fetchRemoteBytes, fetchRemoteText, openHls } from "./hls-window.js";
import { resolvePort } from "./paths.js";
import { DIRECT_FORMATS, type NetPolicy, RefusedAddressError, hostOk, mediaPolicy, openChecked, safeFetch, startRelay } from "./safe-net.js";
import { headerObject } from "./stream-sync.js";

/** Containers of joined pieces ffmpeg may read from the relay (fMP4, MPEG-TS, packed audio, WebM): no nested addresses. */
const JOINED_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,mpegts,aac,mp3,matroska,webm";

export interface PageStreamOptions {
  env: NodeJS.ProcessEnv;
  /** Tests: the name lookup and what counts as private. */
  net?: Omit<NetPolicy, "allowOrigin">;
  signal: AbortSignal;
}

/** A stream read as pieces: the init (if any) and then every piece, in order. */
interface Pieces {
  count: number;
  contentType: string;
  init(): Promise<Uint8Array | undefined>;
  piece(i: number): Promise<Uint8Array>;
}

/**
 * The audio of a page's stream as a 16 kHz mono Opus file in `workDir` (the caller deletes it with cleanup()).
 * Throws RefusedAddressError for an address on this PC or the local network (before any connection to it), and
 * StreamFetchError when the stream cannot be read.
 */
export async function pageStreamAudio(url: string, headers: string | undefined, pageUrl: string | undefined, workDir: string, o: PageStreamOptions): Promise<{ file: string; cleanup(): Promise<void> }> {
  const policy = mediaPolicy(pageUrl, { ...(o.net ?? {}), selfPorts: [...(o.net?.selfPorts ?? []), resolvePort(o.env)] });
  if (!(await hostOk(url, policy))) throw new RefusedAddressError(safeHost(url));
  const h = headerObject(headers);
  // the page's Cookie / Authorization go only to the stream's own host and hosts of its site (safe-net.ts sameSite)
  const credentialHost = new URL(url).hostname;
  const fetchOpts: HlsWindowOptions = { headers: h, signal: o.signal, fetchImpl: (u, init) => safeFetch(u, { ...init, credentialHost }, policy) };

  const dir = join(workDir, `stream-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "audio.ogg");
  const cleanup = (): Promise<void> => rm(dir, { recursive: true, force: true });
  let relay: { url: string; close(): Promise<void> } | undefined;
  try {
    const kind = await sniff(url, h, policy, o.signal);
    let formats = DIRECT_FORMATS;
    const joined = kind === "hls" ? await hlsPieces(url, fetchOpts) : kind === "dash" ? await dashPieces(url, fetchOpts) : { file: url };
    if ("file" in joined) {
      // a plain file (or a DASH manifest whose audio is one file): the one-target relay, Range passed on
      if (joined.file !== url && !(await hostOk(joined.file, policy))) throw new RefusedAddressError(safeHost(joined.file));
      relay = await startRelay(joined.file, h, policy, credentialHost);
    } else {
      relay = await startJoinRelay(joined);
      formats = JOINED_FORMATS;
    }
    await runChecked(
      ffmpegPath(o.env),
      [
        "-hide_banner", "-nostdin", "-v", "error",
        "-protocol_whitelist", "http,tcp", "-format_whitelist", formats,
        "-rw_timeout", o.env.SUBTITLY_STREAM_RW_TIMEOUT_US || "30000000",
        "-i", relay.url,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "32k", "-y", file,
      ],
      { signal: o.signal },
    );
    return { file, cleanup };
  } catch (e) {
    await cleanup().catch(() => undefined);
    if (e instanceof RefusedAddressError || o.signal.aborted) throw e;
    // the site refusing, the connection breaking, a playlist this cannot read: the stream could not be read
    throw e instanceof StreamFetchError ? e : new StreamFetchError((e as Error).message, { cause: e });
  } finally {
    await relay?.close().catch(() => undefined);
  }
}

const safeHost = (u: string): string => {
  try {
    return new URL(u).hostname || u;
  } catch {
    return u;
  }
};

/** HLS, DASH or a plain file? The address's name says it; else the first bytes do (a ranged request, so no film is fetched). */
async function sniff(url: string, headers: Record<string, string>, policy: NetPolicy, signal: AbortSignal): Promise<"hls" | "dash" | "file"> {
  const path = new URL(url).pathname.toLowerCase();
  if (path.endsWith(".m3u8")) return "hls";
  if (path.endsWith(".mpd")) return "dash";
  const ac = new AbortController();
  const { res } = await openChecked(url, { headers: { ...headers, Range: "bytes=0-2047" }, signal: AbortSignal.any([signal, ac.signal, AbortSignal.timeout(30_000)]) }, policy);
  try {
    if ((res.statusCode ?? 0) >= 400) throw new StreamFetchError(`the stream answered HTTP ${res.statusCode}`);
    const type = String(res.headers["content-type"] ?? "").toLowerCase();
    if (/mpegurl/.test(type)) return "hls";
    if (/dash\+xml/.test(type)) return "dash";
    const head = (await firstBytes(res, 64)).toString("utf8").replace(/^﻿/, "").trimStart();
    if (head.startsWith("#EXTM3U")) return "hls";
    if (/^<\?xml[\s\S]*<MPD\b|^<MPD\b/.test(head)) return "dash";
    return "file";
  } finally {
    res.destroy();
    ac.abort();
  }
}

function firstBytes(res: IncomingMessage, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    res.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= n) resolve(buf);
    });
    res.on("end", () => resolve(buf));
    res.on("error", reject);
  });
}

async function hlsPieces(url: string, o: HlsWindowOptions): Promise<Pieces> {
  const r = await openHls(url, o);
  if (!r) throw new UnsupportedHlsError("no #EXTM3U");
  return { count: r.media.pieces.length, contentType: r.ext === "mp4" ? "video/mp4" : "video/mp2t", init: () => r.init(), piece: (i) => r.piece(i) };
}

// ------------------------------------------------------------------------------------------------------------- DASH

const attrsOf = (tag: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:]+)="([^"]*)"/g)) out[m[1] as string] = (m[2] as string).replace(/&amp;/g, "&");
  return out;
};
const isoSec = (d: string | undefined): number => {
  const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(d ?? "");
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
};
const firstTag = (xml: string, name: string): string | undefined => new RegExp(`<${name}\\b[^>]*>`).exec(xml)?.[0];
const baseOf = (xml: string): string | undefined => /<BaseURL[^>]*>([^<]+)<\/BaseURL>/.exec(xml)?.[1]?.trim();

/** The audio of a DASH manifest (VOD): its lowest-bandwidth audio representation, as one file or an init and pieces. */
export function planDash(mpd: string, url: string): { file?: string; init?: string; pieces: string[]; contentType: string } {
  if (!/<MPD\b/.test(mpd)) throw new UnsupportedHlsError("no <MPD>");
  if (/<MPD\b[^>]*type="dynamic"/.test(mpd)) throw new UnsupportedHlsError("a live manifest");
  if (/<ContentProtection\b/.test(mpd)) throw new UnsupportedHlsError("a protected (DRM) manifest");
  const total = isoSec(attrsOf(firstTag(mpd, "MPD") ?? "").mediaPresentationDuration);
  const root = new URL(baseOf(mpd.replace(/<Period\b[\s\S]*$/, "")) ?? "", url).href;
  const period = /<Period\b[\s\S]*?<\/Period>/.exec(mpd)?.[0] ?? mpd;
  const periodBase = new URL(baseOf(period.replace(/<AdaptationSet\b[\s\S]*$/, "")) ?? "", root).href;
  type Choice = { set: string; rep: string; bw: number };
  const choices: Choice[] = [];
  for (const set of period.match(/<AdaptationSet\b[\s\S]*?<\/AdaptationSet>/g) ?? []) {
    const a = attrsOf(set.slice(0, set.indexOf(">") + 1));
    const audio = a.contentType === "audio" || /^audio\//.test(a.mimeType ?? "") || /<Representation\b[^>]*mimeType="audio\//.test(set);
    if (!audio) continue;
    for (const rep of set.match(/<Representation\b[\s\S]*?(?:<\/Representation>|\/>)/g) ?? []) choices.push({ set, rep, bw: Number(attrsOf(rep.slice(0, rep.indexOf(">") + 1)).bandwidth ?? Number.MAX_SAFE_INTEGER) });
  }
  if (choices.length === 0) throw new UnsupportedHlsError("no audio in the manifest");
  const { set, rep } = choices.sort((x, y) => x.bw - y.bw)[0]!;
  const r = attrsOf(rep.slice(0, rep.indexOf(">") + 1));
  const a = attrsOf(set.slice(0, set.indexOf(">") + 1));
  const setBase = new URL(baseOf(set.replace(/<Representation\b[\s\S]*$/, "")) ?? "", periodBase).href;
  const repBase = new URL(baseOf(rep) ?? "", setBase).href;
  const contentType = r.mimeType ?? a.mimeType ?? "audio/mp4";
  const tplTag = firstTag(rep, "SegmentTemplate") ?? firstTag(set, "SegmentTemplate");
  if (!tplTag) {
    if (/<SegmentList\b/.test(rep + set)) throw new UnsupportedHlsError("a segment list");
    return { file: repBase, pieces: [], contentType }; // one file (SegmentBase or a bare BaseURL)
  }
  const t = attrsOf(tplTag);
  const fill = (s: string, vars: { Number?: number; Time?: number }): string =>
    s
      .replace(/\$RepresentationID\$/g, r.id ?? "")
      .replace(/\$Bandwidth\$/g, r.bandwidth ?? "")
      .replace(/\$(Number|Time)(?:%0(\d+)d)?\$/g, (_m, k: "Number" | "Time", w?: string) => String(vars[k] ?? "").padStart(Number(w ?? 0), "0"))
      .replace(/\$\$/g, "$");
  const timescale = Number(t.timescale ?? 1);
  const start = Number(t.startNumber ?? 1);
  const pieces: string[] = [];
  const timeline = (/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/.exec(rep) ?? /<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/.exec(set))?.[1];
  if (timeline) {
    let time = 0;
    let n = start;
    for (const s of timeline.match(/<S\b[^>]*\/?>/g) ?? []) {
      const sa = attrsOf(s);
      if (sa.t !== undefined) time = Number(sa.t);
      const d = Number(sa.d ?? 0);
      for (let k = 0; k <= Number(sa.r ?? 0) && pieces.length < 20_000; k++) {
        pieces.push(new URL(fill(t.media ?? "", { Number: n, Time: time }), repBase).href);
        time += d;
        n += 1;
      }
    }
  } else {
    const dur = Number(t.duration ?? 0) / timescale;
    if (!t.media || !(dur > 0) || !(total > 0)) throw new UnsupportedHlsError("a template without lengths");
    const n = Math.min(20_000, Math.ceil(total / dur));
    for (let i = 0; i < n; i++) pieces.push(new URL(fill(t.media, { Number: start + i, Time: Math.round(i * dur * timescale) }), repBase).href);
  }
  if (pieces.length === 0) throw new UnsupportedHlsError("no pieces");
  return { ...(t.initialization ? { init: new URL(fill(t.initialization, {}), repBase).href } : {}), pieces, contentType };
}

async function dashPieces(url: string, o: HlsWindowOptions): Promise<Pieces | { file: string }> {
  const plan = planDash(await fetchRemoteText(url, o), url);
  if (plan.file) return { file: plan.file };
  const init = plan.init;
  return { count: plan.pieces.length, contentType: plan.contentType, init: async () => (init ? fetchRemoteBytes(init, o) : undefined), piece: (i) => fetchRemoteBytes(plan.pieces[i]!, o) };
}

// ------------------------------------------------------------------------------------------- the relay of joined pieces

/**
 * ffmpeg reads http://127.0.0.1:<port>/s: the init and then every piece, in order, as one stream (a few pieces fetched
 * ahead; ffmpeg's pace holds the rest back). Nothing else is served.
 */
async function startJoinRelay(p: Pieces): Promise<{ url: string; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    if (req.url !== "/s" || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    void serveJoined(p, res);
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/s`,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

async function serveJoined(p: Pieces, res: ServerResponse): Promise<void> {
  const write = (b: Uint8Array): Promise<boolean> =>
    new Promise((resolve) => {
      if (res.destroyed) return resolve(false);
      if (res.write(b)) return resolve(true);
      const done = (ok: boolean) => () => {
        res.off("drain", onDrain);
        res.off("close", onClose);
        resolve(ok);
      };
      const onDrain = done(true);
      const onClose = done(false);
      res.once("drain", onDrain);
      res.once("close", onClose);
    });
  const ahead = new Map<number, Promise<Uint8Array>>();
  const want = (i: number): void => {
    if (i >= p.count || ahead.has(i)) return;
    const pr = p.piece(i);
    pr.catch(() => undefined); // awaited below in order; a piece fetched ahead and never used must not be an unhandled rejection
    ahead.set(i, pr);
  };
  try {
    const init = await p.init();
    res.writeHead(200, { "Content-Type": p.contentType });
    if (init && !(await write(init))) return;
    for (let i = 0; i < p.count; i++) {
      for (let k = i; k < i + 4; k++) want(k);
      const bytes = await ahead.get(i)!;
      ahead.delete(i);
      if (!(await write(bytes))) return;
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  }
}

