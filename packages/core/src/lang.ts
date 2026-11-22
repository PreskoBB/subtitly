/**
 * Language codes and names. Small on purpose: enough to read language tags
 * from sidecar file names, embedded track metadata and to name languages in
 * prompts. Unknown codes fall through unchanged.
 */

interface LangRow {
  /** ISO 639-1 */
  code: string;
  /** English name */
  name: string;
  /** Other tokens that mean this language (639-2/B, 639-2/T, native names, ...) */
  aliases: string[];
}

const ROWS: LangRow[] = [
  { code: "en", name: "English", aliases: ["eng", "english", "en-us", "en-gb", "enus", "engb"] },
  { code: "bg", name: "Bulgarian", aliases: ["bul", "bulgarian", "български", "bgr"] },
  { code: "ru", name: "Russian", aliases: ["rus", "russian", "русский"] },
  { code: "uk", name: "Ukrainian", aliases: ["ukr", "ukrainian"] },
  { code: "sr", name: "Serbian", aliases: ["srp", "scc", "serbian"] },
  { code: "hr", name: "Croatian", aliases: ["hrv", "scr", "croatian"] },
  { code: "mk", name: "Macedonian", aliases: ["mkd", "mac", "macedonian"] },
  { code: "ro", name: "Romanian", aliases: ["ron", "rum", "romanian"] },
  { code: "el", name: "Greek", aliases: ["ell", "gre", "greek"] },
  { code: "tr", name: "Turkish", aliases: ["tur", "turkish"] },
  { code: "de", name: "German", aliases: ["deu", "ger", "german", "deutsch"] },
  { code: "fr", name: "French", aliases: ["fra", "fre", "french", "français", "francais"] },
  { code: "es", name: "Spanish", aliases: ["spa", "spanish", "español", "espanol", "es-es", "es-la", "es-419"] },
  { code: "pt", name: "Portuguese", aliases: ["por", "portuguese", "pt-br", "pt-pt", "ptbr"] },
  { code: "it", name: "Italian", aliases: ["ita", "italian"] },
  { code: "nl", name: "Dutch", aliases: ["nld", "dut", "dutch"] },
  { code: "pl", name: "Polish", aliases: ["pol", "polish"] },
  { code: "cs", name: "Czech", aliases: ["ces", "cze", "czech"] },
  { code: "sk", name: "Slovak", aliases: ["slk", "slo", "slovak"] },
  { code: "sl", name: "Slovenian", aliases: ["slv", "slovenian"] },
  { code: "hu", name: "Hungarian", aliases: ["hun", "hungarian"] },
  { code: "sv", name: "Swedish", aliases: ["swe", "swedish"] },
  { code: "da", name: "Danish", aliases: ["dan", "danish"] },
  { code: "no", name: "Norwegian", aliases: ["nor", "nob", "nb", "norwegian"] },
  { code: "fi", name: "Finnish", aliases: ["fin", "finnish"] },
  { code: "ja", name: "Japanese", aliases: ["jpn", "japanese"] },
  { code: "ko", name: "Korean", aliases: ["kor", "korean"] },
  { code: "zh", name: "Chinese", aliases: ["zho", "chi", "chinese", "zh-cn", "zh-tw", "zh-hans", "zh-hant", "chs", "cht"] },
  { code: "ar", name: "Arabic", aliases: ["ara", "arabic"] },
  { code: "he", name: "Hebrew", aliases: ["heb", "hebrew", "iw"] },
  { code: "hi", name: "Hindi", aliases: ["hin", "hindi"] },
  { code: "th", name: "Thai", aliases: ["tha", "thai"] },
  { code: "vi", name: "Vietnamese", aliases: ["vie", "vietnamese"] },
  { code: "id", name: "Indonesian", aliases: ["ind", "indonesian"] },
  { code: "fa", name: "Persian", aliases: ["fas", "per", "persian"] },
  { code: "sq", name: "Albanian", aliases: ["sqi", "alb", "albanian"] },
  { code: "lt", name: "Lithuanian", aliases: ["lit", "lithuanian"] },
  { code: "lv", name: "Latvian", aliases: ["lav", "latvian"] },
  { code: "et", name: "Estonian", aliases: ["est", "estonian"] },
];

const BY_TOKEN = new Map<string, LangRow>();
for (const row of ROWS) {
  BY_TOKEN.set(row.code, row);
  BY_TOKEN.set(row.name.toLowerCase(), row);
  for (const a of row.aliases) BY_TOKEN.set(a.toLowerCase(), row);
}

/**
 * Normalise a language tag ("eng", "Bulgarian", "pt-BR", "en_US") to its ISO
 * 639-1 code. Returns undefined when the token is not a language we know.
 */
export function normalizeLangCode(token: string | undefined | null): string | undefined {
  if (!token) return undefined;
  const t = token.trim().toLowerCase().replace(/_/g, "-");
  if (!t) return undefined;
  const direct = BY_TOKEN.get(t);
  if (direct) return direct.code;
  const base = t.split("-")[0];
  if (base) {
    const row = BY_TOKEN.get(base);
    if (row) return row.code;
  }
  return undefined;
}

/** English display name for a language code, e.g. "bg" -> "Bulgarian". Falls back to Intl, then the code. */
export function languageName(code: string): string {
  const norm = normalizeLangCode(code);
  if (norm) {
    const row = BY_TOKEN.get(norm);
    if (row) return row.name;
  }
  try {
    const dn = new Intl.DisplayNames(["en"], { type: "language" });
    const name = dn.of(code);
    if (name && name !== code) return name;
  } catch {
    /* Intl.DisplayNames unavailable or invalid code */
  }
  return code;
}

/** True when the script of this text is one that is written without spaces between words. */
export function usesNoWordSpaces(text: string): boolean {
  return /[぀-ヿ㐀-䶿一-鿿豈-﫿฀-๿]/.test(text);
}
