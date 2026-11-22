/**
 * Timing found subtitles to the SOUND of a web video (free: no model, no account). The browser extension names the stream
 * the page plays (with the player's headers); a couple of short windows of its audio are decoded with ffmpeg, turned into
 * a speech-activity signal, and the subtitle file is lined up with it (core syncToSpeechWindows). A subtitle file found by
 * title is timed for some release and the stream is another one: on one real stream an episode spoke 3.3 s later than the
 * HDTV subtitles, and the site's own tracks are off by different amounts.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Cue, type StreamSyncResult, type SpeechWindow, syncToSpeechWindows, windowStarts } from "@subtitly/core";
import { dbToActivity, extractFrameLevels } from "@subtitly/core/node";
import { fetchHlsWindow } from "./hls-window.js";
import { resolvePort, resolveWorkDir } from "./paths.js";
import { DIRECT_FORMATS, type NetPolicy, RefusedAddressError, hostOk, mediaPolicy, safeFetch, startRelay } from "./safe-net.js";

/** How long each window listens, seconds. Two of them are about 3 minutes of a 3.5 Mbit/s stream: 80 MB (a slow server gives 0.5 MB/s: 2-3 minutes). */
export const WINDOW_SEC = 100;

export interface StreamSyncDeps {
  /**
   * Decode `durSec` seconds of the stream's audio from `startSec` into a speech-activity signal. `pageUrl` is the top-level
   * page the person is on: only when that page is on their own private server may the stream be on that same host.
   */
  window(url: string, headers: string | undefined, startSec: number, durSec: number, signal: AbortSignal, pageUrl?: string): Promise<SpeechWindow>;
}

/**
 * Remember what was heard for a quarter of an hour: "Try the next one" lines another subtitle file up with the same stream, and
 * the windows (about 100 MB of audio to download) are the same ones. The key is the address and the start, never the headers.
 */
export function cachedStreamSync(inner: StreamSyncDeps, o: { now?: () => number; ttlMs?: number; max?: number } = {}): StreamSyncDeps {
  const now = o.now ?? Date.now;
  const ttl = o.ttlMs ?? 15 * 60_000;
  const max = o.max ?? 8;
  const seen = new Map<string, { at: number; window: Promise<SpeechWindow> }>();
  return {
    window(url, headers, startSec, durSec, signal, pageUrl) {
      const key = `${url}|${startSec}|${durSec}|${pageUrl ?? ""}`;
      for (const [k, v] of seen) if (now() - v.at > ttl) seen.delete(k);
      const hit = seen.get(key);
      if (hit) return hit.window;
      const window = inner.window(url, headers, startSec, durSec, signal, pageUrl);
      seen.set(key, { at: now(), window });
      // a failure or a cancelled request is not remembered
      window.catch(() => seen.delete(key));
      while (seen.size > max) seen.delete(seen.keys().next().value as string);
      return window;
    },
  };
}

/** `net` replaces the resolver and the blocked-address rule (tests: a local server that stands for a public one). */
export function realStreamSyncDeps(env: NodeJS.ProcessEnv = process.env, workDir: () => string = () => resolveWorkDir(undefined, env), net: Omit<NetPolicy, "allowOrigin"> = {}): StreamSyncDeps {
  return cachedStreamSync(rawStreamSyncDeps(env, workDir, net));
}

/** "Name: value" lines to a header object: only the headers a player sends (the same list ffmpeg gets). */
export function headerObject(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const m = /^(Referer|Origin|User-Agent|Cookie|Accept-Language):\s*([^\r\n]{1,2000})$/i.exec(line.trim());
    if (m) out[m[1] as string] = m[2] as string;
  }
  return out;
}

function rawStreamSyncDeps(env: NodeJS.ProcessEnv, workDir: () => string, net: Omit<NetPolicy, "allowOrigin">): StreamSyncDeps {
  return {
    async window(url, headers, startSec, durSec, signal, pageUrl) {
      // The address came from a web page: never this PC or the LAN (unless the page itself is on that same private origin),
      // never this app's own port, checked once here and again at every connection, redirect, playlist, key and piece
      // (safe-net.ts). ffmpeg itself opens no network address but our local relay.
      const policy = mediaPolicy(pageUrl, { ...net, selfPorts: [...(net.selfPorts ?? []), resolvePort(env)] });
      if (!(await hostOk(url, policy))) throw new RefusedAddressError(new URL(url).hostname);
      // the page's Cookie / Authorization go only to the stream's own host and hosts of its site (safe-net.ts sameSite)
      const credentialHost = new URL(url).hostname;
      const fetchImpl = (u: string, init: { headers: Record<string, string>; signal: AbortSignal }) => safeFetch(u, { ...init, credentialHost }, policy);
      // An HLS stream: the pieces that cover the window are fetched here (decrypted here when the playlist says AES-128) and
      // decoded from the start of the joined LOCAL file, ffmpeg allowed the file protocol and the one container only. ffmpeg
      // never reads a playlist itself: a playlist can name any address (httpproxy://, tcp://, file://...). One this code cannot
      // read (a live one, another kind of encryption) is "unchecked", never handed to ffmpeg.
      const w = await fetchHlsWindow(url, startSec, durSec, { headers: headerObject(headers), signal, fetchImpl });
      if (w) {
        const dir = join(workDir(), `sync-${randomUUID().slice(0, 8)}`);
        await mkdir(dir, { recursive: true });
        const file = join(dir, `window.${w.ext}`);
        try {
          await writeFile(file, w.bytes);
          const lv = await extractFrameLevels(file, { signal, env, inputArgs: ["-protocol_whitelist", "file", "-format_whitelist", w.ext === "mp4" ? "mov,mp4,m4a,3gp,3g2,mj2" : "mpegts"] });
          return { startSec: w.startSec, frameMs: lv.frameMs, values: dbToActivity(lv.db) };
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      // A direct media file (not a playlist): ffmpeg reads it from a local relay that fetches exactly this checked address
      // (redirects followed by the relay, each hop checked; Range passed on). ffmpeg: the http and tcp protocols only (to the
      // relay on 127.0.0.1) and plain containers that open no nested address (no hls, dash, concat, image2...; mov's
      // external data references stay off, their default).
      const relay = await startRelay(url, headerObject(headers), policy);
      try {
        const lv = await extractFrameLevels(relay.url, { startSec, durationSec: durSec, signal, env, inputArgs: ["-protocol_whitelist", "http,tcp", "-format_whitelist", DIRECT_FORMATS, "-rw_timeout", env.SUBTITLY_STREAM_RW_TIMEOUT_US || "30000000"] });
        return { startSec, frameMs: lv.frameMs, values: dbToActivity(lv.db) };
      } finally {
        await relay.close();
      }
    },
  };
}

export interface StreamSyncRequest {
  url: string;
  headers?: string;
  /** The top-level page the person is on (only its own private host may serve the stream; see safe-net.ts). */
  pageUrl?: string;
  durationSec?: number;
  cues: Cue[];
}

export interface StreamSyncResponse {
  /** "sound": lined up with the stream's own audio. "unchecked": the sound could not be used (the cues are returned as they came). */
  basis: "sound" | "unchecked";
  applied: boolean;
  alreadyInSync: boolean;
  offsetMs: number;
  ratio: number;
  confidence: number;
  level: "high" | "medium" | "low";
  /** What happened to each window, for the diagnostics (no addresses, no text). */
  windows: Array<{ startSec: number; cues: number; offsetMs: number; confidence: number; trusted: boolean }>;
  /** Why the sound could not be used, in a word (the stream could not be read, nothing matched). */
  reason?: "stream" | "no-match";
  cues: Array<{ start: number; end: number; text: string }>;
}

const plain = (cues: readonly Cue[]): StreamSyncResponse["cues"] => cues.map((c) => ({ start: c.start, end: c.end, text: c.text }));

/** Never throws for a stream that cannot be read: the answer is "unchecked" and the caller keeps what it had. */
export async function syncCuesToStream(req: StreamSyncRequest, deps: StreamSyncDeps, signal: AbortSignal): Promise<StreamSyncResponse> {
  const starts = windowStarts(req.durationSec ?? 0, WINDOW_SEC, req.cues);
  const windows: SpeechWindow[] = [];
  let lastError: unknown;
  // both windows at once: the time is the download, and a server that throttles each connection gives each its share
  const got = await Promise.all(
    starts.map((s) =>
      deps.window(req.url, req.headers, s, WINDOW_SEC, signal, req.pageUrl).then(
        (w) => w,
        (e: unknown) => {
          if (signal.aborted) throw e;
          lastError = e;
          return undefined;
        },
      ),
    ),
  );
  for (const w of got) if (w) windows.push(w);
  if (windows.length === 0) {
    return { basis: "unchecked", applied: false, alreadyInSync: false, offsetMs: 0, ratio: 1, confidence: 0, level: "low", windows: [], reason: "stream", cues: plain(req.cues) };
  }
  void lastError;
  const r: StreamSyncResult = syncToSpeechWindows(req.cues, windows);
  const trusted = r.windows.some((w) => w.trusted);
  return {
    basis: trusted ? "sound" : "unchecked",
    applied: r.applied,
    alreadyInSync: r.alreadyInSync,
    offsetMs: r.offsetMs,
    ratio: r.ratio,
    confidence: r.confidence,
    level: r.level,
    windows: r.windows.map((w) => ({ startSec: w.startSec, cues: w.cues, offsetMs: w.offsetMs, confidence: w.confidence, trusted: w.trusted })),
    ...(trusted ? {} : { reason: "no-match" as const }),
    cues: plain(r.cues),
  };
}

/** The stream address and headers as the extension sends them: http(s) only, the headers a player sends. */
export function parseStreamSyncRequest(body: Record<string, unknown>): StreamSyncRequest | undefined {
  const stream = body.stream && typeof body.stream === "object" ? (body.stream as Record<string, unknown>) : undefined;
  const url = typeof stream?.url === "string" ? stream.url.trim().slice(0, 8192) : "";
  if (!/^https?:\/\//i.test(url)) return undefined;
  const cues: Cue[] = [];
  if (Array.isArray(body.cues)) {
    for (const row of body.cues.slice(0, 20_000)) {
      if (!row || typeof row !== "object") continue;
      const c = row as Record<string, unknown>;
      if (typeof c.start !== "number" || typeof c.end !== "number" || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.start < 0 || c.end <= c.start || c.end > 8 * 3600_000) continue;
      cues.push({ id: cues.length + 1, start: Math.round(c.start), end: Math.round(c.end), text: typeof c.text === "string" ? c.text.slice(0, 600) : "" });
    }
  }
  if (cues.length < 15) return undefined;
  const dur = typeof body.durationSec === "number" && Number.isFinite(body.durationSec) && body.durationSec > 30 && body.durationSec < 8 * 3600 ? Math.round(body.durationSec) : undefined;
  const pageUrl = typeof body.pageUrl === "string" && /^https?:\/\//i.test(body.pageUrl) ? body.pageUrl.slice(0, 4000) : undefined;
  return { url, ...(typeof stream?.headers === "string" ? { headers: stream.headers.slice(0, 4000) } : {}), ...(pageUrl ? { pageUrl } : {}), ...(dur ? { durationSec: dur } : {}), cues };
}
