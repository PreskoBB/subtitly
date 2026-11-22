/**
 * "Make subtitles from the sound" for a stream a WEB PAGE handed over (the extension): the address goes through safe-net.ts
 * and ffmpeg reads only our local relay (page-stream.ts). Real ffmpeg, real HTTP server on 127.0.0.1; for the "public CDN"
 * cases a name resolves to it and that one address counts as public. Nothing paid: the listening itself is a stand-in.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia } from "@subtitly/core/node";
import { createRealDeps } from "../src/deps.js";
import { classifyError } from "../src/errors.js";
import { type Job, JobManager } from "../src/jobs.js";
import { planDash, pageStreamAudio } from "../src/page-stream.js";
import { RefusedAddressError, ipBlocked } from "../src/safe-net.js";
import { defaultSettings } from "../src/settings.js";
import { fakeDeps } from "./helpers.js";
import { APP_FFMPEG, FFMPEG_OK } from "./test-ffmpeg.js";
import { needTools } from "./tools.js";

const PUBLIC_NET = { lookup: async (h: string) => (h === "cdn.public.example" ? [{ address: "127.0.0.1", family: 4 }] : h === "lan.example" ? [{ address: "192.168.1.50", family: 4 }] : []), isBlocked: (a: string) => a !== "127.0.0.1" && ipBlocked(a) };
const REFERER = "https://player.example/watch/7";
const env = { ...process.env, FFMPEG_PATH: APP_FFMPEG };

/** ffmpeg run IN the output folder with plain names: with a Windows path its HLS init and DASH pieces land in the current folder. */
function ff(args: string[], cwd: string): Promise<number> {
  return new Promise((r) => {
    const c = spawn(APP_FFMPEG, ["-hide_banner", "-v", "error", ...args], { windowsHide: true, stdio: "ignore", cwd });
    c.on("error", () => r(-1));
    c.on("close", (code) => r(code ?? -1));
  });
}

describe.runIf(needTools("page-stream", [[FFMPEG_OK, "ffmpeg"]]))("a page's stream: checked addresses, ffmpeg on the local relay only", () => {
  let dir: string;
  let server: Server;
  let port = 0;
  let ok = false;
  const hits: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(resolve(import.meta.dirname, "..", "..", "..", ".tmp"), "page-stream-"));
    const site = join(dir, "site");
    for (const d of ["ts", "fmp4", "dash"]) await mkdir(join(site, d), { recursive: true });
    const tone = ["-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-c:a", "aac", "-b:a", "48k"];
    const codes = await Promise.all([
      ff([...tone, "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_filename", "p%03d.ts", "media.m3u8"], join(site, "ts")),
      ff([...tone, "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "p%03d.m4s", "media.m3u8"], join(site, "fmp4")),
      ff([...tone, "-movflags", "+faststart", "-y", "film.mp4"], site),
      ff([...tone, "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "1", "manifest.mpd"], join(site, "dash")),
    ]);
    if (codes.some((c) => c !== 0)) return;
    // a master playlist, as players get it (the media playlist and its pieces want the player's Referer)
    const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS=\"mp4a.40.2\"\nts/media.m3u8\n";
    server = createServer((req, res) => {
      const path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
      hits.push(path);
      if (path === "/master.m3u8") return void res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(master);
      if (path === "/redirect-lan") return void res.writeHead(302, { location: "http://192.168.1.50/film.mp4" }).end();
      if (path.startsWith("/ts/") && req.headers.referer !== REFERER) return void res.writeHead(404).end("no");
      readFile(join(site, path)).then(
        (body) => {
          const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
          if (range) {
            const a = Number(range[1]);
            const b = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
            res.writeHead(206, { "content-range": `bytes ${a}-${b}/${body.length}`, "accept-ranges": "bytes", "content-length": b - a + 1 }).end(body.subarray(a, b + 1));
          } else res.writeHead(200, { "accept-ranges": "bytes", "content-length": body.length }).end(body);
        },
        () => res.writeHead(404).end("missing"),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
    ok = true;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  const cdn = (path: string): string => `http://cdn.public.example:${port}${path}`;
  const headers = `Referer: ${REFERER}\nUser-Agent: test`;
  const audioOf = async (url: string, pageUrl = "https://site.example/watch/7", net: typeof PUBLIC_NET | undefined = PUBLIC_NET): Promise<number> => {
    const got = await pageStreamAudio(url, headers, pageUrl, join(dir, "work"), { env, signal: AbortSignal.timeout(90_000), ...(net ? { net } : {}) });
    try {
      const info = await probeMedia(got.file, process.env);
      expect(info.audio.length).toBe(1);
      return info.durationSec;
    } finally {
      await got.cleanup();
    }
  };

  it("a public HLS stream (master -> media playlist -> MPEG-TS pieces, the player's Referer): the whole sound", async () => {
    expect(ok, "the test media were made").toBe(true);
    const d = await audioOf(cdn("/master.m3u8"));
    expect(d).toBeGreaterThan(5.5);
    expect(d).toBeLessThan(6.6);
  }, 120_000);

  it("a public HLS stream of fragmented MP4 pieces (an init, then the pieces)", async () => {
    expect(ok, "the test media were made").toBe(true);
    const d = await audioOf(cdn("/fmp4/media.m3u8"));
    expect(d).toBeGreaterThan(5.5);
    expect(d).toBeLessThan(6.6);
  }, 120_000);

  it("a public MP4 file (the one-target relay, Range passed on)", async () => {
    expect(ok, "the test media were made").toBe(true);
    const d = await audioOf(cdn("/film.mp4"));
    expect(d).toBeGreaterThan(5.5);
    expect(d).toBeLessThan(6.6);
  }, 120_000);

  it("a public DASH manifest (template + timeline): the audio pieces joined", async () => {
    expect(ok, "the test media were made").toBe(true);
    const d = await audioOf(cdn("/dash/manifest.mpd"));
    expect(d).toBeGreaterThan(5.5);
    expect(d).toBeLessThan(6.6);
  }, 120_000);

  it("refused BEFORE any connection: a LAN address, a name that resolves to the LAN or to this PC; a redirect to the LAN is refused at that hop", async () => {
    expect(ok, "the test media were made").toBe(true);
    const before = hits.length;
    for (const url of ["http://192.168.1.50:8000/film.m3u8", "http://lan.example/film.mp4", `http://localhost:${port}/film.mp4`]) {
      await expect(pageStreamAudio(url, headers, "https://site.example/watch/7", join(dir, "work"), { env, signal: AbortSignal.timeout(30_000), net: PUBLIC_NET })).rejects.toBeInstanceOf(RefusedAddressError);
    }
    // the test server is 127.0.0.1: a public name that resolves there, judged by the real rule (127.0.0.1 is this PC), never reaches it
    await expect(pageStreamAudio(cdn("/film.mp4"), headers, "https://site.example/watch/7", join(dir, "work"), { env, signal: AbortSignal.timeout(30_000), net: { lookup: PUBLIC_NET.lookup } })).rejects.toBeInstanceOf(RefusedAddressError);
    expect(hits.length).toBe(before);
    // a public address that redirects into the LAN
    await expect(pageStreamAudio(cdn("/redirect-lan"), headers, "https://site.example/watch/7", join(dir, "work"), { env, signal: AbortSignal.timeout(30_000), net: PUBLIC_NET })).rejects.toBeInstanceOf(RefusedAddressError);
    expect(classifyError(new RefusedAddressError("192.168.1.50")).code).toBeTruthy();
  }, 60_000);

  it("the person's own media server: a page on a private origin may play media from exactly that origin, nothing else", async () => {
    expect(ok, "the test media were made").toBe(true);
    const own = `http://127.0.0.1:${port}`;
    const d = await audioOf(`${own}/film.mp4`, `${own}/web/index.html#!/details`, undefined);
    expect(d).toBeGreaterThan(5.5);
    // another port of the same host is another origin
    await expect(pageStreamAudio(`http://127.0.0.1:${port + 1}/film.mp4`, headers, `${own}/web/`, join(dir, "work"), { env, signal: AbortSignal.timeout(30_000) })).rejects.toBeInstanceOf(RefusedAddressError);
  }, 120_000);

  it("an extension job end to end: a LAN stream ends in a refusal with nothing fetched; a public stream gives the listening a real sound file", async () => {
    expect(ok, "the test media were made").toBe(true);
    const work = join(dir, "jobs");
    await mkdir(work, { recursive: true });
    const real = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: join(dir, "cache"), workDir: () => work, env, net: PUBLIC_NET });
    const { deps, log } = fakeDeps({});
    const heardFiles: number[] = [];
    const fakeTranscribe = deps.transcribe;
    const jobs = new JobManager({
      deps: {
        ...deps,
        streamAudio: real.streamAudio,
        // the listening is a stand-in (nothing paid); it checks it was handed a real sound file
        transcribe: async (p) => {
          heardFiles.push((await stat(p.path)).size);
          return fakeTranscribe(p);
        },
      },
      settings: () => ({ ...defaultSettings(), subtitleLang: "bg" }),
      workDir: () => work,
      outputDir: () => join(dir, "out"),
    });
    const run = async (streamUrl: string): Promise<Job> => {
      const j = jobs.create({ url: "https://site.example/watch/7", streamUrl, headers, title: "A test film", lang: "bg", confirmPaid: true, approvedUsd: 1e9, source: "extension" });
      await jobs.whenIdle();
      return jobs.get(j.id) as Job;
    };
    const before = hits.length;
    const lan = await run("http://192.168.1.50:8000/master.m3u8");
    expect(lan.state).toBe("error");
    // its own plain message (no technical detail, no Try again)
    expect(lan.error).toEqual({ code: "localAddress", fix: "none" });
    expect(hits.length).toBe(before);
    expect(log.transcribe).toHaveLength(0);

    const pub = await run(cdn("/master.m3u8"));
    expect(pub.state, JSON.stringify(pub.error)).toBe("done");
    expect(pub.route).toBe("transcribe");
    expect(heardFiles).toHaveLength(1);
    expect(heardFiles[0]).toBeGreaterThan(1000);
    expect(await readdir(work)).toEqual([]); // the sound file is gone once it was heard
  }, 180_000);
});

describe("DASH manifests: only the audio, only what can be read", () => {
  const mpd = (body: string, attrs = 'type="static" mediaPresentationDuration="PT10S"'): string => `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}><Period>${body}</Period></MPD>`;
  it("the lowest-bandwidth audio representation, numbered pieces from the duration, relative to the manifest", () => {
    const p = planDash(mpd('<AdaptationSet contentType="video"><Representation id="v" bandwidth="900000"/></AdaptationSet><AdaptationSet contentType="audio" mimeType="audio/mp4"><SegmentTemplate initialization="a/$RepresentationID$/init.mp4" media="a/$RepresentationID$/$Number%03d$.m4s" duration="4" timescale="1" startNumber="1"/><Representation id="hi" bandwidth="128000"/><Representation id="lo" bandwidth="64000"/></AdaptationSet>'), "https://cdn.example/x/manifest.mpd");
    expect(p.init).toBe("https://cdn.example/x/a/lo/init.mp4");
    expect(p.pieces).toEqual(["https://cdn.example/x/a/lo/001.m4s", "https://cdn.example/x/a/lo/002.m4s", "https://cdn.example/x/a/lo/003.m4s"]);
  });
  it("one audio file (BaseURL) is read as a file; live and protected manifests are not read at all", () => {
    expect(planDash(mpd('<AdaptationSet mimeType="audio/mp4"><Representation id="a" bandwidth="1"><BaseURL>audio.m4a</BaseURL></Representation></AdaptationSet>'), "https://cdn.example/m.mpd").file).toBe("https://cdn.example/audio.m4a");
    expect(() => planDash(mpd("<AdaptationSet contentType=\"audio\"/>", 'type="dynamic"'), "https://cdn.example/m.mpd")).toThrow(/live/);
    expect(() => planDash(mpd('<AdaptationSet contentType="audio"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/></AdaptationSet>'), "https://cdn.example/m.mpd")).toThrow(/protected/);
    expect(() => planDash(mpd('<AdaptationSet contentType="video"><Representation id="v"/></AdaptationSet>'), "https://cdn.example/m.mpd")).toThrow(/no audio/);
  });
});
