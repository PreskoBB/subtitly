/**
 * A link's sound is downloaded only within hard limits (BUG-294, F4) and a dead address is not "offline" (F9). yt-dlp
 * itself is replaced by a stand-in runner that behaves like it (writes its file, keeps going until stopped, fails with
 * yt-dlp's own words); the real process-tree kill is proved in core/test/proc.test.ts.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessTimeoutError, type RunOptions, type RunResult } from "@subtitly/core/node";
import { classifyError } from "../src/errors.js";
import { AUDIO_MAX_SEC, audioTimeoutMs, clearStaleWork, fetchAudio, fetchMeta, measureLength, reachability } from "../src/ytdlp.js";
import { jobLabel } from "../src/vlc-bridge.js";
import { freshSteps, type Job } from "../src/jobs.js";

const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});
async function freshDir(): Promise<string> {
  await mkdir(scratch, { recursive: true });
  const d = await mkdtemp(join(scratch, "dl-"));
  made.push(d);
  return d;
}

type Runner = (cmd: string, args: readonly string[], o?: RunOptions) => Promise<RunResult>;
const ok = (stdout = "", stderr = ""): RunResult => ({ code: 0, stdout: Buffer.from(stdout), stderrTail: stderr });
const outPath = (args: readonly string[]): string => {
  // a stand-in for yt-dlp only: a call without "-o" (ffmpeg's cut) must never write a file into the working folder
  if (!args.includes("-o")) throw new Error("not a yt-dlp download call");
  return args[args.indexOf("-o") + 1] as string;
};
/** Writes the file yt-dlp would write for "-o <dir>/audio.%(ext)s". */
const writes = (name: string, bytes = 10): Runner => async (_c, args) => {
  await writeFile(outPath(args).replace("audio.%(ext)s", name), Buffer.alloc(bytes));
  return ok();
};
/** Keeps "downloading" (a growing part file) until its signal stops it or its time runs out, like a live recording. */
const endless = (chunk = 4096): Runner => (_c, args, o) =>
  new Promise((_resolve, reject) => {
    const part = outPath(args).replace("audio.%(ext)s", "audio.mp4.part");
    let size = 0;
    const tick = setInterval(() => void writeFile(part, Buffer.alloc((size += chunk))).catch(() => undefined), 10);
    const stop = (e: Error): void => {
      clearInterval(tick);
      reject(e);
    };
    o?.signal?.addEventListener("abort", () => stop(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    if (o?.timeoutMs) setTimeout(() => stop(new ProcessTimeoutError("yt-dlp", o.timeoutMs as number)), o.timeoutMs);
  });

describe("fetchAudio: hard limits, nothing left behind", () => {
  it("asks yt-dlp itself for no live stream, at most the limit's length and size, and returns the file", async () => {
    const dir = await freshDir();
    let seen: readonly string[] = [];
    const file = await fetchAudio("https://v.example.test/1", dir, "id1", { durationSec: 600, runner: async (c, a, o) => ((seen = a), writes("audio.m4a")(c, a, o)) });
    expect(file.endsWith("audio.m4a")).toBe(true);
    expect(seen).toContain("--match-filters");
    expect(seen[seen.indexOf("--match-filters") + 1]).toBe(`!is_live & duration <= ${AUDIO_MAX_SEC}`);
    expect(seen[seen.indexOf("--max-filesize") + 1]).toBe(String(3 * 1024 ** 3));
  });

  it("a video of unknown length (live) or longer than six hours is never started", async () => {
    const dir = await freshDir();
    let ran = 0;
    const runner: Runner = async () => ((ran += 1), ok());
    await expect(fetchAudio("https://v.example.test/1", dir, "a", { durationSec: 0, runner })).rejects.toMatchObject({ name: "LiveStreamError" });
    await expect(fetchAudio("https://v.example.test/1", dir, "b", { runner })).rejects.toMatchObject({ name: "LiveStreamError" });
    await expect(fetchAudio("https://v.example.test/1", dir, "c", { durationSec: 6 * 3600 + 1, runner })).rejects.toMatchObject({ name: "DownloadLimitError", limit: "duration" });
    expect(ran).toBe(0);
    expect(classifyError(new (await import("../src/errors.js")).DownloadLimitError("duration")).code).toBe("tooLong");
  });

  it("a download that grows past the size limit is stopped and its partial file deleted", async () => {
    const dir = await freshDir();
    const err = await fetchAudio("https://v.example.test/1", dir, "big", { durationSec: 600, maxBytes: 20_000, checkEveryMs: 20, runner: endless() }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "DownloadLimitError", limit: "size" });
    expect(classifyError(err).code).toBe("tooLong");
    expect(existsSync(join(dir, "yt-big"))).toBe(false);
  });

  it("a download that takes longer than its time is stopped and its partial file deleted", async () => {
    const dir = await freshDir();
    const err = await fetchAudio("https://v.example.test/1", dir, "slow", { durationSec: 600, timeoutMs: 150, runner: endless(10) }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "DownloadLimitError", limit: "time" });
    expect(existsSync(join(dir, "yt-slow"))).toBe(false);
  });

  it("the time limit follows the length: ten minutes plus twice the video, never more than a day", () => {
    expect(audioTimeoutMs(3600)).toBe(10 * 60_000 + 2 * 3600_000);
    expect(audioTimeoutMs(20 * 3600)).toBe(24 * 3600_000);
  });

  it("Cancel stops the download and deletes the partial file", async () => {
    const dir = await freshDir();
    const ac = new AbortController();
    const p = fetchAudio("https://v.example.test/1", dir, "cancel", { durationSec: 600, signal: ac.signal, runner: endless() });
    setTimeout(() => ac.abort(), 80);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(join(dir, "yt-cancel"))).toBe(false);
  });

  it("yt-dlp refusing by its own filters (live, too long, too big) is the plain message, never 'no audio file'", async () => {
    const dir = await freshDir();
    const said = (stdout: string): Runner => async () => ok(stdout);
    await expect(fetchAudio("https://v.example.test/1", dir, "f1", { durationSec: 600, runner: said("[info] x: does not pass filter (!is_live), skipping ..") })).rejects.toMatchObject({ name: "LiveStreamError" });
    await expect(fetchAudio("https://v.example.test/1", dir, "f2", { durationSec: 600, runner: said("[info] x: does not pass filter (duration <= 21600), skipping ..") })).rejects.toMatchObject({ name: "DownloadLimitError", limit: "duration" });
    await expect(fetchAudio("https://v.example.test/1", dir, "f3", { durationSec: 600, runner: said("[download] File is larger than max-filesize (4 bytes > 3 bytes). Aborting.") })).rejects.toMatchObject({ name: "DownloadLimitError", limit: "size" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("a part file alone is not taken for the sound", async () => {
    const dir = await freshDir();
    await expect(fetchAudio("https://v.example.test/1", dir, "part", { durationSec: 600, runner: writes("audio.m4a.part") })).rejects.toMatchObject({ name: "YtdlpError" });
    expect(existsSync(join(dir, "yt-part"))).toBe(false);
  });
});

describe("fetchMeta: a live stream says so", () => {
  const meta = (j: object): Runner => async () => ok(JSON.stringify({ id: "x", title: "T", webpage_url: "https://v.example.test/1", ...j }));
  it("is_live, or live_status is_live / is_upcoming, is live; nothing else (a missing length, post_live) is", async () => {
    for (const j of [{ is_live: true }, { live_status: "is_live" }, { live_status: "is_upcoming" }]) {
      const m = await fetchMeta("https://v.example.test/1", { runner: meta(j) });
      expect(m.live).toBe(true);
      expect(m.durationSec).toBe(0);
    }
    expect((await fetchMeta("https://v.example.test/1", { runner: meta({ live_status: "post_live" }) })).live).toBeUndefined();
    const vod = await fetchMeta("https://v.example.test/1", { runner: meta({ duration: 125.5, live_status: "was_live" }) });
    expect(vod.live).toBeUndefined();
    expect(vod.durationSec).toBe(125.5);
    expect((await fetchMeta("https://v.example.test/1", { runner: meta({ duration: "nonsense" }) })).durationSec).toBe(0);
  });
});

describe("BUG-299: a length the site does not give is measured", () => {
  const meta = (j: object): Runner => async () => ok(JSON.stringify({ id: "x", title: "T", webpage_url: "https://archive.example.test/details/film", ...j }));

  it("archive-style metadata without a duration: not live, length 0, and the media address to measure from", async () => {
    // what yt-dlp gives for an archive page: formats with direct files, no duration, no live flag
    const m = await fetchMeta("https://archive.example.test/details/film", {
      runner: meta({ extractor: "archive.org", url: "https://archive.example.test/download/film/film.mp4", protocol: "https", http_headers: { "User-Agent": "UA", Referer: "https://archive.example.test/" }, filesize: 700_000_000 }),
    });
    expect(m.live).toBeUndefined();
    expect(m.durationSec).toBe(0);
    expect(m).toMatchObject({ mediaUrl: "https://archive.example.test/download/film/film.mp4", protocol: "https", sizeBytes: 700_000_000 });
    expect(m.mediaHeaders).toMatchObject({ Referer: "https://archive.example.test/" });
    // a merged format: the sound's address is the one measured
    const merged = await fetchMeta("https://v.example.test/2", { runner: meta({ requested_formats: [{ url: "https://v.example.test/video.mp4", vcodec: "avc1" }, { url: "https://v.example.test/audio.m4a", vcodec: "none", tbr: 128 }] }) });
    expect(merged.mediaUrl).toBe("https://v.example.test/audio.m4a");
    expect(merged.bitrateKbps).toBe(128);
  });

  it("ffprobe reads the header of the media address (web protocols only, a time limit); else size / bitrate; else unknown", async () => {
    let seen: readonly string[] = [];
    const probe = (out: object, code = 0): Runner => async (_c, a) => ((seen = a), { code, stdout: Buffer.from(JSON.stringify(out)), stderrTail: "" });
    expect(await measureLength({ mediaUrl: "https://f.example.test/film.mov", mediaHeaders: { Referer: "https://f.example.test/", "X-Other": "no" } }, { runner: probe({ format: { duration: "734.2" } }) })).toBeCloseTo(734.2);
    expect(seen).toContain("https://f.example.test/film.mov");
    expect(seen[seen.indexOf("-protocol_whitelist") + 1]).toBe("http,https,tcp,tls,crypto");
    expect(seen[seen.indexOf("-headers") + 1]).toBe("Referer: https://f.example.test/\r\n");
    // ffprobe cannot tell: the size and the bitrate can
    expect(await measureLength({ mediaUrl: "https://f.example.test/x", sizeBytes: 16_000_000, bitrateKbps: 128 }, { runner: probe({}, 1) })).toBeCloseTo(1000);
    expect(await measureLength({ mediaUrl: "https://f.example.test/x" }, { runner: probe({ format: {} }) })).toBeUndefined();
    expect(await measureLength({})).toBeUndefined();
  });

  it("an address a web page handed over is read only through safe-net's relay, as a plain container; a page's playlist is not read at all", async () => {
    let seen: readonly string[] = [];
    const runner: Runner = async (_c, a) => ((seen = a), { code: 0, stdout: Buffer.from(JSON.stringify({ format: { duration: "60" } })), stderrTail: "" });
    // the relay refuses this host before any connection (a test address), but the arguments are what matter here
    await measureLength({ mediaUrl: "https://media.example.test/v.mp4" }, { page: true, runner, net: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } });
    expect(seen.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s$/);
    expect(seen[seen.indexOf("-protocol_whitelist") + 1]).toBe("http,tcp");
    expect(seen).toContain("-format_whitelist");
    seen = [];
    expect(await measureLength({ mediaUrl: "https://media.example.test/v.m3u8", protocol: "m3u8_native" }, { page: true, runner })).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("with the capped yes a download of unknown length starts (never a live one), within the limits of the longest video", async () => {
    const dir = await freshDir();
    let seen: readonly string[] = [];
    let timeout = 0;
    let cutArgs: readonly string[] = [];
    // yt-dlp writes the sound; then ffmpeg cuts it to the limit (it writes the file named last)
    const runner: Runner = async (c, a, o) => {
      if (a.includes("-t")) {
        cutArgs = a;
        await writeFile(a[a.length - 1] as string, Buffer.alloc(5));
        return ok();
      }
      seen = a;
      timeout = o?.timeoutMs ?? 0;
      return writes("audio.mov")(c, a, o);
    };
    const file = await fetchAudio("https://f.example.test/film.mov", dir, "unk", { lengthUnknown: true, runner });
    expect(seen[seen.indexOf("--match-filters") + 1]).toBe(`!is_live & duration <=? ${AUDIO_MAX_SEC}`);
    expect(timeout).toBe(audioTimeoutMs(AUDIO_MAX_SEC));
    // belt and braces: never more than the limit reaches the paid listening
    expect(cutArgs[cutArgs.indexOf("-t") + 1]).toBe(String(AUDIO_MAX_SEC));
    expect(cutArgs).toContain("copy");
    expect(file.endsWith("cut.mov")).toBe(true);
    expect(await readdir(join(dir, "yt-unk"))).toEqual(["cut.mov"]);
  });

  it("with the capped yes, a sound that cannot be cut to the limit is refused (unreadable) and nothing is left", async () => {
    const dir = await freshDir();
    const runner: Runner = async (c, a, o) => (a.includes("-t") ? { code: 1, stdout: Buffer.alloc(0), stderrTail: "Invalid data" } : writes("audio.mov")(c, a, o));
    const err = await fetchAudio("https://f.example.test/film.mov", dir, "bad", { lengthUnknown: true, runner }).catch((e: unknown) => e);
    expect(classifyError(err).code).toBe("unreadable");
    expect(existsSync(join(dir, "yt-bad"))).toBe(false);
  });

  it("a header value with CR or LF is never forwarded (from yt-dlp's answer, nor to ffprobe)", async () => {
    const m = await fetchMeta("https://v.example.test/3", { runner: async () => ok(JSON.stringify({ id: "x", title: "T", url: "https://v.example.test/a.mp4", http_headers: { Referer: "https://v.example.test/", Cookie: "a=1\r\nX-Injected: yes", "User-Agent": "UA" } })) });
    expect(m.mediaHeaders).toEqual({ Referer: "https://v.example.test/", "User-Agent": "UA" });
    let seen: readonly string[] = [];
    await measureLength({ mediaUrl: "https://v.example.test/a.mp4", mediaHeaders: { Referer: "https://v.example.test/", Cookie: "a=1\nX-Injected: yes" } }, { runner: async (_c, a) => ((seen = a), { code: 0, stdout: Buffer.from("{}"), stderrTail: "" }) });
    expect(seen[seen.indexOf("-headers") + 1]).toBe("Referer: https://v.example.test/\r\n");
  });

  it("a page's address on this PC or the home network: no connection at all, not even ffprobe's", async () => {
    const { createServer } = await import("node:http");
    let connections = 0;
    const server = createServer((_req, res) => res.end("x"));
    server.on("connection", () => (connections += 1));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/film.mov`;
    try {
      let ran = 0;
      const len = await measureLength({ mediaUrl: url }, { page: true, runner: async () => ((ran += 1), { code: 0, stdout: Buffer.from(JSON.stringify({ format: { duration: "60" } })), stderrTail: "" }) });
      expect(len).toBeUndefined();
      expect(ran).toBe(0);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("a dead link is not 'no internet' (F9)", () => {
  const fails = (stderr: string): Runner => async () => ({ code: 1, stdout: Buffer.alloc(0), stderrTail: stderr });
  const DNS_FAIL = "ERROR: [generic] Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed> (caused by URLError(gaierror(11001, 'getaddrinfo failed')))";
  const REFUSED = "ERROR: [generic] Unable to download webpage: <urlopen error [WinError 10061] No connection could be made because the target machine actively refused it> (connection refused)";

  it("a name that does not resolve while other names do: 'That address can't be reached'", async () => {
    const e = await fetchMeta("https://no-such-host.example.test/v", { runner: fails(DNS_FAIL), resolves: async (h) => h === "openrouter.ai" }).catch((x: unknown) => x);
    expect(e).toMatchObject({ name: "YtdlpError", kind: "unreachable" });
    expect(classifyError(e).code).toBe("unreachable");
    expect(classifyError(e).fix).toBe("retry");
  });

  it("a home-network address that refuses, while the internet works: the same", async () => {
    const e = await fetchMeta("http://192.168.1.50:8080/video", { runner: fails(REFUSED), resolves: async () => true }).catch((x: unknown) => x);
    expect(classifyError(e).code).toBe("unreachable");
  });

  it("no name resolves at all: really offline, 'No internet connection'", async () => {
    const e = await fetchMeta("https://video.example.test/v", { runner: fails(DNS_FAIL), resolves: async () => false }).catch((x: unknown) => x);
    expect(classifyError(e).code).toBe("network");
  });

  it("the decision itself", async () => {
    expect(await reachability("https://a.test/v", "getaddrinfo failed", async (h) => h === "openrouter.ai")).toBe("unreachable");
    expect(await reachability("https://a.test/v", "getaddrinfo failed", async () => false)).toBe("offline");
    // the link's own name resolves although the reference does not: DNS works, the site refuses
    expect(await reachability("https://a.test/v", "connection refused", async (h) => h === "a.test")).toBe("unreachable");
    // no route at all and the reference does not resolve: offline
    expect(await reachability("https://a.test/v", "[Errno 101] Network is unreachable", async (h) => h === "a.test")).toBe("offline");
    // an IP address says nothing by itself: the reference decides
    expect(await reachability("http://10.0.0.5/v", "timed out", async () => false)).toBe("offline");
    expect(await reachability("http://10.0.0.5/v", "timed out", async (h) => h === "openrouter.ai")).toBe("unreachable");
  });
});

describe("leftovers in the work folder are removed at start; checkpoints stay", () => {
  it("half-written downloads go, the translation checkpoints (paid work) stay", async () => {
    const dir = await freshDir();
    for (const d of ["yt-abc", "stream-1234abcd", "sync-1234abcd", "arch-1-2-3", "translate-0123456789abcdef"]) await mkdir(join(dir, d), { recursive: true });
    await writeFile(join(dir, "yt-abc", "audio.mp4.part"), "x");
    await writeFile(join(dir, "audio-123-1700000000000-1.ogg"), "x");
    await writeFile(join(dir, "notes.txt"), "x");
    const gone = await clearStaleWork(dir);
    expect(gone.sort()).toEqual(["arch-1-2-3", "audio-123-1700000000000-1.ogg", "stream-1234abcd", "sync-1234abcd", "yt-abc"]);
    expect((await readdir(dir)).sort()).toEqual(["notes.txt", "translate-0123456789abcdef"]);
  });
});

describe("VLC: a question is not a failure", () => {
  it("a job waiting for the person's yes says to open Subtitly, not 'could not be made'", () => {
    const job = { id: "j", state: "error", steps: freshSteps(), error: { code: "confirmPaid", fix: "confirm" } } as unknown as Job;
    expect(jobLabel(job, "en")).toBe("Open Subtitly to approve the price");
    const failed = { ...job, error: { code: "network", fix: "retry" } } as unknown as Job;
    expect(jobLabel(failed, "en")).toMatch(/could not be made/);
  });
});

describe("BUG-299 for real: a plain video file on a server (no length from the site) is measured, not called live", () => {
  it("a real .mov served over HTTP (header at the end, Range requests): ffprobe finds its length; yt-dlp's generic extractor gives none", async (ctx) => {
    const { spawnSync } = await import("node:child_process");
    const { createReadStream, statSync } = await import("node:fs");
    const { createServer } = await import("node:http");
    const { APP_FFMPEG, FFMPEG_OK } = await import("./test-ffmpeg.js");
    if (!FFMPEG_OK) return ctx.skip();
    const ffprobe = /[\/]/.test(APP_FFMPEG) ? APP_FFMPEG.replace(/ffmpeg(\.exe)?$/i, (_m, x) => `ffprobe${x ?? ""}`) : "ffprobe";
    const dir = await freshDir();
    const mov = join(dir, "film.mov");
    // 12 s of sound in a .mov whose index (moov) sits at the end, as many plain files on servers do
    const made = spawnSync(APP_FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:a", "aac", "-f", "mov", "-y", mov], { windowsHide: true });
    expect(made.status).toBe(0);
    const size = statSync(mov).size;
    const server = createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : size - 1;
      res.writeHead(m ? 206 : 200, { "Content-Type": "video/quicktime", "Accept-Ranges": "bytes", "Content-Length": end - start + 1, ...(m ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
      if (req.method === "HEAD") return res.end();
      createReadStream(mov, { start, end }).pipe(res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/film.mov`;
    try {
      const len = await measureLength({ mediaUrl: url, protocol: "http" }, { env: { ...process.env, FFPROBE_PATH: ffprobe } });
      expect(len).toBeGreaterThan(11.5);
      expect(len).toBeLessThan(12.5);
      // the whole chain with the app's own yt-dlp, when it is here: the generic extractor reports no duration and no live flag
      const ytdlp = [process.env.SUBTITLY_YTDLP, join(import.meta.dirname, "..", "..", "app", "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp")].find((p) => p && existsSync(p));
      if (process.env.SUBTITLY_YTDLP) expect(ytdlp, "SUBTITLY_YTDLP names a yt-dlp that is not there").toBeTruthy();
      if (ytdlp) {
        const meta = await fetchMeta(url, { path: ytdlp, env: process.env });
        expect(meta.live).toBeUndefined();
        expect(meta.durationSec).toBe(0);
        expect(meta.mediaUrl).toBe(url);
        expect(await measureLength(meta, { env: { ...process.env, FFPROBE_PATH: ffprobe } })).toBeCloseTo(len as number, 0);
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 120_000);
});
