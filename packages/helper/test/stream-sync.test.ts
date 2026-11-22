/**
 * Timing subtitles to the sound of a web video, with the REAL ffmpeg over REAL HTTP (HLS pieces named like pictures,
 * the player's Referer required) and speech-like audio made to line up with a dialogue at a known shift: the shift must
 * be found. Nothing here is a stand-in for the decoding or the network.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cue } from "@subtitly/core";
import { parseStreamSyncRequest, realStreamSyncDeps, syncCuesToStream } from "../src/stream-sync.js";
import { ipBlocked } from "../src/safe-net.js";
import { APP_FFMPEG, APP_FFMPEG_LABEL, FFMPEG_OK } from "./test-ffmpeg.js";
import { needTools } from "./tools.js";

/** The test server is on 127.0.0.1; for the "public CDN" cases a name resolves to it and that one address counts as public. */
const PUBLIC_NET = { lookup: async (h: string) => (h === "cdn.public.example" ? [{ address: "127.0.0.1", family: 4 }] : []), isBlocked: (a: string) => a !== "127.0.0.1" && ipBlocked(a) };

const FFMPEG = APP_FFMPEG;
const REFERER = "https://player.example/watch/9";
const SHIFT_MS = 3300;
const MINUTES = 6;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function dialogue(): Cue[] {
  const r = rng(8);
  const out: Cue[] = [];
  let t = 4000;
  while (t < MINUTES * 60_000 - 8000) {
    const len = 1200 + Math.floor(r() * 3200);
    out.push({ id: out.length + 1, start: t, end: t + len, text: "x".repeat(20 + Math.floor(r() * 30)) });
    t += len + 400 + Math.floor(r() * (r() < 0.2 ? 9000 : 2500));
  }
  return out;
}

/** 8 kHz mono WAV: noise that flickers at a syllable rate where the dialogue is (shifted), a quiet hiss elsewhere. */
function speechWav(cues: readonly Cue[], shiftMs: number): Buffer {
  const rate = 8000;
  const n = MINUTES * 60 * rate;
  const pcm = Buffer.alloc(n * 2);
  const r = rng(99);
  const speaking = new Uint8Array(n);
  for (const c of cues) for (let i = Math.max(0, Math.round(((c.start + shiftMs) / 1000) * rate)); i < Math.min(n, Math.round(((c.end + shiftMs - 150) / 1000) * rate)); i++) speaking[i] = 1;
  for (let i = 0; i < n; i++) {
    const env = speaking[i] ? 0.12 + 0.3 * Math.pow(Math.sin(2 * Math.PI * 4.3 * (i / rate)), 2) : 0.004;
    pcm.writeInt16LE(Math.round((r() * 2 - 1) * env * 32767), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

function run(args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn(FFMPEG, args, { windowsHide: true, stdio: "ignore", ...(cwd ? { cwd } : {}) });
    c.on("error", () => resolve(-1));
    c.on("close", (code) => resolve(code ?? -1));
  });
}

/** Both kinds of piece a real server hands out: fragmented MP4 (init + pieces: a real CDN) and MPEG-TS, dressed as pictures. */
for (const pieces of ["fmp4", "mpegts"] as const) {
  describe.runIf(needTools(`stream-sync (${pieces})`, [[FFMPEG_OK, "ffmpeg"]]))(`the shift between subtitles and a web video's sound is found from two short windows (${pieces} pieces, real ffmpeg, real HTTP, flaky server)`, () => {
    let dir: string;
    let server: Server;
    let base = "";
    let ok = false;
    const cues = dialogue();
    const asked = new Map<string, number>();
    let hits = 0;

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "subtitly-ssync-"));
      const site = join(dir, "site");
      await mkdir(join(site, "720p"), { recursive: true });
      await writeFile(join(dir, "speech.wav"), speechWav(cues, SHIFT_MS));
      await writeFile(join(site, "speech.wav"), speechWav(cues, SHIFT_MS));
      // (ffmpeg writes the init file relative to its working folder, so it runs in the folder of the pieces)
      const seg = pieces === "fmp4" ? ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg_%03d.m4s"] : ["-hls_segment_filename", "seg_%03d.ts"];
      const code = await run(["-hide_banner", "-v", "error", "-i", join(dir, "speech.wav"), "-c:a", "aac", "-b:a", "48k", "-f", "hls", "-hls_time", "6", "-hls_list_size", "0", ...seg, "playlist.m3u8"], join(site, "720p"));
      if (code !== 0) return;
      let playlist = await readFile(join(site, "720p", "playlist.m3u8"), "utf8");
      for (const f of (await readdir(join(site, "720p"))).filter((x) => /^seg_\d+\.(ts|m4s)$/.test(x))) {
        const png = f.replace(/^seg_/, "playlist_").replace(/\.(ts|m4s)$/, ".png");
        await rename(join(site, "720p", f), join(site, "720p", png));
        playlist = playlist.split(f).join(png);
      }
      await writeFile(join(site, "720p", "playlist.jpg"), playlist);
      await writeFile(join(site, "master.m3u8"), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\n720p/playlist.jpg\n');
      server = createServer((req, res) => {
        hits += 1;
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        if (path.startsWith("/720p/") && req.headers.referer !== REFERER) {
          res.writeHead(404).end("no");
          return;
        }
        // the real server answers 502 for a piece now and then: every third piece's first request
        if (/playlist_\d*[0-8]\.png$/.test(path)) {
          const n = (asked.get(path) ?? 0) + 1;
          asked.set(path, n);
          if (n === 1) {
            res.writeHead(502).end("bad gateway");
            return;
          }
        }
        readFile(join(site, path)).then(
          (body) => res.writeHead(200, { "content-type": path.endsWith(".png") ? "image/png" : "image/jpeg", "content-length": body.length }).end(body),
          () => res.writeHead(404).end("missing"),
        );
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      ok = true;
    }, 120_000);

    afterAll(async () => {
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    });

    for (const [label, bin] of [[APP_FFMPEG_LABEL, FFMPEG], ["ffmpeg on PATH", "ffmpeg"]] as const) {
      it(`${label}: finds the 3.3 s the stream speaks later than the subtitles, with the player's headers (pieces fetched here, retried on a 502), and moves the cues by that much`, async () => {
        expect(ok, "the test stream was made").toBe(true);
        const deps = realStreamSyncDeps({ ...process.env, FFMPEG_PATH: bin }, () => join(dir, "work"));
        // the person's own media server: the page they are on is on the same private host (the one exception, safe-net.ts)
        const r = await syncCuesToStream({ url: `${base}/master.m3u8`, pageUrl: `${base}/watch`, headers: `Referer: ${REFERER}\nUser-Agent: test`, durationSec: MINUTES * 60, cues }, deps, AbortSignal.timeout(120_000));
        expect(r.basis).toBe("sound");
        expect(r.applied).toBe(true);
        expect(r.windows).toHaveLength(2);
        expect(Math.abs(r.offsetMs - SHIFT_MS)).toBeLessThan(150);
        expect(r.cues[5]!.start - cues[5]!.start).toBe(r.offsetMs);
        expect(r.cues).toHaveLength(cues.length);
        // the joined files are gone
        expect(existsSync(join(dir, "work")) ? (await readdir(join(dir, "work"))).length : 0).toBe(0);
      }, 180_000);
    }

    it("a public CDN's stream syncs through the checked connections (every playlist and piece connects only to a vetted address)", async () => {
      expect(ok, "the test stream was made").toBe(true);
      const deps = realStreamSyncDeps({ ...process.env, FFMPEG_PATH: FFMPEG }, () => join(dir, "work"), PUBLIC_NET);
      const port = new URL(base).port;
      const r = await syncCuesToStream({ url: `http://cdn.public.example:${port}/master.m3u8`, pageUrl: "https://films.example/watch/1", headers: `Referer: ${REFERER}`, durationSec: MINUTES * 60, cues }, deps, AbortSignal.timeout(120_000));
      expect(r.basis).toBe("sound");
      expect(Math.abs(r.offsetMs - SHIFT_MS)).toBeLessThan(150);
    }, 180_000);

    it("the same stream on this PC, named by a public page, is refused before anything is fetched", async () => {
      expect(ok, "the test stream was made").toBe(true);
      const deps = realStreamSyncDeps({ ...process.env, FFMPEG_PATH: FFMPEG }, () => join(dir, "work"));
      const before = hits;
      const r = await syncCuesToStream({ url: `${base}/master.m3u8`, pageUrl: "https://films.example/watch/1", headers: `Referer: ${REFERER}`, durationSec: MINUTES * 60, cues }, deps, AbortSignal.timeout(60_000));
      expect(r).toMatchObject({ basis: "unchecked", reason: "stream" });
      expect(hits).toBe(before);
    }, 60_000);

    it("a direct file is read by ffmpeg only through the local relay (ffmpeg could not even resolve the test name on its own)", async () => {
      expect(ok, "the test stream was made").toBe(true);
      const deps = realStreamSyncDeps({ ...process.env, FFMPEG_PATH: FFMPEG }, () => join(dir, "work"), PUBLIC_NET);
      const port = new URL(base).port;
      const w = await deps.window(`http://cdn.public.example:${port}/speech.wav`, undefined, 30, 20, AbortSignal.timeout(60_000), "https://films.example/watch/2");
      expect(w.values.length).toBeGreaterThan(500);
      // and an address of the LAN is refused before anything is fetched
      await expect(deps.window("http://192.168.77.1/speech.wav", undefined, 30, 20, AbortSignal.timeout(30_000), "https://films.example/watch/2")).rejects.toThrow(/refused/);
    }, 90_000);

    it("a stream that refuses (no Referer) is not an error: 'unchecked', the subtitles come back as they were", async () => {
      expect(ok, "the test stream was made").toBe(true);
      const deps = realStreamSyncDeps({ ...process.env, FFMPEG_PATH: FFMPEG }, () => join(dir, "work"));
      const r = await syncCuesToStream({ url: `${base}/master.m3u8`, pageUrl: `${base}/watch`, durationSec: MINUTES * 60, cues }, deps, AbortSignal.timeout(120_000));
      expect(r).toMatchObject({ basis: "unchecked", applied: false, reason: "stream", offsetMs: 0 });
      expect(r.cues.map((c) => c.start)).toEqual(cues.map((c) => c.start));
    }, 180_000);
  });
}

describe("reads the request the extension sends", () => {
  const cues = dialogue();
  it("http(s) only, enough cues, bounded", () => {
    const rows = cues.slice(0, 40).map((c) => ({ start: c.start, end: c.end, text: c.text }));
    expect(parseStreamSyncRequest({ stream: { url: "file:///C:/secret.mp4" }, cues: rows })).toBeUndefined();
    expect(parseStreamSyncRequest({ stream: { url: "https://x.example/m.m3u8" }, cues: rows.slice(0, 5) })).toBeUndefined();
    const ok2 = parseStreamSyncRequest({ stream: { url: "https://x.example/m.m3u8", headers: "Referer: https://x.example/" }, durationSec: 2787.4, cues: rows });
    expect(ok2).toMatchObject({ url: "https://x.example/m.m3u8", headers: "Referer: https://x.example/", durationSec: 2787 });
    expect(ok2?.cues).toHaveLength(40);
  });
});

describe("what was heard of a stream is remembered for 'Try the next one'", () => {
  it("the same window is decoded once; a failure is not remembered; old ones are forgotten", async () => {
    const { cachedStreamSync } = await import("../src/stream-sync.js");
    let calls = 0;
    let fail = true;
    let clock = 0;
    const inner = {
      async window(_url: string, _h: string | undefined, startSec: number) {
        calls += 1;
        if (fail) throw new Error("refused");
        return { startSec, frameMs: 20, values: new Float32Array(10) };
      },
    };
    const deps = cachedStreamSync(inner, { now: () => clock, ttlMs: 1000 });
    await expect(deps.window("https://x/m.m3u8", "Referer: a", 30, 120, new AbortController().signal)).rejects.toThrow();
    fail = false;
    await deps.window("https://x/m.m3u8", "Referer: a", 30, 120, new AbortController().signal); // the failure was not kept
    await deps.window("https://x/m.m3u8", "Referer: other headers", 30, 120, new AbortController().signal); // same window
    await deps.window("https://x/m.m3u8", undefined, 180, 120, new AbortController().signal); // another window
    expect(calls).toBe(3);
    clock = 5000;
    await deps.window("https://x/m.m3u8", undefined, 30, 120, new AbortController().signal); // forgotten after the time limit
    expect(calls).toBe(4);
  });
});
