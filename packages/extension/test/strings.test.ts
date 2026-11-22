import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { BRAND, LANGUAGES, MACHINE_TRANSLATED, STRINGS, UI_LANGUAGES, languageName, ownName, t, tLang, uiLanguageList } from "../src/strings.js";

const here = dirname(fileURLToPath(import.meta.url));
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();

describe("the extension speaks sixteen languages", () => {
  it("English, Bulgarian (by hand) and fourteen machine-translated ones", () => {
    expect([...UI_LANGUAGES].sort()).toEqual(["bg", "cs", "de", "el", "en", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"]);
    expect([...MACHINE_TRANSLATED].sort()).toEqual(["cs", "de", "el", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"]);
    expect(LANGUAGES).toContain("bg");
    expect(t("en", "popup.video", { n: 2 })).toBe("Video 2");
  });

  for (const code of UI_LANGUAGES as string[]) {
    it(`${code}: exactly English's keys, none empty, the same {placeholders}, the product name kept, no app.name`, () => {
      const table = STRINGS[code] as Record<string, string>;
      const en = STRINGS.en as Record<string, string>;
      expect(Object.keys(table).sort()).toEqual(Object.keys(en).sort());
      for (const k of Object.keys(en)) {
        expect(table[k]?.trim(), `${code} ${k}`).toBeTruthy();
        expect(placeholders(table[k] as string), `${code} ${k}`).toEqual(placeholders(en[k] as string));
        if (en[k]?.includes("Subtitly")) expect(table[k], `${code} ${k} keeps the product name`).toContain("Subtitly");
        for (const name of ["OpenRouter", "VLC"]) if (en[k]?.includes(name)) expect(table[k], `${code} ${k} keeps ${name}`).toContain(name);
      }
      expect(table["app.name"], code).toBeUndefined();
      for (const v of Object.values(table)) expect(v, code).not.toMatch(/Субтитрач|Subtitler|Subtitrach/);
    });
  }

  it("the product name is one constant", () => {
    expect(BRAND).toBe("Subtitly");
  });

  it("the machine-translated files say so at the top, with the model; a note sits next to them", () => {
    for (const code of MACHINE_TRANSLATED as string[]) {
      const head = readFileSync(join(here, "..", "src", "locales", `${code}.js`), "utf8").split("\n").slice(0, 3).join("\n");
      expect(head, code).toMatch(/MACHINE-TRANSLATED/);
      expect(head, code).toMatch(/gemini-3\.8-flash/);
      expect(head, code).toMatch(/Not reviewed by a native speaker/);
    }
    expect(readFileSync(join(here, "..", "src", "locales", "MACHINE-TRANSLATED.txt"), "utf8")).toMatch(/gemini-3\.8-flash/);
  });

  it("the other tables really are in their language (not the English copy)", () => {
    const en = STRINGS.en as Record<string, string>;
    for (const code of MACHINE_TRANSLATED as string[]) {
      const same = Object.keys(en).filter((k) => (STRINGS[code] as Record<string, string>)[k] === en[k] && /[a-z]{4}/i.test(en[k] as string));
      expect(same.length, `${code} is mostly English`).toBeLessThan(25);
    }
    for (const code of ["ru", "uk", "kk"]) expect(STRINGS[code]["popup.make"]).toMatch(/[Ѐ-ӿ]/);
    expect(STRINGS.el["popup.make"]).toMatch(/[Ͱ-Ͽ]/);
  });

  it("the language menu lists English first, then the others by their own names; none is singled out", () => {
    const list = uiLanguageList() as Array<{ code: string; name: string }>;
    expect(list[0]).toEqual({ code: "en", name: "English" });
    expect(list).toHaveLength(16);
    const rest = list.slice(1).map((l) => l.name);
    expect(rest).toEqual([...rest].sort(new Intl.Collator("en").compare));
    expect(list.map((l) => l.name)).toEqual(expect.arrayContaining(["Español", "Deutsch", "Български", "Français", "Қазақ тілі", "Română"]));
    expect(ownName("es")).toBe("Español");
    expect(languageName("de", "es")).toBe("Alemán");
  });

  it("a language name inside a sentence keeps the interface language's case; it is capitalised only standing alone or starting the sentence", () => {
    expect(languageName("en", "bg")).toBe("Английски");
    expect(tLang("bg", "confirm.translateFrom", { lang: "en", price: "€0.10" })).toBe("Преводът на субтитрите от английски струва €0.10.");
    expect(tLang("fr", "ver.hint.translatedFrom", { lang: "en" })).toMatch(/ anglais$/);
    expect(tLang("de", "ver.hint.translatedFrom", { lang: "en" })).toContain("Englisch");
    const kk = tLang("kk", "ver.hint.translatedFrom", { lang: "en" });
    expect(kk.startsWith(languageName("en", "kk"))).toBe(true);
    expect(tLang("en", "confirm.translateFrom", { lang: "de", price: "€0.10" })).toBe("Translating the German subtitles costs €0.10.");
  });

  it("the extension's own language is English until the person picks one, never the browser's", () => {
    const bg = readFileSync(join(here, "..", "src", "background.js"), "utf8");
    expect(bg).toMatch(/const DEFAULTS = \{ uiLang: "en"/);
    // navigator.language is read only to pre-fill the SUBTITLE language
    const uses = [...bg.matchAll(/navigator\.language/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const m of uses) expect(bg.slice(Math.max(0, (m.index ?? 0) - 160), m.index ?? 0)).toMatch(/effectiveLang/);
    for (const f of ["popup.js", "options.js", "strings.js"]) {
      const src = readFileSync(join(here, "..", "src", f), "utf8");
      for (const m of src.matchAll(/navigator\.language/g)) expect(src.slice(Math.max(0, (m.index ?? 0) - 160), m.index ?? 0), f).toMatch(/lang\b/);
    }
  });
});
