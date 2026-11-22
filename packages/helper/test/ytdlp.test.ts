import { describe, expect, it } from "vitest";
import { dedupeRollingCaptions, planFromMeta, safeFileName } from "../src/ytdlp.js";

describe("planFromMeta", () => {
  it("real subtitles in the target language win over everything", () => {
    expect(planFromMeta({ subtitles: ["en", "bg"], autoCaptions: ["en-orig"], language: "en" }, "bg")).toEqual({ action: "subs", key: "bg", from: "bg" });
  });
  it("matches regional keys (pt-BR for pt)", () => {
    expect(planFromMeta({ subtitles: ["pt-BR"], autoCaptions: [] }, "pt")).toMatchObject({ action: "subs", key: "pt-BR" });
  });
  it("other-language real subtitles are translated, English first", () => {
    expect(planFromMeta({ subtitles: ["de", "en", "fr"], autoCaptions: [] }, "bg")).toEqual({ action: "translate-subs", key: "en", from: "en" });
  });
  it("automatic captions: only the spoken-language track, never YouTube's machine translations", () => {
    expect(planFromMeta({ subtitles: [], autoCaptions: ["bg", "de", "en", "en-orig"], language: "en" }, "bg")).toEqual({ action: "translate-auto", key: "en-orig", from: "en" });
    expect(planFromMeta({ subtitles: [], autoCaptions: ["bg", "en"], language: "en" }, "bg")).toEqual({ action: "translate-auto", key: "en", from: "en" });
  });
  it("automatic captions already in the target language are used directly", () => {
    expect(planFromMeta({ subtitles: [], autoCaptions: ["bg-orig", "en"], language: "bg" }, "bg")).toEqual({ action: "auto", key: "bg-orig", from: "bg" });
  });
  it("machine-translated captions alone (no way to tell the spoken language) mean: listen to the audio", () => {
    expect(planFromMeta({ subtitles: [], autoCaptions: ["bg", "de", "fr"] }, "bg")).toEqual({ action: "audio" });
    expect(planFromMeta({ subtitles: [], autoCaptions: [] }, "bg")).toEqual({ action: "audio" });
  });
  it("ignores live chat 'subtitles'", () => {
    expect(planFromMeta({ subtitles: ["live_chat"], autoCaptions: [] }, "bg")).toEqual({ action: "audio" });
  });
});

describe("dedupeRollingCaptions", () => {
  const c = (id: number, start: number, end: number, text: string) => ({ id, start, end, text });
  it("keeps each rolling line once and drops 10 ms gap cues", () => {
    const out = dedupeRollingCaptions([
      c(1, 0, 2000, "hello and welcome"),
      c(2, 2000, 2010, "hello and welcome"),
      c(3, 2010, 4000, "hello and welcome\nto the show"),
      c(4, 4000, 4010, "to the show"),
      c(5, 4010, 6000, "to the show\nthank you"),
    ]);
    expect(out.map((x) => x.text)).toEqual(["hello and welcome", "to the show", "thank you"]);
    expect(out.map((x) => x.id)).toEqual([1, 2, 3]);
  });
  it("removes overlaps left by the roll-up", () => {
    const out = dedupeRollingCaptions([c(1, 0, 3000, "one"), c(2, 2000, 4000, "two")]);
    expect(out[0]!.end).toBeLessThanOrEqual(out[1]!.start);
  });
});

describe("safeFileName", () => {
  it("removes characters Windows refuses and keeps readable names", () => {
    expect(safeFileName('What? A "film": part 1/2')).toBe("What A film part 1 2");
    expect(safeFileName("   ")).toBe("video");
    expect(safeFileName("Българско заглавие.")).toBe("Българско заглавие");
  });
});

describe("the JavaScript runtime for YouTube", () => {
  it("uses node from the path by default, and the program named by SUBTITLY_JS_RUNTIME (the desktop app itself) when set", async () => {
    const { jsRuntimeArgs, COMMON_ARGS } = await import("../src/ytdlp.js");
    const plain = jsRuntimeArgs({});
    expect(plain.args).toEqual(COMMON_ARGS);
    expect(plain.env).toEqual({});
    const exe = "C:\\Users\\x\\AppData\\Local\\Programs\\Subtitly\\Subtitly.exe";
    const app = jsRuntimeArgs({ SUBTITLY_JS_RUNTIME: exe });
    expect(app.args[app.args.indexOf("--js-runtimes") + 1]).toBe(`node:${exe}`);
    expect(app.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    // the rest of the arguments are untouched
    expect(app.args.filter((a) => !a.startsWith("node:"))).toEqual(COMMON_ARGS.filter((a) => a !== "node"));
  });
});
