import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FileCache,
  cacheKey,
  contentHash,
  cutAudioChunk,
  extractSubtitleTrack,
  findSidecarSubtitles,
  listSubtitleTracks,
  loadOpenRouterKey,
  openSubtitlesHash,
  parseSilenceDetect,
  pickSidecar,
  prepareAudio,
  probeMedia,
  readSubtitleFile,
  transcribeMedia,
} from "../src/node/index.js";
import { parseSrt, writeSrt } from "../src/index.js";
import type { Transcriber, Transcript } from "../src/index.js";

const hasFfmpeg = ((): boolean => {
  const a = spawnSync("ffmpeg", ["-version"], { windowsHide: true });
  const b = spawnSync("ffprobe", ["-version"], { windowsHide: true });
  return a.status === 0 && b.status === 0;
})();

let dir: string;

// Scratch files live next to the package (git-ignored), not on the system drive.
const TMP_BASE = fileURLToPath(new URL("../.tmp/", import.meta.url));

beforeAll(async () => {
  await mkdir(TMP_BASE, { recursive: true });
  dir = await mkdtemp(join(TMP_BASE, "node-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("parseSilenceDetect", () => {
  it("parses ffmpeg silencedetect log lines", () => {
    const lines = [
      "[silencedetect @ 000001b2c3d4e5f6] silence_start: 3.0015",
      "[silencedetect @ 000001b2c3d4e5f6] silence_end: 6.0521 | silence_duration: 3.0506",
      "[silencedetect @ 000001b2c3d4e5f6] silence_start: -0.00130",
      "[silencedetect @ 000001b2c3d4e5f6] silence_end: 0.5 | silence_duration: 0.5013",
      "[silencedetect @ 000001b2c3d4e5f6] silence_start: 100.25",
    ];
    const s = parseSilenceDetect(lines, 120);
    expect(s).toEqual([
      { start: 3.0015, end: 6.0521 },
      { start: 0, end: 0.5 },
      { start: 100.25, end: 120 },
    ]);
    expect(parseSilenceDetect(lines)).toHaveLength(2); // without a duration the unfinished one is dropped
    expect(parseSilenceDetect(["frame=1 fps=0"], 10)).toEqual([]);
  });

  it("copes with a silence_end that has no matching start", () => {
    expect(parseSilenceDetect(["silence_end: 5.0 | silence_duration: 2.0"])).toEqual([{ start: 3, end: 5 }]);
  });
});

describe("sidecar subtitles", () => {
  it("finds name-matched and Subs/ folder files and reads the language", async () => {
    const d = join(dir, "movie-folder");
    await mkdir(join(d, "Subs"), { recursive: true });
    for (const f of ["Film.2026.mkv", "Film.2026.srt", "Film.2026.en.srt", "Film.2026.bg.srt", "Film.2026.bul.forced.srt", "Film.2026.eng.sdh.srt", "Other.srt", "Film.2026.nfo"]) {
      await writeFile(join(d, f), f.endsWith(".srt") ? "1\n00:00:01,000 --> 00:00:02,000\nx\n" : "x");
    }
    await writeFile(join(d, "Subs", "2_English.srt"), "1\n00:00:01,000 --> 00:00:02,000\nx\n");
    await writeFile(join(d, "Subs", "3_Bulgarian.vtt"), "WEBVTT\n\n00:01.000 --> 00:02.000\nx\n");

    const found = await findSidecarSubtitles(join(d, "Film.2026.mkv"));
    const byName = (n: string) => found.find((f) => f.path.endsWith(n));
    expect(found.some((f) => f.path.endsWith("Other.srt"))).toBe(false);
    expect(byName("Film.2026.srt")).toMatchObject({ lang: undefined, nameMatch: true });
    expect(byName("Film.2026.en.srt")?.lang).toBe("en");
    expect(byName("Film.2026.bg.srt")?.lang).toBe("bg");
    expect(byName("Film.2026.bul.forced.srt")).toMatchObject({ lang: "bg", forced: true });
    expect(byName("Film.2026.eng.sdh.srt")).toMatchObject({ lang: "en", sdh: true });
    expect(byName("2_English.srt")).toMatchObject({ lang: "en", nameMatch: false });
    expect(byName("3_Bulgarian.vtt")?.lang).toBe("bg");
    // name-matched files first
    expect(found[0]?.nameMatch).toBe(true);
    // best pick: plain, not forced, not SDH
    expect(pickSidecar(found, "bg")?.path.endsWith("Film.2026.bg.srt")).toBe(true);
    expect(pickSidecar(found, "en")?.path.endsWith("Film.2026.en.srt")).toBe(true);
    expect(pickSidecar(found, "ja")).toBeUndefined();
  });

  it("returns an empty list for a missing folder and reads Cyrillic windows-1251 files", async () => {
    expect(await findSidecarSubtitles(join(dir, "nope", "x.mkv"))).toEqual([]);
    const f = join(dir, "cp1251.srt");
    // "1\n00:00:01,000 --> 00:00:02,000\nЗдравей\n" with Здравей in windows-1251
    const head = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n", "latin1");
    const body = Buffer.from([0xc7, 0xe4, 0xf0, 0xe0, 0xe2, 0xe5, 0xe9, 0x0a]);
    await writeFile(f, Buffer.concat([head, body]));
    const cues = await readSubtitleFile(f);
    expect(cues[0]?.text).toBe("Здравей");
  });
});

describe("hashes and cache", () => {
  it("contentHash is stable, sensitive to content and size, and cheap on big files", async () => {
    const a = join(dir, "a.bin");
    const b = join(dir, "b.bin");
    const buf = Buffer.alloc(5 * 1024 * 1024);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + 7) & 0xff;
    await writeFile(a, buf);
    const buf2 = Buffer.from(buf);
    buf2[buf2.length - 10] = (buf2[buf2.length - 10] ?? 0) ^ 0xff; // change inside the tail sample
    await writeFile(b, buf2);
    const ha = await contentHash(a);
    expect(ha).toMatch(/^[0-9a-f]{64}$/);
    expect(await contentHash(a)).toBe(ha);
    expect(await contentHash(b)).not.toBe(ha);
    await writeFile(join(dir, "small.bin"), "tiny");
    expect(await contentHash(join(dir, "small.bin"))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("openSubtitlesHash matches an independent computation", async () => {
    const f = join(dir, "os.bin");
    const buf = Buffer.alloc(300_000);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 13 + 5) & 0xff;
    await writeFile(f, buf);
    let sum = BigInt(buf.length);
    const mask = (1n << 64n) - 1n;
    for (const start of [0, buf.length - 65536]) for (let i = 0; i < 65536; i += 8) sum = (sum + buf.readBigUInt64LE(start + i)) & mask;
    expect(await openSubtitlesHash(f)).toBe(sum.toString(16).padStart(16, "0"));
    await writeFile(join(dir, "tiny.bin"), "x");
    expect(await openSubtitlesHash(join(dir, "tiny.bin"))).toBeUndefined();
  });

  it("cacheKey ignores key order and undefined, and changes with any part", () => {
    const k1 = cacheKey({ media: "abc", to: "bg", models: { asr: "x", tr: "y" }, v: undefined });
    const k2 = cacheKey({ models: { tr: "y", asr: "x" }, to: "bg", media: "abc" });
    expect(k1).toBe(k2);
    expect(cacheKey({ media: "abc", to: "en", models: { asr: "x", tr: "y" } })).not.toBe(k1);
  });

  it("FileCache stores and returns text", async () => {
    const cache = new FileCache(join(dir, "cache"));
    const key = createHash("sha256").update("k").digest("hex");
    expect(await cache.get(key)).toBeUndefined();
    await cache.put(key, "1\n00:00:01,000 --> 00:00:02,000\nhi\n");
    expect(await cache.get(key)).toContain("hi");
  });
});

describe("loadOpenRouterKey", () => {
  const FAKE = "sk-or-v1-FAKE-test-key-0000000000000000";

  it("prefers an explicit key file, then the environment, then secrets/openrouter-key.txt found upwards", async () => {
    const root = join(dir, "keyroot");
    await mkdir(join(root, "secrets"), { recursive: true });
    await mkdir(join(root, "deep", "er"), { recursive: true });
    await writeFile(join(root, "secrets", "openrouter-key.txt"), `${FAKE}\n`);
    const explicit = join(dir, "explicit.txt");
    await writeFile(explicit, "sk-or-v1-EXPLICIT-0000000000000");

    const a = await loadOpenRouterKey({ keyFile: explicit, env: { OPENROUTER_API_KEY: "sk-or-v1-from-env-00000000000" } });
    expect(a?.key).toBe("sk-or-v1-EXPLICIT-0000000000000");

    const b = await loadOpenRouterKey({ env: { OPENROUTER_API_KEY: "sk-or-v1-from-env-00000000000" }, searchFrom: [root], maxDepth: 0 });
    expect(b?.key).toBe("sk-or-v1-from-env-00000000000");
    expect(b?.source).toMatch(/environment/);

    const c = await loadOpenRouterKey({ env: {}, searchFrom: [join(root, "deep", "er")], maxDepth: 3 });
    expect(c?.key).toBe(FAKE);
    expect(c?.source).toContain("openrouter-key.txt");
    expect(c?.source).not.toContain(FAKE);
  });

  it("returns undefined when there is nothing, and rejects an unusable file", async () => {
    const empty = join(dir, "emptyroot");
    await mkdir(empty, { recursive: true });
    // maxDepth 0: never climb out of the scratch folder into the real repository's secrets/
    expect(await loadOpenRouterKey({ env: {}, searchFrom: [empty], maxDepth: 0 })).toBeUndefined();
    const bad = join(dir, "bad.txt");
    await writeFile(bad, "too short");
    await expect(loadOpenRouterKey({ keyFile: bad })).rejects.toThrow(/usable key/);
  });
});

describe.skipIf(!hasFfmpeg)("subtitle files ffmpeg converts, saved in an old encoding (it reads only UTF-8 and stopped there)", () => {
  /** Bulgarian as old programs saved it: windows-1251. */
  const cp1251 = (s: string): Buffer => Buffer.from([...s].map((c) => (/[А-я]/.test(c) ? c.charCodeAt(0) - 0x410 + 0xc0 : c.charCodeAt(0))));
  const lines = ["Не знам за какво говориш.", "Какво искаш от мен?", "Нищо.", "Тогава си ходи."];
  const files: Record<string, string> = {
    "old.sub": lines.map((l, i) => `{${i * 100 + 25}}{${i * 100 + 75}}${l}\n`).join(""),
    "old.ass": `[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Default,Arial,20\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${lines.map((l, i) => `Dialogue: 0,0:00:0${i * 2}.00,0:00:0${i * 2 + 1}.00,Default,,0,0,0,,${l}\n`).join("")}`,
    "old.smi": `<SAMI>\n<BODY>\n${lines.map((l, i) => `<SYNC Start=${i * 2000}><P Class=BGCC>${l}\n<SYNC Start=${i * 2000 + 1000}><P Class=BGCC>&nbsp;\n`).join("")}</BODY>\n</SAMI>\n`,
  };
  it.each(Object.entries(files))("%s", async (name, text) => {
    for (const [kind, bytes] of [["utf8", Buffer.from(text, "utf8")], ["cp1251", cp1251(text)]] as const) {
      const f = join(dir, `${kind}-${name}`);
      await writeFile(f, bytes);
      expect((await readSubtitleFile(f)).map((c) => c.text), kind).toEqual(lines);
    }
  });
});

describe.skipIf(!hasFfmpeg)("ffmpeg integration", () => {
  const srt = writeSrt([
    { id: 1, start: 1000, end: 3000, text: "Здравей, свят." },
    { id: 2, start: 4000, end: 6000, text: "Втори ред\nс два реда." },
  ]);
  let media: string;
  let longMedia: string;
  let fastMedia: string;

  function ff(args: string[]): void {
    const r = spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { windowsHide: true });
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString()}`);
  }

  beforeAll(async () => {
    const subs = join(dir, "subs.srt");
    await writeFile(subs, srt);
    media = join(dir, "clip.mkv");
    // 3 s tone, 3 s silence, 3 s tone, with an embedded Bulgarian SubRip track
    ff([
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=3",
      "-f", "lavfi", "-i", "sine=frequency=660:duration=3",
      "-i", subs,
      "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1[a]",
      "-map", "[a]", "-map", "3:0", "-c:a", "libopus", "-b:a", "32k", "-c:s", "srt",
      "-metadata:s:s:0", "language=bul", "-metadata:s:s:0", "title=Bulgarian",
      media,
    ]);
    longMedia = join(dir, "long.mkv");
    // 28 s tone, 2 s silence, 40 s tone: forces a multi-chunk plan with the first cut inside the silence
    ff([
      "-f", "lavfi", "-i", "sine=frequency=300:duration=28",
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=2",
      "-f", "lavfi", "-i", "sine=frequency=500:duration=40",
      "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1[a]",
      "-map", "[a]", "-c:a", "libopus", "-b:a", "32k",
      longMedia,
    ]);
    fastMedia = join(dir, "fast.mkv");
    // 29 s tone, 2 s silence (the first cut lands in it), 171 s tone: 202 s in total
    ff([
      "-f", "lavfi", "-i", "sine=frequency=300:duration=29",
      "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=2",
      "-f", "lavfi", "-i", "sine=frequency=500:duration=171",
      "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1[a]",
      "-map", "[a]", "-c:a", "libopus", "-b:a", "32k",
      fastMedia,
    ]);
  });

  it("probes streams, duration and language", async () => {
    const info = await probeMedia(media);
    expect(info.durationSec).toBeGreaterThan(8.5);
    expect(info.durationSec).toBeLessThan(10);
    expect(info.audio).toHaveLength(1);
    expect(info.subtitles).toHaveLength(1);
    expect(info.subtitles[0]).toMatchObject({ lang: "bg", codec: "subrip", title: "Bulgarian" });
  });

  it("lists and extracts an embedded text track", async () => {
    const tracks = await listSubtitleTracks(media);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ subIndex: 0, textBased: true, lang: "bg" });
    const cues = await extractSubtitleTrack(media, tracks[0] as (typeof tracks)[number]);
    expect(cues.map((c) => c.text)).toEqual(["Здравей, свят.", "Втори ред\nс два реда."]);
    // the Opus pre-skip shifts container timestamps by a few ms
    expect(Math.abs((cues[0]?.start ?? 0) - 1000)).toBeLessThan(50);
    expect(Math.abs((cues[0]?.end ?? 0) - 3000)).toBeLessThan(50);
    await expect(extractSubtitleTrack(media, { subIndex: 0, textBased: false, codec: "hdmv_pgs_subtitle" })).rejects.toThrow(/bitmap/);
  });

  it("encodes mono 16 kHz Opus and finds the silence", async () => {
    const work = join(dir, "work");
    const a = await prepareAudio(media, { workDir: work });
    try {
      expect(a.durationSec).toBeGreaterThan(8.5);
      expect(a.bitrateKbps).toBe(32);
      const info = await probeMedia(a.file);
      expect(info.audio[0]).toMatchObject({ codec: "opus", channels: 1 });
      const sil = a.silences.find((s) => s.start < 3.5 && s.end > 5.5);
      expect(sil, JSON.stringify(a.silences)).toBeDefined();
      expect((await stat(a.file)).size).toBeLessThan(100_000);
    } finally {
      await rm(a.file, { force: true });
    }
  });

  it("cuts an Ogg chunk without re-encoding", async () => {
    const work = join(dir, "work2");
    const a = await prepareAudio(longMedia, { workDir: work });
    try {
      const bytes = await cutAudioChunk(a.file, { startSec: 10, durationSec: 5 });
      expect(Buffer.from(bytes.subarray(0, 4)).toString("latin1")).toBe("OggS");
      const f = join(dir, "chunk.ogg");
      await writeFile(f, bytes);
      const info = await probeMedia(f);
      expect(info.durationSec).toBeGreaterThan(4.8);
      expect(info.durationSec).toBeLessThan(5.3);
    } finally {
      await rm(a.file, { force: true });
    }
  });

  it("prepareAudio can encode just a section, with silence times relative to its start", async () => {
    const work = join(dir, "work-section");
    const a = await prepareAudio(fastMedia, { workDir: work, startSec: 20, durationSec: 20 });
    try {
      expect(a.startSec).toBe(20);
      expect(a.durationSec).toBeCloseTo(20, 0);
      const info = await probeMedia(a.file);
      expect(info.durationSec).toBeGreaterThan(19.5);
      expect(info.durationSec).toBeLessThan(20.6);
      // the 29-31 s silence shows up at 9-11 s inside the section
      const sil = a.silences.find((x) => x.start > 8 && x.end < 12);
      expect(sil, JSON.stringify(a.silences)).toBeDefined();
    } finally {
      await rm(a.file, { force: true });
    }
    await expect(prepareAudio(fastMedia, { workDir: work, audioStream: 3 })).rejects.toThrow(/does not exist/);
  });

  it("fast start: the first chunk goes to ASR before the rest is decoded, and the merged result is consistent", async () => {
    const requests: { bytes: number; at: number }[] = [];
    const t0 = Date.now();
    const transcriber: Transcriber = {
      async transcribe(req): Promise<Transcript> {
        requests.push({ bytes: (req.audio as Uint8Array).length, at: Date.now() - t0 });
        return {
          text: "Hello there.",
          language: "en",
          words: [
            { word: "Hello", start: 1, end: 1.4, speaker: 0 },
            { word: "there.", start: 1.5, end: 2, speaker: 0 },
          ],
          segments: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.001, audioSeconds: 60 },
        };
      },
    };
    const work = join(dir, "work-fast");
    const events: number[] = [];
    const steps: string[] = [];
    const res = await transcribeMedia({
      mediaPath: fastMedia,
      transcriber,
      asrModel: "m",
      workDir: work,
      firstChunkSec: 30,
      maxChunkSec: 100,
      fastStartMinSec: 100,
      onStep: (s) => steps.push(s.name),
      onChunk: (c) => events.push(c.chunk.index),
    });
    expect(res.fastStart).toBe(true);
    expect(res.chunks).toHaveLength(3);
    expect(res.chunks[0]?.endSec).toBeGreaterThan(29);
    expect(res.chunks[0]?.endSec).toBeLessThan(31); // cut inside the silence
    expect(res.chunks[res.chunks.length - 1]?.endSec).toBeCloseTo(202, 0);
    for (let i = 1; i < res.chunks.length; i++) {
      expect(res.chunks[i]?.startSec).toBeCloseTo(res.chunks[i - 1]?.endSec ?? -1, 6);
      expect(res.chunks[i]?.durationSec).toBeLessThanOrEqual(100.001);
    }
    // every chunk got its own audio and the first request was the short head chunk
    expect(requests).toHaveLength(3);
    expect(requests[0]?.bytes).toBeLessThan((requests[1]?.bytes ?? 0) * 0.6);
    expect(events[0]).toBe(0);
    expect([...events].sort()).toEqual([0, 1, 2]);
    // words are placed at chunk start + 1 s
    expect(res.cues).toHaveLength(3);
    res.chunks.forEach((c, i) => expect(Math.abs((res.cues[i]?.start ?? 0) - (c.startSec * 1000 + 1000))).toBeLessThan(120));
    expect(res.usage.costUsd).toBeCloseTo(0.003, 9);
    expect(res.timeToFirstChunkMs).toBeGreaterThan(0);
    for (const name of ["audio", "plan", "asr-first", "audio-rest", "asr", "cues"]) expect(steps).toContain(name);
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(work)).filter((f) => f.endsWith(".ogg"))).toEqual([]);
  });

  it("a stretch heard before is not sent again: the media after it is heard first, then the media before it", async () => {
    const sent: number[] = [];
    const transcriber: Transcriber = {
      async transcribe(req): Promise<Transcript> {
        sent.push((req.audio as Uint8Array).length);
        return {
          text: "Hello there.",
          language: "en",
          words: [
            { word: "Hello", start: 1, end: 1.4, speaker: 0 },
            { word: "there.", start: 1.5, end: 2, speaker: 0 },
          ],
          segments: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.001, audioSeconds: 60 },
        };
      },
    };
    const work = join(dir, "work-heard");
    const order: number[] = [];
    const heard = { startSec: 80, endSec: 120, language: "en", words: [{ text: "Already", start: 90_000, end: 90_500 }, { text: "heard.", start: 90_600, end: 91_000 }] };
    const res = await transcribeMedia({ mediaPath: fastMedia, transcriber, asrModel: "m", workDir: work, maxChunkSec: 100, heard, onChunk: (c) => order.push(c.chunk.startSec) });
    // 202 s of media, 80-120 s heard before: what is left is 120-202 and 0-80, each one request, the later part first
    expect(res.chunks.map((c) => [Math.round(c.startSec), Math.round(c.endSec)])).toEqual([[120, 202], [0, 80]]);
    expect(sent).toHaveLength(2);
    expect(res.usage.costUsd).toBeCloseTo(0.002, 9);
    // the words of all three parts, in the order of the film; nothing of the two requests lands inside the heard stretch
    expect(res.words.map((w) => w.text)).toEqual(["Hello", "there.", "Already", "heard.", "Hello", "there."]);
    expect(res.words[2]?.start).toBe(90_000);
    expect(Math.abs((res.words[4]?.start ?? 0) - 121_000)).toBeLessThan(150);
    expect(res.language).toBe("en");

    // two stretches (the person watched at 80-120 s, an earlier try had heard 10-40 s): the media right after the first
    // one listed comes first, then the other gaps in order; nothing inside either stretch is sent
    sent.length = 0;
    const earlier = { startSec: 10, endSec: 40, language: "en", words: [{ text: "Earlier.", start: 20_000, end: 20_500 }] };
    const two = await transcribeMedia({ mediaPath: fastMedia, transcriber, asrModel: "m", workDir: work, maxChunkSec: 100, heard: [heard, earlier] });
    expect(two.chunks.map((c) => [Math.round(c.startSec), Math.round(c.endSec)])).toEqual([[120, 202], [0, 10], [40, 80]]);
    expect(sent).toHaveLength(3);
    expect(two.words.map((w) => w.text)).toEqual(["Hello", "there.", "Earlier.", "Hello", "there.", "Already", "heard.", "Hello", "there."]);

    // heard to the very end: only the part before it is sent; heard all of it: nothing is
    sent.length = 0;
    const tail = await transcribeMedia({ mediaPath: fastMedia, transcriber, asrModel: "m", workDir: work, maxChunkSec: 100, heard: { ...heard, startSec: 150, endSec: 202 } });
    expect(tail.chunks.every((c) => c.endSec <= 150.001)).toBe(true);
    expect(tail.chunks[0]?.startSec).toBe(0);
    sent.length = 0;
    const all = await transcribeMedia({ mediaPath: fastMedia, transcriber, asrModel: "m", workDir: work, heard: { ...heard, startSec: 0, endSec: 202 } });
    expect(sent).toHaveLength(0);
    expect(all.words.map((w) => w.text)).toEqual(["Already", "heard."]);
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(work)).filter((f) => f.endsWith(".ogg"))).toEqual([]);
  });

  it("transcribeMedia: plan -> parallel ASR (mock) -> merge -> cues, and cleans up the audio", async () => {
    const seen: { startBytes: number; diarize?: boolean; model: string }[] = [];
    const transcriber: Transcriber = {
      async transcribe(req): Promise<Transcript> {
        const bytes = req.audio as Uint8Array;
        seen.push({ startBytes: bytes.length, diarize: req.diarize, model: req.model });
        return {
          text: "Hello there.",
          language: "en",
          words: [
            { word: "Hello", start: 1, end: 1.4, speaker: 0 },
            { word: "there.", start: 1.5, end: 2, speaker: 0 },
          ],
          segments: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.002, audioSeconds: 30 },
        };
      },
    };
    const work = join(dir, "work3");
    const steps: string[] = [];
    const res = await transcribeMedia({
      mediaPath: longMedia,
      transcriber,
      asrModel: "elevenlabs/scribe-v2",
      workDir: work,
      firstChunkSec: 30,
      onStep: (s) => steps.push(s.name),
    });
    expect(res.chunks.length).toBeGreaterThanOrEqual(2);
    expect(res.chunks[0]?.endSec).toBeGreaterThan(28);
    expect(res.chunks[0]?.endSec).toBeLessThan(30.5); // snapped into the silence
    expect(seen.every((s) => s.startBytes > 1000 && s.diarize === true)).toBe(true);
    expect(res.cues.length).toBe(res.chunks.length); // one "Hello there." per chunk
    expect(res.cues[1]?.start).toBeGreaterThan(res.chunks[0]?.endSec ? res.chunks[0].endSec * 1000 : 0);
    expect(res.usage.costUsd).toBeCloseTo(0.002 * res.chunks.length, 9);
    expect(res.language).toBe("en");
    expect(steps).toEqual(["audio", "plan", "asr", "cues"]);
    // the temporary audio is gone (the folder may remain but holds no .ogg)
    const { readdir } = await import("node:fs/promises");
    const left = (await readdir(work)).filter((f) => f.endsWith(".ogg"));
    expect(left).toEqual([]);
  });
});

describe("the built CLI", () => {
  const cli = fileURLToPath(new URL("../dist/node/cli.js", import.meta.url));
  const fixture = fileURLToPath(new URL("./fixtures/synthetic-talk.en.srt", import.meta.url));

  it.skipIf(!existsSync(cli))("prints help and the version", () => {
    const help = spawnSync("node", [cli, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("subtitly translate");
    expect(help.stdout).toContain("subtitly transcribe");
    expect(spawnSync("node", [cli, "--version"], { encoding: "utf8" }).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it.skipIf(!existsSync(cli))("translate --dry-run plans batches without a key or network", () => {
    const r = spawnSync("node", [cli, "translate", fixture, "--to", "bg", "--dry-run"], { encoding: "utf8", env: { ...process.env, OPENROUTER_API_KEY: "" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Dry run: 301 cues/);
    expect(r.stdout).toMatch(/\d+ batches/);
  });

  it.skipIf(!existsSync(cli))("converts and fixes files offline", async () => {
    const out = join(dir, "converted.vtt");
    const r = spawnSync("node", [cli, "convert", fixture, out], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(await readFile(out, "utf8")).toMatch(/^WEBVTT/);
    const fixed = join(dir, "fixed.srt");
    const f = spawnSync("node", [cli, "fix", fixture, "--lang", "en", "--out", fixed], { encoding: "utf8" });
    expect(f.status).toBe(0);
    expect(parseSrt(await readFile(fixed, "utf8"))).toHaveLength(301);
  });

  it.skipIf(!existsSync(cli))("fails with a clear message and exit code 2 on bad usage", () => {
    const r = spawnSync("node", [cli, "translate"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/needs an input file/);
    expect(spawnSync("node", [cli, "bogus"], { encoding: "utf8" }).status).toBe(2);
  });
});

describe("FileCheckpoint", () => {
  it("keeps JSON records as files, replaces them atomically and ignores unreadable ones", async () => {
    const { FileCheckpoint } = await import("../src/node/checkpoint.js");
    const { mkdtemp, rm, readdir, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const base = await mkdtemp(join(tmpdir(), "subtitly-ckpt-"));
    try {
      const store = new FileCheckpoint(join(base, "nested", "job"));
      expect(await store.load("bible")).toBeUndefined();
      await store.save("bible", { v: 1, sig: "a", bible: { summary: "x" } });
      await store.save("batch-1-120", { v: 1, sig: "b", translations: { "1": "Здравей" } });
      await store.save("early-batch-1-50", { v: 1, sig: "c", translations: {} });
      expect(await store.load("batch-1-120")).toEqual({ v: 1, sig: "b", translations: { "1": "Здравей" } });
      await store.save("bible", { v: 1, sig: "a2", bible: { summary: "y" } });
      expect(((await store.load("bible")) as { sig: string }).sig).toBe("a2");
      expect((await store.list()).sort()).toEqual(["batch-1-120", "bible", "early-batch-1-50"]);
      // no half-written files are left behind
      expect((await readdir(store.dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      // a damaged record is just a record that is not there
      await writeFile(join(store.dir, "bible.json"), "{ half a rec", "utf8");
      expect(await store.load("bible")).toBeUndefined();
      // names are made safe
      await store.save("../../escape", { v: 1 });
      expect((await store.list()).some((n) => n.includes("escape"))).toBe(true);
      expect((await readdir(base)).sort()).toEqual(["nested"]);
      await store.clear();
      expect(await store.list()).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
