import { describe, expect, it } from "vitest";
import { NoKeyError } from "../src/errors.js";
import { fileUriToPath } from "../src/jobs.js";
import { makeCues, makeManager, sidecar, track } from "./helpers.js";

const VIDEO = "C:\\Films\\Movie.mp4";
const run = async (m: ReturnType<typeof makeManager>, req: Parameters<typeof m.jobs.create>[0] = { path: VIDEO }) => {
  const job = m.jobs.create(req);
  await m.jobs.whenIdle();
  return m.jobs.get(job.id)!;
};

describe("job ladder: local file", () => {
  it("rung 1: a sidecar in the target language is used as is, nothing is translated or paid for", async () => {
    const m = makeManager({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await run(m);
    expect(job.state).toBe("done");
    expect(job.route).toBe("existing");
    expect(job.output?.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(job.costUsd).toBe(0);
    expect(job.steps.map((s) => s.state)).toEqual(["done", "skipped", "done", "skipped", "done"]);
    expect(m.log.translate).toHaveLength(0);
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.log.writes).toHaveLength(0);
  });

  it("rung 1b: an embedded text track in the target language is extracted and saved next to the video", async () => {
    const m = makeManager({ tracks: [track(0, "en"), track(1, "bg")] });
    const job = await run(m);
    expect(job.route).toBe("existing");
    expect(job.output?.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(m.log.writes.map((w) => w.path)).toEqual(["C:\\Films\\Movie.bg.srt"]);
    expect(m.log.writes[0]?.text.startsWith("\ufeff1\n")).toBe(true);
    expect(m.log.translate).toHaveLength(0);
  });

  it("rung 3: subtitles in another language are translated, with the original timings, no transcription", async () => {
    const m = makeManager({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")], translateCost: 0.017 });
    const job = await run(m);
    expect(job.route).toBe("translate");
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.log.translate).toEqual([{ from: "en", to: "bg", n: 200, model: "openai/gpt-6-luna" }]);
    expect(job.costUsd).toBeCloseTo(0.017);
    expect(job.costKnown).toBe(true);
    expect(job.output?.besideVideo).toBe(true);
    expect(m.log.writes[0]?.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(job.steps.map((s) => s.state)).toEqual(["done", "skipped", "done", "done", "done"]);
  });

  it("rung 3b: an embedded track in another language is translated", async () => {
    const m = makeManager({ tracks: [track(0, "fr")] });
    const job = await run(m);
    expect(job.route).toBe("translate");
    expect(m.log.translate[0]?.from).toBe("fr");
  });

  it("rung 4: no subtitles at all -> transcribe, then translate, costs add up", async () => {
    const m = makeManager({ transcribeCost: 0.22, translateCost: 0.02 });
    const job = await run(m);
    expect(job.route).toBe("transcribe");
    expect(m.log.transcribe).toEqual([{ path: VIDEO, model: "elevenlabs/scribe-v2" }]);
    expect(m.log.translate).toEqual([{ from: "en", to: "bg", n: 300, model: "openai/gpt-6-luna" }]);
    expect(job.costUsd).toBeCloseTo(0.24);
  });

  it("marks the cost as a lower bound when a provider did not report it", async () => {
    const m = makeManager({ transcribeCost: 0.2, translateCost: undefined });
    const job = await run(m);
    expect(job.costKnown).toBe(false);
    expect(job.costUsd).toBeCloseTo(0.2);
  });

  it("skips translation when the speech is already in the target language", async () => {
    const m = makeManager({ spokenLanguage: "bg" });
    const job = await run(m);
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(0);
    expect(job.steps[3]?.state).toBe("skipped");
  });

  it("ignores a 'forced only' file that is far too short for the film and falls through", async () => {
    const m = makeManager({
      sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")],
      files: { "C:\\Films\\Movie.bg.srt": makeCues(12) },
    });
    const job = await run(m);
    expect(job.route).toBe("transcribe");
  });

  it("same film, same language, same models: the second run is served from the cache for free", async () => {
    const m = makeManager({ transcribeCost: 0.22, translateCost: 0.02 });
    const first = await run(m);
    expect(first.costUsd).toBeCloseTo(0.24);
    const second = await run(m);
    expect(second.route).toBe("cached");
    expect(second.costUsd).toBe(0);
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(1);
  });

  it("a retry after a failed translation reuses the cached transcription (no second ASR bill)", async () => {
    const m = makeManager({ transcribeCost: 0.22 });
    // first run: translation blows up
    const realTranslate = m.deps.translate;
    let fail = true;
    m.deps.translate = async (p) => {
      if (fail) throw new Error("boom");
      return realTranslate(p);
    };
    const first = await run(m);
    expect(first.state).toBe("error");
    fail = false;
    const second = await run(m);
    expect(second.state).toBe("done");
    expect(m.log.transcribe).toHaveLength(1);
    expect(second.costUsd).toBe(0);
  });

  it("'make them again' (force) skips the existing target subtitles and the cache", async () => {
    const m = makeManager({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await run(m, { path: VIDEO, force: true });
    expect(job.route).toBe("transcribe");
  });

  it("falls back to the Subtitly folder when the video's folder is read-only", async () => {
    const m = makeManager({
      sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")],
      writeError: (p) => (p.startsWith("C:\\Films") ? Object.assign(new Error("denied"), { code: "EACCES" }) : undefined),
    });
    const job = await run(m);
    expect(job.state).toBe("done");
    expect(job.output).toMatchObject({ path: "C:\\Subtitly\\Movie.bg.srt", besideVideo: false });
  });

  it("uses the translation model from the settings", async () => {
    const m = makeManager({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] }, {}, { translationModel: "google/gemini-3.8-flash" });
    await run(m);
    expect(m.log.translate[0]?.model).toBe("google/gemini-3.8-flash");
  });

});

describe("job errors are plain", () => {
  it("no OpenRouter key -> noKey with the connect fix", async () => {
    const m = makeManager({ transcribeError: new NoKeyError() });
    const job = await run(m);
    expect(job.state).toBe("error");
    expect(job.error).toEqual({ code: "noKey", fix: "connect" });
  });

  it("a video without audio -> noAudio, before any model is called", async () => {
    const m = makeManager({ hasAudio: false });
    const job = await run(m);
    expect(job.error?.code).toBe("noAudio");
    expect(m.log.transcribe).toHaveLength(0);
  });

  it("a missing file -> fileMissing", async () => {
    const m = makeManager();
    m.deps.fileExists = async () => false;
    expect((await run(m)).error?.code).toBe("fileMissing");
  });

  it("an out-of-credit provider error -> noCredit with the credit fix", async () => {
    const { ProviderError } = await import("@subtitly/core");
    const m = makeManager({ transcribeError: new ProviderError("OpenRouter 402 out of credits", { status: 402 }) });
    const job = await run(m);
    expect(job.error).toMatchObject({ code: "noCredit", fix: "credit" });
  });

  it("an unknown crash is 'generic' with the detail but never a key", async () => {
    const m = makeManager({ transcribeError: new Error("kaput Bearer sk-or-v1-abcdef123456") });
    const job = await run(m);
    expect(job.error?.code).toBe("generic");
    expect(job.error?.detail).not.toContain("abcdef123456");
  });

  it("neither a path nor a link -> noSource", async () => {
    const m = makeManager();
    const job = m.jobs.create({});
    expect(job.state).toBe("error");
    expect(job.error?.code).toBe("noSource");
  });
});

describe("job manager", () => {
  it("returns the running job instead of starting a duplicate for the same film and language", async () => {
    const m = makeManager({ delayMs: 30 });
    const a = m.jobs.create({ path: VIDEO });
    const b = m.jobs.create({ path: VIDEO });
    expect(b.id).toBe(a.id);
    await m.jobs.whenIdle();
    expect(m.jobs.list()).toHaveLength(1);
  });

  it("cancel stops a running job", async () => {
    const m = makeManager({ delayMs: 100 });
    const job = m.jobs.create({ path: VIDEO });
    await new Promise((r) => setTimeout(r, 10));
    expect(m.jobs.cancel(job.id)).toBe(true);
    await m.jobs.whenIdle();
    expect(m.jobs.get(job.id)?.state).toBe("cancelled");
  });

  it("converts VLC file URIs (spaces, Cyrillic, drive letters) into paths", () => {
    expect(fileUriToPath("file:///F:/My%20Films/%D0%A4%D0%B8%D0%BB%D0%BC.mp4")).toBe("F:\\My Films\\Филм.mp4");
    expect(fileUriToPath("file://server/share/a.mkv")).toBe("\\\\server\\share\\a.mkv");
    expect(fileUriToPath("http://x/y.mp4")).toBeUndefined();
  });

  it("creates a job from a VLC uri and remembers the uri for the bridge", async () => {
    const m = makeManager({ sidecars: [sidecar("F:\\My Films\\Movie.bg.srt", "bg")] });
    const job = await run(m, { uri: "file:///F:/My%20Films/Movie.mp4", source: "vlc" });
    expect(job.input.path).toBe("F:\\My Films\\Movie.mp4");
    expect(job.videoUri).toBe("file:///F:/My%20Films/Movie.mp4");
    expect(job.source).toBe("vlc");
  });
});

describe("job ladder: links", () => {
  const link = "https://example.com/watch?v=1";
  it("real subtitles in the target language -> used directly, no model", async () => {
    const m = makeManager({ urlMeta: { subtitles: ["en", "bg"] } });
    const job = await run(m, { url: link });
    expect(job.route).toBe("existing");
    expect(m.log.captions).toEqual(["bg"]);
    expect(m.log.translate).toHaveLength(0);
    expect(job.output?.path).toBe("C:\\Subtitly\\A Talk Part 1.bg.srt");
  });

  it("real subtitles in English -> translate only", async () => {
    const m = makeManager({ urlMeta: { subtitles: ["fr", "en"] } });
    const job = await run(m, { url: link });
    expect(job.route).toBe("translate");
    expect(m.log.captions).toEqual(["en"]);
    expect(m.log.translate[0]?.from).toBe("en");
  });

  it("only automatic captions -> the spoken-language track is translated", async () => {
    const m = makeManager({ urlMeta: { autoCaptions: ["bg", "de", "en", "en-orig"], language: "en" } });
    const job = await run(m, { url: link });
    expect(m.log.captions).toEqual(["en-orig"]);
    expect(job.route).toBe("translate");
  });

  it("no captions at all -> audio is downloaded and transcribed, then cleaned up", async () => {
    const m = makeManager({ transcribeCost: 0.05, translateCost: 0.01 });
    const job = await run(m, { url: link });
    expect(job.route).toBe("transcribe");
    expect(m.log.audio).toBe(1);
    expect(m.log.transcribe).toHaveLength(1);
    expect(job.costUsd).toBeCloseTo(0.06);
  });

  it("rejects things that are not web links", () => {
    const m = makeManager();
    expect(m.jobs.create({ url: "javascript:alert(1)" }).error?.code).toBe("noSource");
    expect(m.jobs.create({ url: "ftp://x/y" }).error?.code).toBe("noSource");
  });
});
