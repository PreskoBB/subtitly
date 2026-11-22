import { afterEach, describe, expect, it } from "vitest";
import { BRAND, LOCALES, allStringKeys, formatDuration, formatUsd, getLocale, getTable, languageName, normalizeLangCode, resolveLocale, setLocale, t } from "../src/index.js";

afterEach(() => setLocale("en"));

describe("i18n", () => {
  it("defaults to English", () => {
    expect(getLocale()).toBe("en");
    expect(t("action.makeSubtitles")).toBe("Make subtitles");
  });

  it("has every key in every locale, none empty", () => {
    const keys = allStringKeys();
    expect(keys.length).toBeGreaterThan(50);
    for (const locale of LOCALES) {
      const table = getTable(locale);
      for (const k of keys) expect(table[k], `${locale}:${k}`).toBeTruthy();
      expect(Object.keys(table).sort()).toEqual([...keys].sort());
    }
  });

  it("keeps the same {placeholders} in both languages", () => {
    const names = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();
    for (const k of allStringKeys()) expect(names(getTable("bg")[k]), k).toEqual(names(getTable("en")[k]));
  });

  it("bulgarian strings are actually Bulgarian", () => {
    const cyr = /[\u0400-\u04ff]/;
    const keep = new Set(["cli.total"]);
    const english = allStringKeys().filter((k) => !cyr.test(getTable("bg")[k]) && !keep.has(k));
    expect(english).toEqual([]);
    expect(t("action.makeSubtitles", undefined, "bg")).toBe("Направи субтитри");
  });

  it("the product name is a constant, in no table, and never translated", () => {
    expect(BRAND).toBe("Subtitly");
    for (const locale of LOCALES) {
      const table = getTable(locale) as Record<string, string>;
      expect(table["app.name"], locale).toBeUndefined();
      for (const v of Object.values(table)) expect(v, locale).not.toMatch(/Субтитрач|Subtitler|Subtitrach/);
    }
  });

  it("switches locale and interpolates", () => {
    setLocale("bg");
    expect(t("action.searchElsewhere")).toBe("Търси другаде");
    expect(t("msg.saved", { path: "C:\\x.srt" })).toBe("Запазено в C:\\x.srt");
    expect(t("msg.cost", { cost: "$0.12" }, "en")).toBe("Cost: $0.12");
    expect(t("status.progress", { done: 3 })).toContain("{total}"); // unknown params stay visible
  });

  it("resolves locale tags", () => {
    expect(resolveLocale("bg-BG")).toBe("bg");
    expect(resolveLocale("BG")).toBe("bg");
    expect(resolveLocale("en_US")).toBe("en");
    expect(resolveLocale("fr")).toBe("en");
    expect(resolveLocale(undefined)).toBe("en");
  });
});

describe("language helpers and formatting", () => {
  it("normalises language tags", () => {
    expect(normalizeLangCode("eng")).toBe("en");
    expect(normalizeLangCode("bul")).toBe("bg");
    expect(normalizeLangCode("Bulgarian")).toBe("bg");
    expect(normalizeLangCode("pt-BR")).toBe("pt");
    expect(normalizeLangCode("zh_TW")).toBe("zh");
    expect(normalizeLangCode("xx")).toBeUndefined();
    expect(normalizeLangCode(undefined)).toBeUndefined();
    expect(languageName("bg")).toBe("Bulgarian");
    expect(languageName("ES")).toBe("Spanish");
  });

  it("formats durations and costs", () => {
    expect(formatDuration(450)).toBe("450 ms");
    expect(formatDuration(12_340)).toBe("12.3 s");
    expect(formatDuration(125_000)).toBe("2 min 05 s");
    expect(formatUsd(0.0123456)).toBe("$0.0123");
    expect(formatUsd(2.5)).toBe("$2.50");
    expect(formatUsd(undefined)).toBe("n/a");
    expect(formatUsd(0)).toBe("$0");
  });
});
