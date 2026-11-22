import { describe, expect, it } from "vitest";
import { buildLadder, isPlausibleSubtitle } from "../src/ladder.js";
import { makeCues, sidecar, track } from "./helpers.js";

const actions = (r: ReturnType<typeof buildLadder>): string[] => r.map((x) => x.action);

describe("buildLadder", () => {
  it("ends with transcribe and nothing else when there is nothing to reuse", () => {
    expect(actions(buildLadder({ targetLang: "bg", sidecars: [], tracks: [] }))).toEqual(["transcribe"]);
  });

  it("puts target-language sidecar first, then embedded target, then translation sources, then transcribe", () => {
    const r = buildLadder({
      targetLang: "bg",
      sidecars: [sidecar("a.en.srt", "en"), sidecar("a.bg.srt", "bg")],
      tracks: [track(0, "en"), track(1, "bg")],
    });
    expect(actions(r)).toEqual(["use-sidecar", "use-embedded", "translate-sidecar", "translate-embedded", "transcribe"]);
  });

  it("prefers English as the translation source, and a sidecar over an embedded track of the same language", () => {
    const r = buildLadder({
      targetLang: "bg",
      sidecars: [sidecar("a.de.srt", "de"), sidecar("a.en.srt", "en")],
      tracks: [track(0, "fr"), track(1, "en")],
    });
    expect(actions(r)).toEqual(["translate-sidecar", "translate-embedded", "translate-sidecar", "translate-embedded", "transcribe"]);
    const froms = r.filter((x) => x.action.startsWith("translate")).map((x) => (x as { from?: string }).from);
    expect(froms).toEqual(["en", "en", "de", "fr"]);
  });

  it("skips forced files and bitmap tracks, and sorts hearing-impaired variants after plain ones", () => {
    const r = buildLadder({
      targetLang: "bg",
      sidecars: [sidecar("a.bg.forced.srt", "bg", { forced: true }), sidecar("a.en.sdh.srt", "en", { sdh: true }), sidecar("a.en.srt", "en")],
      tracks: [track(0, "bg", { textBased: false, codec: "hdmv_pgs_subtitle" }), track(1, "en", { forced: true })],
    });
    expect(r.map((x) => (x.action === "translate-sidecar" ? x.sidecar.path : x.action))).toEqual(["a.en.srt", "a.en.sdh.srt", "transcribe"]);
  });

  it("with force, ignores existing target-language subtitles", () => {
    const r = buildLadder({ targetLang: "bg", force: true, sidecars: [sidecar("a.bg.srt", "bg")], tracks: [track(0, "bg")] });
    expect(actions(r)).toEqual(["transcribe"]);
  });

  it("lets a sidecar with an unknown language be a translation source, after known ones", () => {
    const r = buildLadder({ targetLang: "bg", sidecars: [sidecar("a.srt", undefined), sidecar("a.es.srt", "es")], tracks: [] });
    expect(r.map((x) => (x.action === "translate-sidecar" ? x.sidecar.path : x.action))).toEqual(["a.es.srt", "a.srt", "transcribe"]);
  });
});

describe("isPlausibleSubtitle", () => {
  it("rejects tiny files and sparse 'forced' tracks on long films", () => {
    expect(isPlausibleSubtitle(makeCues(2), 100)).toBe(false);
    expect(isPlausibleSubtitle(makeCues(25), 7200)).toBe(false);
  });
  it("accepts normal subtitles and short clips with a few lines", () => {
    expect(isPlausibleSubtitle(makeCues(900), 7200)).toBe(true);
    expect(isPlausibleSubtitle(makeCues(5), 120)).toBe(true);
  });
});
