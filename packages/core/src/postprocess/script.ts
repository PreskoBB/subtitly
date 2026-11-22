// Mixed-script repair for Cyrillic target languages. Models sometimes emit Latin look-alike letters inside a
// Cyrillic word ("Карcer", "Мистър Пink"). Look-alikes are swapped for their Cyrillic twins; words that still
// mix scripts after that are reported so the caller can flag or retry them.

const CYRILLIC_SCRIPT_LANGS = new Set(["bg", "ru", "uk", "be", "mk", "kk", "ky", "tg", "mn"]);

/** Latin letters that look identical to a Cyrillic letter. */
const LOOKALIKE: Record<string, string> = {
  A: "А", B: "В", C: "С", E: "Е", H: "Н", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х", Y: "У",
  a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", y: "у",
};

const CYR = /[Ѐ-ӿ]/;
const LAT = /[A-Za-z]/;
const WORD = /[\p{L}\p{M}]+/gu;

export function usesCyrillicScript(lang?: string): boolean {
  return CYRILLIC_SCRIPT_LANGS.has((lang ?? "").toLowerCase().split(/[-_]/)[0] as string);
}

/** Swap Latin look-alikes inside words that also contain Cyrillic letters. Pure-Latin words are left alone. */
export function fixMixedScript(text: string, lang?: string): string {
  if (!usesCyrillicScript(lang)) return text;
  return text.replace(WORD, (w) => (CYR.test(w) && LAT.test(w) ? w.replace(/[A-Za-z]/g, (ch) => LOOKALIKE[ch] ?? ch) : w));
}

/** Words that still mix Latin and Cyrillic letters (after any repair). */
export function mixedScriptWords(text: string, lang?: string): string[] {
  if (!usesCyrillicScript(lang)) return [];
  return (text.match(WORD) ?? []).filter((w) => CYR.test(w) && LAT.test(w));
}
