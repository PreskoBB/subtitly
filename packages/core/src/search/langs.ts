import { normalizeLangCode } from "../lang.js";

/** ISO 639-1 -> the 3-letter code OpenSubtitles' legacy API uses. */
const OS3: Record<string, string> = {
  en: "eng", bg: "bul", ru: "rus", uk: "ukr", sr: "scc", hr: "hrv", mk: "mac", ro: "rum", el: "ell", tr: "tur",
  de: "ger", fr: "fre", es: "spa", pt: "por", it: "ita", nl: "dut", pl: "pol", cs: "cze", sk: "slo", sl: "slv",
  hu: "hun", sv: "swe", da: "dan", no: "nor", fi: "fin", ja: "jpn", ko: "kor", zh: "chi", ar: "ara", he: "heb",
  hi: "hin", th: "tha", vi: "vie", id: "ind", fa: "per", sq: "alb", lt: "lit", lv: "lav", et: "est",
};

/** The OpenSubtitles 3-letter code for an ISO 639-1 code (falls back to the input). */
export function osLangCode(lang: string): string {
  return OS3[lang] ?? lang;
}

const EXTRA_ALIASES: Record<string, string> = { pob: "pt", pom: "pt", zht: "zh", zhc: "zh", zhe: "zh", scc: "sr", "pt-br": "pt", "pt-pt": "pt" };

/** A source's language tag ("bul", "Bulgarian", "pob") -> ISO 639-1; unknown tags stay as lower-case text. */
export function langFromTag(tag: string | undefined | null): string | undefined {
  if (!tag) return undefined;
  const t = tag.trim().toLowerCase();
  if (!t) return undefined;
  return EXTRA_ALIASES[t] ?? normalizeLangCode(t) ?? t;
}

const COUNTRY_LANG: Record<string, string> = {
  "united states": "en", usa: "en", "united kingdom": "en", uk: "en", canada: "en", australia: "en", "new zealand": "en", ireland: "en",
  france: "fr", belgium: "fr", germany: "de", "west germany": "de", "east germany": "de", austria: "de", switzerland: "de", italy: "it",
  spain: "es", mexico: "es", argentina: "es", colombia: "es", chile: "es", peru: "es", japan: "ja", "south korea": "ko", china: "zh",
  "hong kong": "zh", taiwan: "zh", india: "hi", russia: "ru", "soviet union": "ru", poland: "pl", sweden: "sv", denmark: "da", norway: "no",
  finland: "fi", netherlands: "nl", brazil: "pt", portugal: "pt", turkey: "tr", greece: "el", iran: "fa", israel: "he", "czech republic": "cs",
  czechoslovakia: "cs", hungary: "hu", romania: "ro", bulgaria: "bg", ukraine: "uk", thailand: "th", serbia: "sr", croatia: "hr", vietnam: "vi",
  indonesia: "id", egypt: "ar", "saudi arabia": "ar", lebanon: "ar", morocco: "ar", "united arab emirates": "ar",
};

/** Best guess of the original language from the production countries (a comma-separated list, first country wins). */
export function originalLangFromCountries(countries: string | undefined): string | undefined {
  if (!countries) return undefined;
  for (const c of countries.split(",")) {
    const lang = COUNTRY_LANG[c.trim().toLowerCase()];
    if (lang) return lang;
  }
  return undefined;
}
