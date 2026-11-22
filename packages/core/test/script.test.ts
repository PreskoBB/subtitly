import { describe, expect, it } from "vitest";
import { fixMixedScript, lintCues, mixedScriptWords, postProcessCues } from "../src/postprocess/index.js";

describe("mixed-script repair", () => {
  it("swaps Latin look-alikes inside Cyrillic words", () => {
    expect(fixMixedScript("Кaрcер", "bg")).toBe("Карсер"); // a, c -> а, с
    expect(fixMixedScript("Moсква", "ru")).toBe("Москва"); // M, o -> М, о
    // 'i', 'n', 'k' have no Cyrillic twin: the word stays mixed and gets reported instead
    expect(fixMixedScript("Мистър Пink", "bg")).toBe("Мистър Пink");
    expect(mixedScriptWords("Мистър Пink", "bg")).toEqual(["Пink"]);
  });

  it("leaves pure Latin words and non-Cyrillic targets alone", () => {
    expect(fixMixedScript("Гледах Netflix и BBC", "bg")).toBe("Гледах Netflix и BBC");
    expect(fixMixedScript("Kaрcер", "es")).toBe("Kaрcер");
  });

  it("reports words that stay mixed after repair", () => {
    expect(mixedScriptWords("Карcer, братле!", "bg")).toEqual(["Карcer"]);
    expect(mixedScriptWords(fixMixedScript("Карcer, братле!", "bg"), "bg")).toEqual(["Карсеr"]);
    expect(mixedScriptWords("Гледах Netflix", "bg")).toEqual([]);
  });

  it("is applied by postProcessCues and flagged by lintCues", () => {
    const cues = [{ id: 1, start: 0, end: 2000, text: "Кaрcер, братле!" }];
    const out = postProcessCues(cues, { lang: "bg" });
    expect(out[0]?.text).toBe("Карсер, братле!");
    expect(lintCues(out, { lang: "bg" }).filter((i) => i.kind === "script")).toEqual([]);
    const bad = [{ id: 2, start: 0, end: 2000, text: "Карcer!" }];
    expect(lintCues(bad, { lang: "bg" }).some((i) => i.kind === "script")).toBe(true);
  });
});
