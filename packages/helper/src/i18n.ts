import { BRAND } from "@subtitly/core";
import bg from "./locales/bg.json" with { type: "json" };
import cs from "./locales/cs.json" with { type: "json" };
import de from "./locales/de.json" with { type: "json" };
import el from "./locales/el.json" with { type: "json" };
import en from "./locales/en.json" with { type: "json" };
import es from "./locales/es.json" with { type: "json" };
import fr from "./locales/fr.json" with { type: "json" };
import it from "./locales/it.json" with { type: "json" };
import kk from "./locales/kk.json" with { type: "json" };
import nl from "./locales/nl.json" with { type: "json" };
import pl from "./locales/pl.json" with { type: "json" };
import pt from "./locales/pt.json" with { type: "json" };
import ro from "./locales/ro.json" with { type: "json" };
import ru from "./locales/ru.json" with { type: "json" };
import tr from "./locales/tr.json" with { type: "json" };
import uk from "./locales/uk.json" with { type: "json" };

/** The product name. It is never translated and is no key in any table: every language shows exactly this. */
export { BRAND };

/** The languages the app can speak. English is the default, always; the others are equals (no "second language"). */
export const UI_LOCALES = ["en", "bg", "cs", "de", "el", "es", "fr", "it", "kk", "nl", "pl", "pt", "ro", "ru", "tr", "uk"] as const;
export type Locale = (typeof UI_LOCALES)[number];
export type HelperKey = keyof typeof en;

/**
 * Tables that were machine-translated (Google Gemini) from the English table and not read by a native speaker.
 * English is the source and Bulgarian was written by hand. The details (model, date) are in locales/MACHINE-TRANSLATED.json.
 */
export const MACHINE_TRANSLATED: readonly Locale[] = UI_LOCALES.filter((l) => l !== "en" && l !== "bg");

const TABLES: Record<Locale, Record<string, string>> = { en, bg, cs, de, el, es, fr, it, kk, nl, pl, pt, ro, ru, tr, uk };

/** Translate a helper string. Falls back to English, then to the key. `{name}` placeholders are filled. */
export function ht(key: string, params?: Record<string, string | number>, locale: Locale = "en"): string {
  const raw = TABLES[locale]?.[key] ?? en[key as HelperKey] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export function stringTable(locale: Locale): Record<string, string> {
  return { ...en, ...(TABLES[locale] ?? en) };
}

export function helperKeys(): string[] {
  return Object.keys(en);
}

export function isLocale(v: unknown): v is Locale {
  return typeof v === "string" && (UI_LOCALES as readonly string[]).includes(v);
}

/** Exposed for tests: the raw table of a language, exactly as stored. */
export function rawTable(locale: Locale): Record<string, string> {
  return TABLES[locale];
}
