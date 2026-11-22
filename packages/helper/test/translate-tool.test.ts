import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module outside the package
import { TARGETS, problemsOf, validateTable } from "../../../tools/translate-locales.mjs";

describe("the machine-translation tool checks what the model returns", () => {
  it("targets: fourteen languages, none right-to-left, Bulgarian (written by hand) and English (the source) not among them", () => {
    expect(Object.keys(TARGETS).sort()).toEqual(["cs", "de", "el", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"]);
    for (const rtl of ["ar", "he", "fa", "ur"]) expect(TARGETS[rtl]).toBeUndefined();
    expect(TARGETS.bg).toBeUndefined();
    expect(TARGETS.en).toBeUndefined();
  });

  it("a {placeholder} that was changed, dropped or translated is caught", () => {
    expect(problemsOf("k", "Translating costs {price}.", "Übersetzen kostet {price}.")).toEqual([]);
    expect(problemsOf("k", "Video {n}", "Video")).toHaveLength(1);
    expect(problemsOf("k", "Video {n}", "Video {zahl}")).toHaveLength(1);
    expect(problemsOf("k", "{a} of {b}", "{b} von {a}")).toEqual([]); // moved is fine
  });

  it("the product name and other products' names must come out unchanged", () => {
    expect(problemsOf("k", "Open Subtitly", "Subtitly öffnen")).toEqual([]);
    expect(problemsOf("k", "Open Subtitly", "Субтитрач")).toContain('lost "Subtitly"');
    expect(problemsOf("k", "Connect OpenRouter", "Свържи OpenRouter")).toEqual([]);
    expect(problemsOf("k", "Add Subtitly to VLC's View menu", "Добавя Subtitly във менюто на плейъра")).toContain('lost "VLC"');
  });

  it("empty answers and right-to-left scripts are refused", () => {
    expect(problemsOf("k", "Close", "")).toEqual(["empty"]);
    expect(problemsOf("k", "Close", "إغلاق")).toContain("right-to-left script");
  });

  it("a whole table: missing keys, extra keys and broken strings are all listed", () => {
    const en = { a: "Hello {n}", b: "Subtitly" };
    expect(validateTable("de", en, { a: "Hallo {n}", b: "Subtitly" })).toEqual([]);
    const errs = validateTable("de", en, { a: "Hallo", c: "x" }) as string[];
    expect(errs.join("\n")).toMatch(/missing b/);
    expect(errs.join("\n")).toMatch(/extra key c/);
    expect(errs.join("\n")).toMatch(/placeholders/);
  });
});
