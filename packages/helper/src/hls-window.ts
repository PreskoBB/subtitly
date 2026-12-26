/**
 * The audio of a window of an HLS stream, read by this code and never by ffmpeg. ffmpeg 6.1.1 (the one that ships) cannot
 * seek in the HLS of some servers (fragmented MP4 pieces named like pictures): `-ss` gives no audio after a minute of
 * "Invalid NAL unit size". And a playlist can name any address at all (httpproxy://, tcp://, file://, the LAN): if ffmpeg
 * read it, the playlist would choose where this PC connects. So the playlists, the AES-128 keys and the pieces that cover
 * the window are fetched here, through the caller's checked fetch (helper/src/safe-net.ts: every address, redirect and
 * connection), decrypted here, joined (init + pieces: a valid fragmented MP4 or MPEG-TS that starts where the window
 * starts) and handed to ffmpeg as one local file; the time of the first piece comes from the playlist's own durations.
 *
 * Handles VOD playlists (#EXT-X-ENDLIST) with fragmented-MP4 or MPEG-TS pieces, whole files or byte ranges, plain or
 * AES-128. Anything else (a live playlist, SAMPLE-AES, no pieces) throws UnsupportedHlsError: the caller then has no sound
 * to time with ("unchecked"), and nothing else reads it.
 */
import { createDecipheriv } from "node:crypto";

export class UnsupportedHlsError extends Error {
  /** live: there is no end to listen to; protected: encrypted so that nobody may read it (DRM); other: a form this does not read. */
  readonly kind: "live" | "protected" | "other";
  constructor(why: string) {
    super(`not a playlist this can read: ${why}`);
    this.name = "UnsupportedHlsError";
    this.kind = /\blive\b/.test(why) ? "live" : /protected|encryption/.test(why) ? "protected" : "other";
  }
}

export interface HlsKey {
  uri: string;
  /** The IV the playlist names; else the piece's media sequence number is the IV. */
  iv?: Buffer;
}

export interface HlsRange {
  offset: number;
  length: number;
}

export interface HlsPiece {
  startSec: number;
  durSec: number;
  url: string;
  seq: number;
  range?: HlsRange;
  key?: HlsKey;
}

export interface HlsMedia {
  map?: { url: string; range?: HlsRange; key?: HlsKey };
  pieces: HlsPiece[];
}

const abs = (base: string, rel: string): string => new URL(rel, base).href;

/** The playlist to read: a master playlist gives its audio-only rendition, else its lowest-bandwidth variant (the pieces are smaller). */
export function pickMediaPlaylist(text: string, base: string): string | undefined {
  const lines = text.split(/\r?\n/);
  if (!lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) return undefined; // it is a media playlist already
  const audio = lines.filter((l) => /^#EXT-X-MEDIA:/.test(l) && /TYPE=AUDIO/.test(l) && /URI="/.test(l));
  const preferred = audio.find((l) => /DEFAULT=YES/.test(l)) ?? audio[0];
  const audioUri = preferred ? /URI="([^"]+)"/.exec(preferred)?.[1] : undefined;
  if (audioUri) return abs(base, audioUri);
  const variants: Array<{ bw: number; uri: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith("#EXT-X-STREAM-INF")) continue;
    const uri = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"));
    if (uri) variants.push({ bw: Number(/BANDWIDTH=(\d+)/.exec(lines[i]!)?.[1] ?? Number.MAX_SAFE_INTEGER), uri: uri.trim() });
  }
  variants.sort((a, b) => a.bw - b.bw);
  return variants[0] ? abs(base, variants[0].uri) : undefined;
}

const attr = (line: string, name: string): string | undefined => new RegExp(`(?:^|[,:])${name}=("([^"]*)"|[^,]*)`).exec(line)?.[2] ?? new RegExp(`(?:^|[,:])${name}=([^,"]*)`).exec(line)?.[1];

/** "n@o" (or "n", which continues where the previous range of the same address ended). */
function parseRange(spec: string, last: Map<string, number>, url: string): HlsRange {
  const m = /^(\d+)(?:@(\d+))?$/.exec(spec.trim());
  if (!m) throw new UnsupportedHlsError("a byte range it cannot read");
  const length = Number(m[1]);
  const offset = m[2] !== undefined ? Number(m[2]) : (last.get(url) ?? 0);
  last.set(url, offset + length);
  return { offset, length };
}

export function parseMediaPlaylist(text: string, base: string): HlsMedia {
  if (!text.trimStart().startsWith("#EXTM3U")) throw new UnsupportedHlsError("no #EXTM3U");
  if (!/#EXT-X-ENDLIST/.test(text)) throw new UnsupportedHlsError("a live playlist");
  const lines = text.split(/\r?\n/);
  let seq = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0);
  let key: HlsKey | undefined;
  let pendingRange: string | undefined;
  let map: HlsMedia["map"];
  const lastEnd = new Map<string, number>();
  const pieces: HlsPiece[] = [];
  let t = 0;
  let dur: number | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-KEY:")) {
      const method = attr(line, "METHOD") ?? "";
      if (method === "NONE") key = undefined;
      else if (method === "AES-128") {
        const uri = attr(line, "URI");
        if (!uri) throw new UnsupportedHlsError("a key without an address");
        const ivHex = attr(line, "IV");
        key = { uri: abs(base, uri), ...(ivHex && /^0x[0-9a-f]{32}$/i.test(ivHex) ? { iv: Buffer.from(ivHex.slice(2), "hex") } : {}) };
      } else throw new UnsupportedHlsError(`encryption ${method || "unknown"}`);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const uri = attr(line, "URI");
      if (!uri) continue;
      const url = abs(base, uri);
      const br = attr(line, "BYTERANGE");
      map = { url, ...(br ? { range: parseRange(br, lastEnd, url) } : {}), ...(key ? { key } : {}) };
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (line.startsWith("#EXTINF:")) {
      dur = Number(/^#EXTINF:([\d.]+)/.exec(line)?.[1] ?? NaN);
    } else if (!line.startsWith("#") && dur !== undefined && Number.isFinite(dur)) {
      const url = abs(base, line);
      pieces.push({ startSec: t, durSec: dur, url, seq, ...(pendingRange ? { range: parseRange(pendingRange, lastEnd, url) } : {}), ...(key ? { key } : {}) });
      t += dur;
      seq += 1;
      dur = undefined;
      pendingRange = undefined;
    }
  }
  if (pieces.length === 0) throw new UnsupportedHlsError("no pieces");
  return { ...(map ? { map } : {}), pieces };
}

/** The pieces that cover [startSec, startSec + durSec). */
export function piecesFor(media: HlsMedia, startSec: number, durSec: number): HlsPiece[] {
  return media.pieces.filter((p) => p.startSec + p.durSec > startSec && p.startSec < startSec + durSec);
}

export interface FetchLike {
  (url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }>;
}

export interface HlsWindowOptions {
  headers?: Record<string, string>;
  signal: AbortSignal;
  /** The caller's fetch. For an address that came from a web page this must be the checked one (safe-net.ts safeFetch). */
  fetchImpl?: FetchLike;
  /** Pieces fetched at once (the server throttles one connection: eight give about twice the speed). */
  concurrency?: number;
  /** Tries per request; 5xx and network errors are retried (the real server answers 502 for a piece now and then). */
  tries?: number;
  retryDelayMs?: number;
}

async function getBytes(url: string, o: HlsWindowOptions, asText: true, range?: HlsRange): Promise<string>;
async function getBytes(url: string, o: HlsWindowOptions, asText: false, range?: HlsRange): Promise<Uint8Array>;
async function getBytes(url: string, o: HlsWindowOptions, asText: boolean, range?: HlsRange): Promise<string | Uint8Array> {
  const f: FetchLike = o.fetchImpl ?? ((u, init) => fetch(u, init));
  const tries = o.tries ?? 4;
  const headers = { ...(o.headers ?? {}), ...(range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}) };
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    o.signal.throwIfAborted();
    try {
      const res = await f(url, { headers, signal: AbortSignal.any([o.signal, AbortSignal.timeout(30_000)]) });
      if (res.ok) {
        if (asText) return await res.text();
        const bytes = new Uint8Array(await res.arrayBuffer());
        // a server that ignores Range sends the whole file (200): the range is cut out here
        if (range && res.status === 200 && bytes.length > range.length) return bytes.slice(range.offset, range.offset + range.length);
        return bytes;
      }
      // a 4xx will not get better (the Referer is wrong, the address expired); a 5xx is the server having a moment
      if (res.status < 500) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true });
      last = new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (o.signal.aborted || (e as { final?: boolean }).final || (e as Error).name === "RefusedAddressError") throw e;
      last = e;
    }
    await new Promise((r) => setTimeout(r, (o.retryDelayMs ?? 400) * (i + 1)));
  }
  throw last instanceof Error ? last : new Error("could not be fetched");
}

/** AES-128-CBC with PKCS#7 padding, the IV named by the playlist or the media sequence number (RFC 8216 5.2). */
function decrypt(bytes: Uint8Array, key: Uint8Array, iv: Buffer | undefined, seq: number): Uint8Array {
  const ivBuf = iv ?? Buffer.alloc(16);
  if (!iv) ivBuf.writeBigUInt64BE(BigInt(seq), 8);
  const d = createDecipheriv("aes-128-cbc", key, ivBuf);
  return new Uint8Array(Buffer.concat([d.update(bytes), d.final()]));
}

export interface HlsWindowBytes {
  /** An fMP4 / TS file holding the pieces; decode it from its start. */
  bytes: Uint8Array;
  /** Where in the video its first piece starts, seconds. */
  startSec: number;
  durationSec: number;
  ext: "mp4" | "ts";
}

/** An HLS stream read piece by piece through the caller's fetch: the init (fMP4) and every piece, decrypted. */
export interface HlsReader {
  media: HlsMedia;
  /** fMP4 pieces (there is an init) or MPEG-TS / packed audio. */
  ext: "mp4" | "ts";
  durationSec: number;
  init(): Promise<Uint8Array | undefined>;
  piece(i: number): Promise<Uint8Array>;
}

/** undefined when `url` is not an HLS playlist at all. The playlists are read now; the pieces when asked for. */
export async function openHls(url: string, o: HlsWindowOptions): Promise<HlsReader | undefined> {
  const first = (await getBytes(url, o, true)).replace(/^﻿/, "");
  if (!first.trimStart().startsWith("#EXTM3U")) return undefined;
  const mediaUrl = pickMediaPlaylist(first, url);
  const media = parseMediaPlaylist(mediaUrl ? (await getBytes(mediaUrl, o, true)).replace(/^﻿/, "") : first, mediaUrl ?? url);
  const keys = new Map<string, Promise<Uint8Array>>();
  const keyOf = (k: HlsKey): Promise<Uint8Array> => {
    if (!keys.has(k.uri)) {
      keys.set(
        k.uri,
        getBytes(k.uri, o, false).then((b) => {
          if (b.length !== 16) throw new UnsupportedHlsError("a key that is not 16 bytes");
          return b;
        }),
      );
    }
    return keys.get(k.uri)!;
  };
  const read = async (u: string, range: HlsRange | undefined, key: HlsKey | undefined, seq: number): Promise<Uint8Array> => {
    const bytes = await getBytes(u, o, false, range);
    return key ? decrypt(bytes, await keyOf(key), key.iv, seq) : bytes;
  };
  const last = media.pieces[media.pieces.length - 1]!;
  return {
    media,
    ext: media.map ? "mp4" : "ts",
    durationSec: last.startSec + last.durSec,
    init: async () => (media.map ? read(media.map.url, media.map.range, media.map.key, media.pieces[0]!.seq) : undefined),
    piece: (i) => {
      const p = media.pieces[i];
      if (!p) return Promise.reject(new Error(`no piece ${i}`));
      return read(p.url, p.range, p.key, p.seq);
    },
  };
}

/** undefined when `url` is not an HLS playlist at all (a direct file: the caller reads it another way). */
export async function fetchHlsWindow(url: string, startSec: number, durSec: number, o: HlsWindowOptions): Promise<HlsWindowBytes | undefined> {
  const first = await getBytes(url, o, true);
  if (!first.replace(/^﻿/, "").trimStart().startsWith("#EXTM3U")) return undefined;
  const mediaUrl = pickMediaPlaylist(first, url);
  const media = parseMediaPlaylist(mediaUrl ? await getBytes(mediaUrl, o, true) : first.replace(/^﻿/, ""), mediaUrl ?? url);
  const want = piecesFor(media, startSec, durSec);
  if (want.length === 0) throw new UnsupportedHlsError("the window is outside the playlist");
  const keys = new Map<string, Promise<Uint8Array>>();
  const keyOf = (k: HlsKey): Promise<Uint8Array> => {
    if (!keys.has(k.uri)) {
      keys.set(
        k.uri,
        getBytes(k.uri, o, false).then((b) => {
          if (b.length !== 16) throw new UnsupportedHlsError("a key that is not 16 bytes");
          return b;
        }),
      );
    }
    return keys.get(k.uri)!;
  };
  const read = async (u: string, range: HlsRange | undefined, key: HlsKey | undefined, seq: number): Promise<Uint8Array> => {
    const bytes = await getBytes(u, o, false, range);
    return key ? decrypt(bytes, await keyOf(key), key.iv, seq) : bytes;
  };
  const init = media.map ? await read(media.map.url, media.map.range, media.map.key, want[0]!.seq) : undefined;
  // fetch the pieces a few at a time, keep their order
  const chunks: Array<Uint8Array | undefined> = new Array(want.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(o.concurrency ?? 8, want.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= want.length) return;
      const p = want[i]!;
      chunks[i] = await read(p.url, p.range, p.key, p.seq);
    }
  });
  await Promise.all(workers);
  const parts = [...(init ? [init] : []), ...(chunks as Uint8Array[])];
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  const last = want[want.length - 1]!;
  return { bytes, startSec: want[0]!.startSec, durationSec: last.startSec + last.durSec - want[0]!.startSec, ext: init ? "mp4" : "ts" };
}

/** One address through the caller's fetch with the same retries and Range handling as the pieces (DASH reuses it). */
export const fetchRemoteBytes = (url: string, o: HlsWindowOptions, range?: HlsRange): Promise<Uint8Array> => getBytes(url, o, false, range);
export const fetchRemoteText = (url: string, o: HlsWindowOptions): Promise<string> => getBytes(url, o, true);
