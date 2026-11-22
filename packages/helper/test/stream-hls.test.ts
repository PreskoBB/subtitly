/**
 * "Make subtitles from the sound" on a web page, with the REAL ffmpeg and a REAL HTTP server (no stand-ins for either):
 * a stream shaped like a real CDN: a master playlist, a media playlist that answers 404 without the
 * player's Referer / Origin headers, segments named like pictures (playlist_001.png). The app's own ffmpeg (test-ffmpeg.ts)
 * and the ffmpeg on the PC's PATH (7.x and newer refuse picture-named segments unless told otherwise) must both fetch it.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia } from "@subtitly/core/node";
import { classifyError } from "../src/errors.js";
import { createRealDeps } from "../src/deps.js";
import { defaultSettings } from "../src/settings.js";
import { APP_FFMPEG, APP_FFMPEG_LABEL, FFMPEG_OK } from "./test-ffmpeg.js";
import { needTools } from "./tools.js";

const binaries: Array<[string, string]> = [];
if (APP_FFMPEG !== "ffmpeg") binaries.push([APP_FFMPEG_LABEL, APP_FFMPEG]);
binaries.push(["ffmpeg on PATH", "ffmpeg"]);

const REFERER = "https://player.example/watch/1";

function run(bin: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn(bin, args, { windowsHide: true, stdio: "ignore" });
    c.on("error", () => resolve(-1));
    c.on("close", (code) => resolve(code ?? -1));
  });
}

describe.runIf(needTools("stream-hls", [[FFMPEG_OK, "ffmpeg"]]))("fetching the sound of a stream with the real ffmpeg over real HTTP", () => {
  let dir: string;
  let server: Server;
  let base = "";
  const hits: Array<{ path: string; referer: string | undefined }> = [];
  let hlsOk = false;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-hls-"));
    const site = join(dir, "site");
    await mkdir(join(site, "720p"), { recursive: true });
    // 6 seconds of a tone, cut into 2-second pieces
    const bin = binaries[0]![1];
    const code = await run(bin, ["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-c:a", "aac", "-b:a", "48k", "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_filename", join(site, "720p", "seg_%03d.ts"), join(site, "720p", "playlist.m3u8")]);
    if (code !== 0) return;
    // dress the pieces as pictures, like the real site does
    let playlist = await readFile(join(site, "720p", "playlist.m3u8"), "utf8");
    for (const f of (await readdir(join(site, "720p"))).filter((n) => n.endsWith(".ts"))) {
      const png = f.replace(/^seg_/, "playlist_").replace(/\.ts$/, ".png");
      await rename(join(site, "720p", f), join(site, "720p", png));
      playlist = playlist.split(f).join(png);
    }
    await writeFile(join(site, "720p", "playlist.jpg"), playlist); // the media playlist, named like a picture too
    await writeFile(join(site, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS=\"mp4a.40.2\"\n720p/playlist.jpg\n");
    server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      hits.push({ path, referer: req.headers.referer });
      // only the media playlist and its pieces check who is asking (the master does not), as some CDNs do
      if (path.startsWith("/720p/") && req.headers.referer !== REFERER) {
        res.writeHead(404).end("no");
        return;
      }
      readFile(join(site, path)).then(
        (body) => {
          const type = path.endsWith(".m3u8") ? "image/jpeg" : path.endsWith(".png") ? "image/png" : path.endsWith(".jpg") ? "image/jpeg" : "application/octet-stream";
          res.writeHead(200, { "content-type": type, "content-length": body.length }).end(body);
        },
        () => res.writeHead(404).end("missing"),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    hlsOk = true;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  for (const [label, bin] of binaries) {
    it(`${label}: gets the whole 6 seconds with the player's headers, and fails plainly without them`, async () => {
      expect(hlsOk, "the test stream was made").toBe(true);
      const env = { ...process.env, FFMPEG_PATH: bin };
      const deps = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: join(dir, "cache"), workDir: () => join(dir, "work"), env });
      const got = await deps.streamAudio(`${base}/master.m3u8`, `Referer: ${REFERER}\nUser-Agent: test\nOrigin: https://player.example`, join(dir, "work"), AbortSignal.timeout(60_000));
      try {
        const info = await probeMedia(got.file, process.env);
        expect(info.durationSec).toBeGreaterThan(5.5);
        expect(info.durationSec).toBeLessThan(6.6);
        expect(info.audio.length).toBe(1);
      } finally {
        await got.cleanup();
      }
      // without the Referer the media playlist is a 404: a plain "the site would not hand over the sound", never an ffmpeg line
      const err = await deps.streamAudio(`${base}/master.m3u8`, undefined, join(dir, "work"), AbortSignal.timeout(60_000)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(classifyError(err).code).toBe("streamFetch");
    }, 120_000);
  }
});

describe.runIf(FFMPEG_OK)("a stream that goes quiet ends with an error instead of hanging", () => {
  it("a server that accepts the connection and never answers", async () => {
    const { createServer: net } = await import("node:net");
    const sockets = new Set<import("node:net").Socket>();
    const quiet = net((s) => {
      sockets.add(s); // reads the request and says nothing
    });
    await new Promise<void>((r) => quiet.listen(0, "127.0.0.1", r));
    const port = (quiet.address() as { port: number }).port;
    const dir2 = await mkdtemp(join(tmpdir(), "subtitly-quiet-"));
    try {
      const bin = binaries[0]![1];
      const deps = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: join(dir2, "cache"), workDir: () => dir2, env: { ...process.env, FFMPEG_PATH: bin, SUBTITLY_STREAM_RW_TIMEOUT_US: "1500000" } });
      const t0 = Date.now();
      const err = await deps.streamAudio(`http://127.0.0.1:${port}/master.m3u8`, undefined, dir2, AbortSignal.timeout(60_000)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(Date.now() - t0).toBeLessThan(30_000);
      expect(classifyError(err).code).toBe("streamFetch");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => quiet.close(() => r()));
      await rm(dir2, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);
});
