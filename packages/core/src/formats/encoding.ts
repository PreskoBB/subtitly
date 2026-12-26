import { CYRILLIC_WORDS, LATIN_WORDS, SCRIPT_WORDS, comparable } from "../langwords.js";

const isAsciiLetter = (b: number): boolean => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

/**
 * Is an old 8-bit file Cyrillic (windows-1251) or Western (windows-1252)? Both keep their letters at 0xC0..0xFF, so how
 * many such bytes there are says nothing. Where they stand does: Cyrillic letters stand next to each other, and the
 * accented letters of French, German or Spanish stand between plain ones. Names in Latin letters and <font> tags in a
 * Cyrillic film change nothing, because they do not touch the Cyrillic words.
 */
function looksCyrillic(bytes: Uint8Array): boolean {
  let together = 0;
  let mixed = 0;
  let high = 0;
  let plain = 0;
  for (let i = 0; i < bytes.length; i++) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] ?? 0;
    if (a >= 0xc0) high += 1;
    else if (isAsciiLetter(a)) plain += 1;
    if (a >= 0xc0 && b >= 0xc0) together += 1;
    else if ((a >= 0xc0 && isAsciiLetter(b)) || (isAsciiLetter(a) && b >= 0xc0)) mixed += 1;
  }
  // only letters that stand alone ("À ..."): the kind there is more of
  return together === mixed ? high > plain : together > mixed;
}

/** The old Windows encodings and the languages saved in them, the most common ones first. */
const PAGES: Array<[label: string, langs: string[]]> = [
  ["windows-1252", ["en", "de", "fr", "es", "it", "pt", "nl", "sv", "da", "no", "fi", "id", "sq", "et", "is"]],
  ["windows-1251", ["bg", "ru", "uk", "sr", "mk"]],
  ["windows-1250", ["pl", "cs", "sk", "hu", "ro", "hr", "sl"]],
  ["windows-1253", ["el"]],
  ["windows-1254", ["tr"]],
  ["windows-1257", ["lt", "lv", "et"]],
  ["windows-1255", ["he"]],
  ["windows-1256", ["ar", "fa"]],
];
const WORDS: Record<string, Set<string>> = Object.fromEntries(Object.entries({ ...LATIN_WORDS, ...CYRILLIC_WORDS, ...SCRIPT_WORDS }).map(([k, v]) => [k, new Set(v.split(" "))]));
/** Enough of a film to know its words. */
const SAMPLE_BYTES = 30_000;
/** Fewer known words than this are chance (real subtitles have 15 to 40 in 100). */
const LEAST_WORDS = 0.05;

/** How much of the text are everyday words of one of these languages, 0..1: near nothing when it was decoded wrongly. */
function readsAs(text: string, langs: readonly string[]): number {
  const words = comparable(text.replace(/<[^<>\n]{0,200}>|\{[^{}\n]{0,200}\}/g, " ")).match(/[\p{L}\p{M}'’]+/gu) ?? [];
  let best = 0;
  for (const lang of langs) {
    let hits = 0;
    for (const w of words) if (WORDS[lang]?.has(w)) hits += 1;
    best = Math.max(best, hits / Math.max(1, words.length));
  }
  return best;
}

/** Encodings with an alphabet of their own: their words cannot come out of another language's bytes. */
const OWN_ALPHABET = new Set(["windows-1251", "windows-1253", "windows-1255", "windows-1256"]);

/**
 * The lines that say something about the encoding: those with a letter outside ASCII. English lines (a file with two
 * languages has as many of them) read the same in every encoding, and only count for the one English belongs to.
 */
function tellingLines(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let from = 0;
  let telling = false;
  for (let i = 0; i <= bytes.length && out.length < SAMPLE_BYTES; i++) {
    const b = bytes[i];
    if (b === undefined || b === 0x0a || b === 0x0d) {
      if (telling) out.push(...bytes.subarray(from, Math.min(i, from + 1000)), 0x0a);
      from = i + 1;
      telling = false;
    } else if (b >= 0x80) telling = true;
  }
  return new Uint8Array(out);
}

/** What is known about a file besides its bytes. Both may be wrong: they only decide when the words do not. */
export interface EncodingHints {
  /** Language the file is said to be in (ISO 639-1). */
  lang?: string;
  /** Encoding the source declares ("CP1250"). */
  encoding?: string;
}

function decodeAs(label: string, bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return undefined; // a name this system does not know
  }
}

/**
 * Decode the bytes of a subtitle file. Handles UTF-8 (with or without BOM) and UTF-16 LE/BE (BOM). Anything else is an
 * old 8-bit file that does not say what it is: it is read in every encoding above, and the one that gives real words of
 * one of its languages is right (Greek bytes read as Cyrillic are letters too, but not words). A few names or a single
 * line may have no such word: then the hints decide, then where the accented letters stand.
 */
export function decodeSubtitleBytes(bytes: Uint8Array, hints: EncodingHints = {}): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    /* not UTF-8 */
  }
  const declared = hints.encoding?.trim().toLowerCase() ?? "";
  const said = /^(utf-?8|ascii|us-ascii|)$/.test(declared) ? undefined : [declared.replace(/^cp-?/, "windows-"), declared].find((l) => decodeAs(l, bytes.subarray(0, 1)) !== undefined);
  const ofLang = PAGES.find(([, langs]) => hints.lang !== undefined && langs.includes(hints.lang))?.[0];
  const byLetters = looksCyrillic(bytes) ? "windows-1251" : "windows-1252";
  let label = said ?? ofLang ?? byLetters;
  let best = LEAST_WORDS;
  // the likely ones first: a tie (German reads the same in two of them) stays with them
  const order = [label, byLetters, ...PAGES.map(([l]) => l)];
  const sample = tellingLines(bytes);
  const pick = (labels: readonly string[]): void => {
    for (const l of new Set(labels)) {
      const langs = PAGES.find(([p]) => p === l)?.[1];
      const score = langs ? readsAs(decodeAs(l, sample) ?? "", langs) : 0;
      if (score > best) {
        best = score;
        label = l;
      }
    }
  };
  // letters that stand together like those of another alphabet: those encodings first, or the English in the same line
  // ("Не знам - I don't know what...") would speak for the Western one
  if (byLetters === "windows-1251") pick(order.filter((l) => OWN_ALPHABET.has(l)));
  if (best === LEAST_WORDS) pick(order);
  return decodeAs(label, bytes) ?? new TextDecoder("utf-8").decode(bytes);
}
