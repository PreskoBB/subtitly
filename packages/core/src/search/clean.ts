import type { Cue } from "../types.js";

/**
 * Clean-up of a downloaded subtitle: advert and credit lines, optional
 * hearing-impaired tags, and checking the language from the text itself
 * (sources mislabel files a lot).
 */

// ---------------------------------------------------------------- junk lines

/** Lines that are adverts or site tags wherever they sit in the file. */
const AD_PATTERNS: RegExp[] = [
  /opensubtitles|open[_.-]subtitles|osdb\.link|subscene|addic7ed|podnapisi|subdl\.com|subf2m|subtitlecat/i,
  /subsunacs|sab\.bz|yavka\.net/i,
  /advertis(e|ing)\s+(your|here)/i,
  /(become|be)\s+(a\s+)?vip\s+member|support\s+us\s+and|remove\s+all\s+ads|please\s+rate\s+this\s+subtitle/i,
  /downloaded\s+from|свалено\s+от|тегли\s+от/i,
  /(?:www\.|https?:\/\/)\S+/i,
  /\b[a-z0-9][a-z0-9-]{1,30}\.(?:com|net|org|info|biz|tv|io|bz|me|cc|to|ws|mx|am|lt|ru|bg|eu|app|co|xyz|ly|gg|site|online|top|club|link|ai|pro|vip|dev|us|uk|ch|cz|pl|ro|tr|gr|hr|rs|mk|ua|by|kz|fm|ms|ink|live|store|tech|space|fun|win|download|stream|subs?)\b/i,
];

/** An advertisement of a subtitle site by name: wherever it sits, the whole cue is the message (a plain web address on one line of a cue says nothing about its other line). */
const BRAND_ADS = AD_PATTERNS.slice(0, 2);

/** A line that is only a language tag, as some releases put at the end ("[ENGLISH]"). */
const LANG_TAG_LINE = /^\W*\[?\s*(?:english|bulgarian|spanish|french|german|italian|portuguese|russian|greek|turkish|romanian|serbian|croatian|polish|czech|dutch|swedish|arabic|hebrew|hindi|korean|japanese|chinese|ukrainian|hungarian|macedonian)\s*\]?\W*$/i;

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

/** Credit lines ("Subtitles by X"): only removed near the start or end of the file, where credits live. */
const CREDIT_PATTERNS: RegExp[] = [
  /^\W*(?:sub(?:title)?s?|captions?|closed\s+captions?|translation|translated|timing|sync(?:ed|hronized|hronised)?|resync(?:ed)?|edited|encoded|ripped|corrected|created|transcribed|transcript|proofread|revised|qc|release|uploaded|fixed)\s*(?:&|and|by|from|:|-|—)/i,
  /^\W*(?:subtítulos|subtitulos|untertitel|sous-titres|sottotitoli|legendas|ondertitels|napisy|altyazı|субтитры|перевод|переклад)\s*(?:por|von|de|di|door|by|:|-|—|от)/i,
  /^\W*(?:субтитри(?:те)?|превод|превел|преведено|тайминг|синхрон(?:изация)?|редакция|създадено|подготвени?)\s*(?:от|за|:|-|—)/i,
  /\b(?:sync(?:ed)?\s*(?:&|and)\s*corrected|resynced?\s+by|ripped\s+by|encoded\s+by|subbed\s+by|translated\s+by|transcribed\s+by)\b/i,
];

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
    for (const line of lines) {
      const forms = spellings(line.replace(/<[^>]+>/g, ""));
      const ad = forms.some((f) => AD_PATTERNS.some((p) => p.test(f)));
      const credit = atEdge && forms.some((f) => CREDIT_PATTERNS.some((p) => p.test(f)) || LANG_TAG_LINE.test(f));
      if (ad || credit) {
        stats.junkLines += 1;
        // At the start and end of a file an ad or credit cue is all ad or credit, including the line under it ("Subtitles by" / "SDI Media").
        // An advertisement anywhere is one message over its lines: the OpenSubtitles browser-extension ad at 1:42 is two lines, one of
        // them "Watch any video online with Open-SUBTITLES" with nothing a pattern could stop at but the brand's own spelling.
        if (atEdge || forms.some((f) => BRAND_ADS.some((p) => p.test(f)))) wholeCue = true;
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

const STOP: Record<string, string> = {
  en: "the and you that for with this have not are was but what they his her she him will just from your all can there out about would know get like don't it's i'm",
  de: "und der die das ist nicht ich sie ein eine es mit auf den dem zu für was wir aber auch noch wie ja nein hier mich dich",
  fr: "le la les des est une pas que vous je tu il elle nous dans pour qui sur avec ce mais pas c'est j'ai qu'il être très oui non",
  es: "el la los las que de en un una no es por con para su se lo como pero más yo tú está qué muy sí bien aquí",
  it: "il lo la gli che di un una non è per con sono mi ti ho hai ma come più anche questo quello sì siamo cosa",
  pt: "o os as que de em um uma não é por com para se eu você está mas como mais muito sim bem aqui isso nós também",
  nl: "de het een en van dat ik je niet is op te zijn met voor maar er ook nog wat dit hij ze wij u ja nee",
  ro: "și de la în cu nu este pe să un o că mai dar ce eu tu el ea noi sunt am ai pentru dacă acum da",
  pl: "nie się to jest że na w i z do co jak ale tak ja ty on ona mnie tylko przez dla już czy go mi",
  cs: "se je na to že ne a v s o z do já ty on ona jak ale tak jsem jsi byl jen už co nebo",
  sk: "sa je na to že nie a v s o z do ja ty on ona ako ale tak som si bol len už čo alebo",
  hr: "je se na da ne ja ti on ona mi smo su sam si što kako ali samo već ovo to za od",
  sl: "je se na da ne jaz ti on ona mi smo so sem si kaj kako ampak samo že to za od",
  hu: "a az és nem hogy egy is ez van meg de én te ő mi csak már vagy mit ki igen",
  tr: "bir bu ve ne için ben sen o biz var yok değil çok da de mi evet hayır ama ile gibi daha",
  sv: "och det att i en är som på av för med inte jag du han hon vi den har ett men så vad",
  da: "og det at i en er som på af for med ikke jeg du han hun vi den har et men så hvad",
  no: "og det at i en er som på av for med ikke jeg du han hun vi den har et men så hva",
  fi: "ja on ei että se hän minä sinä me te he mutta kun niin kuin tai oli olen ole mitä",
  id: "yang dan di itu ini dengan untuk tidak dari dia saya kamu kita ada apa akan ke juga",
  vi: "tôi không có là bạn đã ấy một anh của đó đi người ta làm cô này được sẽ đang gì nói với trong biết muốn và",
  et: "on ma ei sa ta kas see et kui oma oli ja me olen mu mul minu ole mulle pole väga mida ära mis kõik miks kes siin tema",
  lt: "aš yra jis ar tu kad ji tai man mano į ir ką su mes buvo labai kaip iš tau tavo esu ne kas čia kur už bet tik apie taip",
  lv: "ir es man tas ka vai to viņš tu un bija ar par kā esmu nav no ko viņa tā uz kas mēs ļoti tev lai jūs tik bet daudz",
  sq: "të e nuk në është i një do më me për unë që po shumë jam se kam ajo ka mund ju dhe ai ti ishte mirë nga duhet si kjo pse",
  bg: "да не се че на съм ще това какво той тя аз ти мога има няма беше си ми го ги ни ви със от за но като вече",
  ru: "что это как он она мы вы ты меня тебя нет его её был была было просто уже все не на в и я с то но",
  uk: "що це як він вона ми ви ти мене тебе ні його але був була було тільки вже все не на в і я з то",
  sr: "је се на да не ја ти он она ми смо су сам си шта како али само већ ово то за од",
  mk: "е се на да не јас ти тој таа ние сме се сум си што како но само веќе ова тоа за од",
};
const STOP_SETS: Record<string, Set<string>> = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(" "))]));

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
  [/[ãõ]/g, { pt: 2 }],
  [/[ăț]/g, { ro: 2 }],
  [/[łżśćź]/g, { pl: 2 }],
  [/[řěů]/g, { cs: 2 }],
  [/[őű]/g, { hu: 2 }],
  [/[ığş]/g, { tr: 2 }],
  [/ø/g, { da: 1, no: 1 }],
  [/[äö]/g, { sv: 0.5, fi: 1, de: 0.5, et: 0.5 }],
  [/[ơưạ-ỹ]/g, { vi: 1 }],
  [/[ėįų]/g, { lt: 2 }],
  [/[āēīģķļņ]/g, { lv: 2 }],
  [/ë/g, { sq: 1 }],
];

const CYRILLIC = new Set(["bg", "ru", "uk", "sr", "mk"]);

/**
 * Languages in Arabic script, by the letters that Arabic itself does not have, as a share of all letters. Urdu and Kurdish
 * come first: they use the Persian letters too. The Persian forms of ye and kaf say nothing: older Persian files have the
 * Arabic ones (ي ك), and Arabic typed on a Persian keyboard has the Persian ones.
 */
const ARABIC_SCRIPT: Array<[RegExp, number, string]> = [
  [/[ٹڈڑںے]/g, 0.02, "ur"],
  [/[ڕڵۆێ]/g, 0.01, "ku"],
  [/[پچژگ]/g, 0.005, "fa"],
];

/**
 * Does the language measured from the text agree with the one the source claimed? A different language is rejected.
 * Only a near tie is let through (below 0.25 for Latin languages, which share many short words; below 0.1 for the
 * Cyrillic ones, where letters and word lists separate a Bulgarian file from a Serbian one clearly).
 */
export function languageAgrees(label: string | undefined, detected: LangGuess | undefined): boolean {
  if (!label || !detected || detected.lang === label) return true;
  return detected.confidence < (CYRILLIC.has(detected.lang) && CYRILLIC.has(label) ? 0.1 : 0.25);
}

/** Guess the language of subtitle text. Undefined when there is too little text to say. */
export function detectLanguage(text: string): LangGuess | undefined {
  const sample = text.slice(0, 60000).normalize("NFC").toLowerCase();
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
    if (best[0] === "ar") best[0] = ARABIC_SCRIPT.find(([re, share]) => count(re) / total > share)?.[2] ?? "ar";
    if (best[1] / total > 0.3) return { lang: best[0], confidence: Math.min(1, best[1] / total), scores: { [best[0]]: best[1] / total } };
    return undefined;
  }
  const family = cyr >= lat ? ["bg", "ru", "uk", "sr", "mk"] : Object.keys(STOP).filter((k) => !["bg", "ru", "uk", "sr", "mk"].includes(k));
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
