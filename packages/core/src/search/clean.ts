import { CYRILLIC_WORDS, LATIN_WORDS, comparable } from "../langwords.js";
import type { Cue } from "../types.js";

/**
 * Clean-up of a downloaded subtitle: advert and credit lines, optional
 * hearing-impaired tags, and checking the language from the text itself
 * (sources mislabel files a lot).
 */

// ---------------------------------------------------------------- junk lines

/** Subtitle sites by name: such a line is an advertisement wherever it sits, and the whole cue is the message. */
const BRAND_ADS: RegExp[] = [
  /opensubtitles|open[_.-]subtitles|osdb\.link|subscene|addic7ed|podnapisi|subdl\.com|subf2m|subtitlecat/i,
  /subsunacs|sab\.bz|yavka\.net/i,
];

/** What only an advertisement says. "Support us and we'll win this war" is a line of a film. */
const AD_PHRASES: RegExp[] = [
  /\badvertise\s+your\s+(?:product|brand|business|company|service|web\s?site|site)\b|^\W*advertise\s+here\b/i,
  /\bsupport\s+us\s+and\s+become\b|\bbecome\s+(?:a\s+)?vip\s+member\s+to\b|\bbecome\s+vip\s+member\b|\bremove\s+all\s+ads\b|\bplease\s+rate\s+this\s+subtitle/i,
];

const TLDS = "com|net|org|info|biz|tv|io|bz|me|cc|to|ws|mx|am|lt|ru|bg|eu|app|co|xyz|ly|gg|site|online|top|club|link|ai|pro|vip|dev|us|uk|ch|cz|pl|ro|tr|gr|hr|rs|mk|ua|by|kz|fm|ms|ink|live|store|tech|space|fun|win|download|stream|subs?";
const ADDRESS = new RegExp(`(?:https?:\\/\\/|www\\.|\\bt\\.me\\/)\\S+|\\b[a-z0-9][a-z0-9-]{1,30}\\.(?:${TLDS})\\b(?:\\/\\S*)?`, "gi");

/**
 * The web addresses of a line. "He looked at me.To be honest" is a full stop with the space forgotten: an address is
 * not written with a capital after its dot, and a line all in capitals says nothing about "ME.AM".
 */
function addressesIn(line: string): string[] {
  const found = line.match(ADDRESS) ?? [];
  if (!found.length) return [];
  // several words, and no small letter in them
  const shouting = !/\p{Ll}/u.test(line) && line.split(/\s+/).filter((w) => /\p{Lu}/u.test(w)).length > 1;
  return found.filter((a) => {
    if (/^(?:https?:|www\.|t\.me\/)/i.test(a)) return true;
    const [name, end] = [a.slice(0, a.indexOf(".")), a.slice(a.indexOf(".") + 1)];
    if (/^\p{Lu}\p{Ll}/u.test(end) || (/^\p{Lu}/u.test(end) && /\p{Ll}/u.test(name))) return false;
    return !(shouting && /^(?:to|me|am|us|by|pro|top|live|store|fun|win|space|link|club|site|online|co)\b/i.test(end));
  });
}

/** Words around an address that make it an advertisement and not somebody talking about a web page. */
const ABOUT_SUBTITLES = /subtitl|\bsubs?\b|субтитр|(?<!\p{L})превод|untertitel|sous-titres|sottotitoli|legendas|napisy|altyaz/iu;
const AD_START = /^[^\p{L}\p{N}]*(?:visit|download(?:ed)?|stream|join\s+us|sign\s+up|register\s+(?:now|at|on)|(?:play|bet)\s+(?:now|online|at|on)|watch\s+(?:any|free|movies?|films?|series|online|more|full|hd|latest|new|now)|свалено|свали(?:те)?|изтегл|тегли|гледай(?:те)?|посетете|посети)(?![\p{L}\p{N}])/iu;
const AD_WORDS = /\b(?:movies?|films?|series|online|streaming|torrents?|downloads?|sponsored|casino|betting|bonus|telegram|official|web\s?site|e-?mail|contact|enjoy|presented|ripped|encoded|synced|more\s+(?:at|info))\b|филми|сериали|онлайн|безплатно|реклама|сайт/gi;

/** Bookmakers and casinos pay to stand in subtitles; nobody in a film spells out their address. */
const BETTING = /\d+x?bet|(?:^|[.\/])bet\d|(?:mel|most|pari|uni)bet|casino|poker|slots/i;

/**
 * Is a line with a web address in it an advertisement? "I bought it on Amazon.com last week" is not. The address alone,
 * or with a call to visit it, is. At the ends of a file, where the adverts stand, one word of theirs is enough.
 */
function isAddressAd(line: string, addresses: readonly string[], atEdge: boolean): boolean {
  if (addresses.some((a) => BETTING.test(a))) return true;
  let rest = line;
  for (const a of addresses) rest = rest.replace(a, " ");
  if (!/[\p{L}\p{N}]/u.test(rest)) return true;
  if (ABOUT_SUBTITLES.test(rest) || AD_START.test(rest)) return true;
  const hits = (rest.match(AD_WORDS) ?? []).length;
  return hits >= (atEdge ? 1 : 2);
}

/** Does the address on a line of its own finish the sentence of the line before ("It's called" / "Facemash.com.") or start that of the next? */
function insideSentence(before: string | undefined, line: string, after: string | undefined): boolean {
  const opens = before !== undefined && /[\p{L}\p{N},]["'”’]*\s*$/u.test(before) && !ABOUT_SUBTITLES.test(before) && !AD_START.test(before);
  const goesOn = after !== undefined && /^\p{Ll}/u.test(after.trim()) && !ABOUT_SUBTITLES.test(after);
  return (opens && !/^\W*(?:www\.|https?:)/i.test(line)) || goesOn;
}

const LANGUAGE_NAMES = "english|bulgarian|spanish|french|german|italian|portuguese|russian|greek|turkish|romanian|serbian|croatian|polish|czech|dutch|swedish|arabic|hebrew|hindi|korean|japanese|chinese|ukrainian|hungarian|macedonian";
/** A cue that is only a language tag, as some releases put at the end ("[ENGLISH]"). "- English?" is a question. */
const LANG_TAG_LINE = new RegExp(`^(?:[^\\p{L}\\p{N}]*[[({<*=~]\\s*(?:${LANGUAGE_NAMES})\\s*[\\])}>*=~][^\\p{L}\\p{N}]*|\\s*(?:${LANGUAGE_NAMES})\\s*|\\s*-+\\s*(?:${LANGUAGE_NAMES})\\s*-+\\s*)$`, "iu");

// Release groups often type credits with letters from the wrong alphabet (Latin C and p inside a Cyrillic word).
// Patterns are tried on the line as written and on both "all one alphabet" spellings.
const LAT_TO_CYR: Record<string, string> = { a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", y: "у", k: "к", m: "м", t: "т", h: "н", b: "в", A: "А", B: "В", C: "С", E: "Е", H: "Н", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х", Y: "У" };
const CYR_TO_LAT: Record<string, string> = Object.fromEntries(Object.entries(LAT_TO_CYR).map(([l, c]) => [c, l]));
function spellings(line: string): string[] {
  const out = [line];
  if (/\p{Script=Cyrillic}/u.test(line)) out.push(line.replace(/[A-Za-z]/g, (ch) => LAT_TO_CYR[ch] ?? ch));
  if (/\p{Script=Latin}/u.test(line)) out.push(line.replace(/[Ѐ-ӿ]/g, (ch) => CYR_TO_LAT[ch] ?? ch).replace(/[l1](?=[A-Z]{2})|(?<=[A-Z])[l1]/g, "I"));
  return out;
}

/** Words that name the work on subtitles: "Subtitles by", "Synced and corrected by", "Субтитри:". */
const WORK = "subs|subtitles?|subbed|captions?|captioned|closed\\s+captions?|transcribed|transcripts?|resync(?:ed)?|synced|synchroni[sz]ed|encoded|ripped|proofread|qc|subtítulos|subtitulos|untertitel|sous-titres|sottotitoli|legendas|ondertitels|napisy|altyazı|субтитры|субтитри(?:те)?|тайминг";
/** Words a credit shares with everyday speech ("Release Andy!", "Fixed by tomorrow"): only a name after them makes one. */
const MAYBE_WORK =
  "sub|translat(?:ion|ed)|timing|sync|edited|corrected|corrections|created|revised|release|uploaded|fixed|перевод|переклад|превод|превел|преведено|синхрон(?:изация)?|редакция|създадено|подготвени?|" +
  "traduzione|traducción|traduccion|tradução|traducao|traduction|übersetzung|vertaling|çeviri|tłumaczenie|překlad|preklad|prijevod|prevod|traducerea?|μετάφραση|fordította";
const BY = "by|por|von|de|di|a\\s+cura\\s+di|door|от|за";
const NOT_IN_WORD = "(?![\\p{L}\\p{N}])";
/** What may stand before the work: marks, and which subtitles they are ("English subtitles by"). */
const LEAD = `^[^\\p{L}\\p{N}]*(?:(?:${LANGUAGE_NAMES}|eng|original|additional|official|fan|full|subtitles?|български|руски|английски)\\s+)?`;
const CREDIT = new RegExp(`${LEAD}(?:${WORK})(?:\\s*[&:]|\\s+(?:and\\s.*\\sby|${BY})${NOT_IN_WORD})`, "iu");
/** "Edited and synced by", "Fixed & Synced by": two kinds of work in a row. */
const CREDIT_PAIR = new RegExp(`${LEAD}(?:${WORK}|${MAYBE_WORK})(?:\\s*(?:&|,|\\band\\b|\\s[иy]\\s)\\s*(?:and\\s+)?(?:${WORK}|${MAYBE_WORK})${NOT_IN_WORD})+\\s*(?:[:–—-]|(?:${BY})${NOT_IN_WORD}|[^\\p{L}\\p{N}.,!?]*$)`, "iu");
/** One kind of work, and what follows "by" (or "Timing: X", "Subs - X"). */
const MAYBE_CREDIT = new RegExp(`${LEAD}(?:${WORK}|${MAYBE_WORK})(?:(\\s+(?:${BY})(?:\\s*:)?\\s+)|\\s*[:–—-]\\s*)(.+)$`, "iu");
/** What is done by these is no credit: "Fixed by tomorrow", "Created by accident". */
const NOBODY = /^(?:hand|noon|now|then|today|tonight|tomorrow|midnight|morning|dawn|mistake|accident|chance|force|law|default|machine|someone|somebody|anyone|everyone|him|her|me|us|them|you|it|god|nature|man|men|women|people|monks|бога?|ръка|мен|теб|него|нея|нас|вас|тях|утре|днес)$/iu;

/**
 * What stands after "by" in a credit: a name ("John Smith", "bozxphd", "GRP & Friends"), not the rest of a sentence. One
 * word in small letters can be a nickname, but only after "by".
 */
function isName(text: string, afterBy: boolean): boolean {
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  const first = (words[0] ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (words.length === 0 || words.length > 6 || NOBODY.test(first) || /[,?!…]/.test(text)) return false;
  // a full stop ends a sentence, and may end two names
  if (/\.\W*$/.test(text) && words.length !== 2) return false;
  const nameLike = (w: string): boolean => /^[^\p{L}\p{N}]*[\p{Lu}\p{N}]/u.test(w) || /[\d_@]/.test(w);
  if (words.length === 1) return nameLike(words[0] as string) || afterBy;
  return words.every((w) => nameLike(w) || /^(?:and|of|the|и|от|de|von|van)$/iu.test(w));
}

/** A credit line: only removed near the start or end of the file, where credits live. */
function isCredit(line: string): boolean {
  if (CREDIT.test(line) || CREDIT_PAIR.test(line) || LANG_TAG_LINE.test(line)) return true;
  const m = MAYBE_CREDIT.exec(line);
  return !!m && isName((m[2] as string).trim(), m[1] !== undefined);
}

export interface CleanStats {
  /** Lines removed as adverts or credits. */
  junkLines: number;
  /** Lines removed as hearing-impaired tags or speaker labels (when asked). */
  hearingImpairedLines: number;
  /** Cues that became empty and were dropped. */
  droppedCues: number;
}

export interface CleanOptions {
  /** Remove [door creaks], (sighs) and "JOHN:" speaker labels. */
  stripHearingImpaired?: boolean;
  /** How many cues at each end count as "the edges" for credit lines. Default 10. */
  edgeCues?: number;
}

/** The clean-up looks at this much of a line. */
const MAX_LINE = 400;

const SDH_BRACKET = /\[[^\]\n]{1,80}\]|\((?!\s*\d+\s*\))[^)\n]{1,80}\)/g;
const SDH_LABEL = /^(-\s*)?(\p{Lu}[\p{Lu}\p{N} .'\-]{1,24}):\s+/u;

/** Remove advert/credit lines (and optionally hearing-impaired text) from cues. Ids are renumbered from 1. */
export function cleanCues(cues: readonly Cue[], opts: CleanOptions = {}): { cues: Cue[]; stats: CleanStats } {
  const edge = opts.edgeCues ?? 10;
  const stats: CleanStats = { junkLines: 0, hearingImpairedLines: 0, droppedCues: 0 };
  const out: Cue[] = [];
  cues.forEach((cue, idx) => {
    const atEdge = idx < edge || idx >= cues.length - edge;
    let lines = cue.text.split("\n");
    const kept: string[] = [];
    let wholeCue = false;
    // (a line of a film is far shorter; a file made to be slow to read has none longer to work with)
    const plain = lines.map((l) => l.slice(0, MAX_LINE).replace(/<[^<>]+>/g, ""));
    for (const [n, line] of lines.entries()) {
      const forms = spellings(plain[n] as string);
      const brand = forms.some((f) => BRAND_ADS.some((p) => p.test(f)));
      const addresses = addressesIn(plain[n] as string);
      // the words of an advert may stand on the line above its address ("Tired of searching for subtitles?")
      const advert = addresses.length > 0 && isAddressAd(atEdge ? plain.slice(0, 6).join(" ") : (plain[n] as string), addresses, atEdge) && !insideSentence(plain[n - 1], plain[n] as string, plain[n + 1]);
      const ad = brand || advert || forms.some((f) => AD_PHRASES.some((p) => p.test(f)));
      const credit = atEdge && forms.some(isCredit);
      if (ad || credit) {
        stats.junkLines += 1;
        // At the start and end of a file an ad or credit cue is all ad or credit, including the line under it ("Subtitles by" / "SDI Media").
        // An advertisement anywhere is one message over its lines: the OpenSubtitles browser-extension ad at 1:42 is two lines, one of
        // them "Watch any video online with Open-SUBTITLES" with nothing a pattern could stop at but the brand's own spelling.
        if (atEdge || brand) wholeCue = true;
        continue;
      }
      kept.push(line);
    }
    if (wholeCue) {
      stats.junkLines += kept.length;
      stats.droppedCues += 1;
      return;
    }
    lines = kept;
    if (opts.stripHearingImpaired) {
      const next: string[] = [];
      for (const line of lines) {
        if (/^[\s♪♫#*-]*$/.test(line)) {
          next.push(line);
          continue;
        }
        let l = line.replace(SDH_BRACKET, "").replace(SDH_LABEL, (_m, dash: string | undefined) => dash ?? "");
        l = l.replace(/^(<[ibu]>)?\s+/i, "$1").replace(/\s{2,}/g, " ").trim();
        if (l !== line.trim()) stats.hearingImpairedLines += 1;
        if (/^(<\/?[ibu]>|\s|-|♪|♫)*$/i.test(l) && !/[♪♫]/.test(l)) continue;
        next.push(l);
      }
      lines = next;
    }
    const text = lines.join("\n").trim();
    if (!text) {
      stats.droppedCues += 1;
      return;
    }
    out.push({ ...cue, text });
  });
  return { cues: out.map((c, i) => ({ ...c, id: i + 1 })), stats };
}

// ----------------------------------------------------------- language check

export interface LangGuess {
  lang: string;
  /** 0..1, how far the best language is ahead of the second. */
  confidence: number;
  scores: Record<string, number>;
}

const STOP_SETS: Record<string, Set<string>> = Object.fromEntries(Object.entries({ ...LATIN_WORDS, ...CYRILLIC_WORDS }).map(([k, v]) => [k, new Set(v.split(" "))]));

/**
 * Words that tell the neighbouring Cyrillic languages apart (the general lists above share too many words between
 * Bulgarian, Serbian and Macedonian). A hit counts double.
 */
const DISTINCT: Record<string, string> = {
  bg: "какво това няма съм ще защо тук вече трябва нали ами къде когато който която защото искам ето благодаря наистина никога винаги всичко нещо хайде още също имам имаш бях беше",
  sr: "шта ово није нисам сам ћу ћеш ће хоћу ево тамо овде зашто када сада треба могу молим хвала јесам јеси ништа нешто још био била било у нема",
  mk: "што ова сум ќе дали зошто каде кога сега можам јас тој таа тие тоа дека кој која многу веќе тука нема ние вие",
  ru: "что это нет его её был была было просто уже тебя меня очень сейчас потому когда почему здесь только",
  uk: "що це він вона ми ви мене тебе його був була було тільки вже дуже зараз тому коли чому тут",
};
const DISTINCT_SETS: Record<string, Set<string>> = Object.fromEntries(Object.entries(DISTINCT).map(([k, v]) => [k, new Set(v.split(" "))]));

/**
 * Letters that point at one language of a Cyrillic or Latin family.
 * Serbian: ђ ћ џ љ њ ј. Macedonian: ѓ ќ ѕ љ њ џ ј. Russian: ы э ё. Ukrainian: і ї є ґ. Bulgarian: none of those, but ъ is
 * everywhere and ѝ is used. The letters only one of two close languages has weigh most.
 */
const MARKERS: Array<[RegExp, Record<string, number>]> = [
  [/[ыэё]/g, { ru: 1.5 }],
  [/[іїєґ]/g, { uk: 2 }],
  [/[ђћ]/g, { sr: 3 }],
  [/[ѓќѕ]/g, { mk: 3 }],
  [/[јљњџ]/g, { sr: 1, mk: 1 }],
  [/ѝ/g, { bg: 3 }],
  [/ъ/g, { bg: 1.5 }],
  [/ß/g, { de: 2 }],
  [/[ñ¿¡]/g, { es: 2 }],
  [/ã/g, { pt: 2 }],
  [/õ/g, { pt: 2, et: 2 }],
  [/[ăț]/g, { ro: 2 }],
  [/[łżśćź]/g, { pl: 2 }],
  [/[řěů]/g, { cs: 2 }],
  [/[őű]/g, { hu: 2 }],
  [/[ığş]/g, { tr: 2 }],
  [/ø/g, { da: 1, no: 1 }],
  [/[äö]/g, { sv: 0.5, fi: 1, de: 0.5, et: 1 }],
  [/ü/g, { et: 0.5, de: 0.5, tr: 0.5 }],
  [/[ėįųū]/g, { lt: 2 }],
  [/[āēīļņķģ]/g, { lv: 2 }],
  [/[ơưđạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/g, { vi: 2 }],
];

const CYRILLIC = new Set(Object.keys(CYRILLIC_WORDS));

/** Every language detectLanguage can name. */
const DETECTED = new Set([...Object.keys(LATIN_WORDS), ...CYRILLIC, "el", "ar", "fa", "ur", "ku", "he", "ko", "th", "hi", "ja", "zh"]);

/** Labels for what the word lists cannot tell apart, and what a person who asked for one can read in the other. */
const SAME_TO_READ: string[][] = [
  ["hr", "sr", "bs"],
  ["id", "ms"],
];

/**
 * Does the language measured from the text agree with the one the source claimed? A different language is rejected.
 * Only a near tie is let through (below 0.25 for Latin languages, which share many short words; below 0.1 for the
 * Cyrillic ones, where letters and word lists separate a Bulgarian file from a Serbian one clearly). A label we have no
 * words for (Catalan, Icelandic) cannot be checked against its own language: then only a text that is plainly in
 * another one is rejected.
 */
export function languageAgrees(label: string | undefined, detected: LangGuess | undefined): boolean {
  if (!label || !detected || detected.lang === label) return true;
  if (SAME_TO_READ.some((g) => g.includes(label) && g.includes(detected.lang))) return true;
  if (!DETECTED.has(label)) return !(detected.confidence >= 0.5 && (detected.scores[detected.lang] ?? 0) >= 0.3);
  // (a near tie with the label itself: Danish and Norwegian are nearly even, and neither of them is English)
  const best = detected.scores[detected.lang] ?? 0;
  const behind = best > 0 ? (best - (detected.scores[label] ?? 0)) / best : 1;
  return behind < (CYRILLIC.has(detected.lang) && CYRILLIC.has(label) ? 0.1 : 0.25);
}

/**
 * Languages in Arabic script, by the letters that Arabic itself does not have, as a share of all letters. Urdu and Kurdish
 * come first: they use the Persian letters too. The Persian forms of ye and kaf say nothing: older Persian files have the
 * Arabic ones, and Arabic typed on a Persian keyboard has the Persian ones. (Found and measured by alirexha, #21.)
 */
const ARABIC_SCRIPT: Array<[RegExp, number, string]> = [
  [/[ٹڈڑںے]/g, 0.02, "ur"],
  [/[ڕڵۆێ]/g, 0.01, "ku"],
  [/[پچژگ]/g, 0.005, "fa"],
];

function arabicScriptLanguage(sample: string, letters: number): string {
  return ARABIC_SCRIPT.find(([re, share]) => (sample.match(re) ?? []).length / Math.max(1, letters) > share)?.[2] ?? "ar";
}

/** Guess the language of subtitle text. Undefined when there is too little text to say. */
export function detectLanguage(text: string): LangGuess | undefined {
  const sample = comparable(text.slice(0, 60000));
  const letters = [...sample.matchAll(/\p{L}/gu)].length;
  if (letters < 120) return undefined;
  const count = (re: RegExp): number => (sample.match(re) ?? []).length;
  const cyr = count(/\p{Script=Cyrillic}/gu);
  const lat = count(/\p{Script=Latin}/gu);
  const total = Math.max(1, letters);
  if (cyr / total < 0.3 && lat / total < 0.3) {
    const non: Array<[RegExp, string]> = [
      [/\p{Script=Greek}/gu, "el"], [/\p{Script=Arabic}/gu, "ar"], [/\p{Script=Hebrew}/gu, "he"], [/\p{Script=Hangul}/gu, "ko"],
      [/\p{Script=Thai}/gu, "th"], [/\p{Script=Devanagari}/gu, "hi"], [/[\p{Script=Hiragana}\p{Script=Katakana}]/gu, "ja"], [/\p{Script=Han}/gu, "zh"],
    ];
    let best: [string, number] = ["", 0];
    for (const [re, code] of non) {
      const c = count(re);
      if (c > best[1]) best = [code, c];
    }
    if (best[0] === "ar") best[0] = arabicScriptLanguage(sample, best[1]);
    if (best[1] / total > 0.3) return { lang: best[0], confidence: Math.min(1, best[1] / total), scores: { [best[0]]: best[1] / total } };
    return undefined;
  }
  const family = Object.keys(cyr >= lat ? CYRILLIC_WORDS : LATIN_WORDS);
  const words = sample.match(/[\p{L}'’]+/gu) ?? [];
  const nWords = Math.max(1, words.length);
  const scores: Record<string, number> = {};
  for (const lang of family) {
    const set = STOP_SETS[lang]!;
    const distinct = DISTINCT_SETS[lang];
    let hits = 0;
    for (const w of words) {
      const word = w.replace(/’/g, "'");
      if (set.has(word)) hits += 1;
      if (distinct?.has(word)) hits += 2;
    }
    scores[lang] = hits / nWords;
  }
  for (const [re, add] of MARKERS) {
    const c = count(re) / total;
    for (const [lang, w] of Object.entries(add)) if (lang in scores) scores[lang]! += c * w * 4;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const best = ranked[0]!;
  const second: [string, number] = ranked[1] ?? ["", 0];
  if (best[1] < 0.04) return undefined;
  return { lang: best[0], confidence: Math.min(1, (best[1] - second[1]) / best[1]), scores };
}
