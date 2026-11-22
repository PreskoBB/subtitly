import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MACHINE_TRANSLATED, UI_LOCALES, helperKeys, isLocale, rawTable } from "../src/i18n.js";
import { SettingsStore, defaultSettings, sanitizeSettings } from "../src/settings.js";

const placeholders = (s: string): string => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

describe("the app speaks sixteen languages", () => {
  it("English plus Bulgarian plus fourteen machine-translated ones", () => {
    expect([...UI_LOCALES].sort()).toEqual(["bg", "cs", "de", "el", "en", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"]);
    expect([...MACHINE_TRANSLATED].sort()).toEqual(["cs", "de", "el", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"]);
    expect(isLocale("kk")).toBe(true);
    expect(isLocale("ar")).toBe(false); // no right-to-left language yet
  });

  for (const code of UI_LOCALES) {
    it(`${code}: the same keys as English, none empty, the same {placeholders}, the product name kept`, () => {
      const en = rawTable("en");
      const t = rawTable(code);
      expect(Object.keys(t).sort()).toEqual(Object.keys(en).sort());
      for (const k of helperKeys()) {
        expect(t[k]?.trim(), `${code} ${k}`).toBeTruthy();
        expect(placeholders(t[k] as string), `${code} ${k}`).toBe(placeholders(en[k] as string));
        if (en[k]?.includes("Subtitly")) expect(t[k], `${code} ${k} must keep "Subtitly"`).toContain("Subtitly");
        for (const name of ["OpenRouter", "VLC", "yt-dlp", "ffmpeg"]) if (en[k]?.includes(name)) expect(t[k], `${code} ${k} must keep "${name}"`).toContain(name);
      }
      // the product name is no key and no language writes it differently
      expect(t["app.name"]).toBeUndefined();
      for (const v of Object.values(t)) expect(v).not.toMatch(/Субтитрач|Subtitler|Subtitrach/);
    });
  }

  it("the machine-translated tables are marked as such, with the model and the date", () => {
    const note = JSON.parse(readFileSync(join(__dirname, "..", "src", "locales", "MACHINE-TRANSLATED.json"), "utf8")) as { status: string; model: string; date: string; languages: string[] };
    expect(note.status).toMatch(/machine-translated/);
    expect(note.model).toBe("gemini-3.8-flash");
    expect(note.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...note.languages].sort()).toEqual([...MACHINE_TRANSLATED].sort());
  });

  it("the other tables really are in their language (not the English copy)", () => {
    const en = rawTable("en");
    const same = (code: (typeof UI_LOCALES)[number]): number => helperKeys().filter((k) => rawTable(code)[k] === en[k] && /[a-z]{4}/i.test(en[k] as string)).length;
    for (const code of MACHINE_TRANSLATED) expect(same(code), `${code} is mostly English`).toBeLessThan(40);
    expect(rawTable("ru")["nav.settings"]).toMatch(/[Ѐ-ӿ]/);
    expect(rawTable("uk")["nav.settings"]).toMatch(/[Ѐ-ӿ]/);
    expect(rawTable("kk")["nav.settings"]).toMatch(/[Ѐ-ӿ]/);
    expect(rawTable("el")["nav.settings"]).toMatch(/[Ͱ-Ͽ]/);
  });
});

describe("the interface language is English until the person picks one", () => {
  it("whatever Windows speaks, the default interface is English and only the SUBTITLE language follows Windows", () => {
    const before = process.env.SUBTITLY_SYSTEM_LANG;
    try {
      for (const sys of ["bg-BG", "de-DE", "kk", "ru"]) {
        process.env.SUBTITLY_SYSTEM_LANG = sys;
        const d = defaultSettings();
        expect(d.uiLang).toBe("en");
        expect(d.uiLangChosen).toBe(false);
        expect(d.subtitleLang).toBe(sys.slice(0, 2).toLowerCase());
      }
    } finally {
      if (before === undefined) delete process.env.SUBTITLY_SYSTEM_LANG;
      else process.env.SUBTITLY_SYSTEM_LANG = before;
    }
  });

  it("an older settings file (its Bulgarian was filled in from Windows, never chosen) goes back to English; a chosen language stays", async () => {
    const dir = await mkdtemp(join(tmpdir(), "subtitly-i18n-"));
    try {
      await writeFile(join(dir, "settings.json"), JSON.stringify({ uiLang: "bg", subtitleLang: "bg", setupDone: true }));
      const s = new SettingsStore(dir);
      expect((await s.load()).uiLang).toBe("en");
      expect(s.get()).toMatchObject({ subtitleLang: "bg", setupDone: true }); // nothing else is touched

      await s.updateFromWindow({ uiLang: "es" });
      expect(s.get()).toMatchObject({ uiLang: "es", uiLangChosen: true });
      const again = new SettingsStore(dir);
      expect((await again.load()).uiLang).toBe("es");
      await again.updateFromWindow({ uiLang: "xx" }); // not a language of the app: ignored
      expect(again.get().uiLang).toBe("es");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(sanitizeSettings({ uiLang: "kk" }, defaultSettings()).uiLang).toBe("kk");
  });

  it("the page of the app has the language menu: English first, then the others by their own name", () => {
    const html = readFileSync(join(__dirname, "..", "ui", "app.js"), "utf8");
    expect(html).toContain("uiLanguageList");
    expect(html).toMatch(/\[\{ c: "en", n: ownName\("en"\) \}, \.\.\.others\]/);
    expect(html).not.toMatch(/app\.name/);
    expect(existsSync(join(__dirname, "..", "ui", "offer.html"))).toBe(true);
  });
});
