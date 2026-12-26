/**
 * Words a subtitle line must not end on: articles, prepositions,
 * conjunctions, negation/future/subjunctive particles. Each entry carries a
 * weight (1 = hard no, lower = merely unpleasant) so the line breaker can
 * trade it against balance.
 *
 * Bulgarian note: the definite article is a suffix, so there are no article
 * words. "се" and "си" are clitics that are fine AFTER a verb ("върна се") and
 * bad before one ("се върна"); we cannot tell which, so they weigh less.
 */

type WeightMap = Map<string, number>;

function make(strong: string, weak = ""): WeightMap {
  const m: WeightMap = new Map();
  for (const w of strong.split(/\s+/).filter(Boolean)) m.set(w, 1);
  for (const w of weak.split(/\s+/).filter(Boolean)) m.set(w, 0.4);
  return m;
}

const EN = make(
  `a an the of in on at to for with by from into onto about over under between through during before after
   without within against among toward towards upon off per via and or but nor so yet because although though
   while if that than as when where whether unless until since my your his her its our their this these those
   some any no not every each both either neither than whose which what i`,
  "is are was were am will would can could should shall may might we he she they",
);

const BG = make(
  `в във на с със за от до по при към без през над под пред зад между из около срещу след преди върху чрез
   според като освен вместо заради поради въпреки спрямо сред покрай подир
   и или но а че да ако когато докато защото понеже макар нито ни щом откакто та
   ще не нека
   който която което които чийто чия чието чии каквото какъв каква какви
   този тази тези онзи онази`,
  "се си ли бих би",
);

const RU = make(
  `в во на с со за от до по при к ко без через над под перед между из около против после перед
   и или но а что чтобы если когда пока потому как не бы`,
);

const ES = make("a de en con por para sin sobre entre hasta desde y o pero que si el la los las un una");
const DE = make("in an auf mit von zu für bei nach aus über unter und oder aber dass wenn weil der die das ein eine");
const FR = make("à de en dans sur avec pour par sans entre et ou mais que si le la les un une des du au aux");

const BY_LANG: Record<string, WeightMap> = { en: EN, bg: BG, ru: RU, es: ES, de: DE, fr: FR };

function union(...maps: WeightMap[]): WeightMap {
  const out: WeightMap = new Map();
  for (const m of maps) for (const [k, v] of m) out.set(k, Math.max(out.get(k) ?? 0, v));
  return out;
}

// English + Bulgarian use different scripts so a union has no collisions; it is the default
// when the language is unknown (mixed-language lines, e.g. Bulgarian text with an English name).
const DEFAULT = union(EN, BG);

function listFor(lang?: string): WeightMap {
  if (!lang) return DEFAULT;
  const base = lang.toLowerCase().split(/[-_]/)[0] as string;
  return BY_LANG[base] ?? DEFAULT;
}

/** Strip surrounding quotes/brackets/tags but NOT trailing punctuation: punctuation means a natural pause. */
function bareWord(token: string): { word: string; endsWithPause: boolean } {
  const noTags = token.replace(/<\/?[a-z][^>]*>/gi, "");
  const endsWithPause = PAUSE_END.test(noTags);
  const word = noTags.replace(/^["'“‘(\[«¿¡]+/, "").replace(/["'”’)\]»]+$/, "").toLowerCase();
  return { word, endsWithPause };
}

/**
 * Penalty weight (0..1) for ending a line on `token`. 0 when the token is
 * a normal word or is followed by punctuation (a natural pause).
 */
export function danglingWeight(token: string, lang?: string): number {
  const { word, endsWithPause } = bareWord(token);
  if (!word || endsWithPause) return 0;
  const w = listFor(lang).get(word);
  if (w === undefined) return 0;
  // The auxiliary verbs in the weak English list are only mildly bad.
  return w;
}

/**
 * Words that lean on the word BEFORE them and so must not start a line (the other way round from the lists above): Bulgarian
 * "Мислил ли си" is one breath, "Мислил / ли си" is a flaw. Weight 1: never (an enclitic that cannot begin a sentence); less: a clitic that
 * can also be a full word or begin a clause ("ти" = you, "е", "я"). They count only when the word before does not end in a pause
 * (after a comma or a full stop they are a clause of their own). Per language; a language without an entry has none.
 */
const STARTERS_BY_LANG: Record<string, WeightMap> = {
  // ли (question particle), the short object pronouns and the reflexives / auxiliaries that follow the word they lean on
  bg: make("ли ми му ѝ ги ме го ни ви им", "ти я се си е съм сме сте са"),
  // ли, же, бы, ж: particles that stand after the word they stress
  ru: make("ли же бы ж"),
  mk: make("ли ми му ѝ ги ме го ни ви им"),
  sr: make("ли ми му joj ga me ih nas vas im"),
};

function startersFor(lang?: string): WeightMap {
  if (!lang) return STARTERS_BY_LANG.bg as WeightMap; // unknown: Bulgarian is the default list of this app, the others have other scripts
  const base = lang.toLowerCase().split(/[-_]/)[0] as string;
  return STARTERS_BY_LANG[base] ?? new Map();
}

/**
 * Penalty weight (0..1) for STARTING a line with `token`, when `prev` is the last word of the line before it: 0 for an ordinary word,
 * or when `prev` ends in a pause (a comma, a full stop: the word begins a clause and may begin a line).
 */
export function startingWeight(token: string, prev: string | undefined, lang?: string): number {
  const { word } = bareWord(token);
  if (!word) return 0;
  if (prev !== undefined && bareWord(prev).endsWithPause) return 0;
  return startersFor(lang).get(word) ?? 0;
}

/** Coordinating/subordinating conjunctions: breaking BEFORE one is good. */
const CONJ = new Set([
  "and", "or", "but", "so", "because", "although", "though", "while", "if", "that", "when", "where", "unless", "until", "which", "who",
  "и", "или", "но", "а", "че", "когато", "докато", "защото", "понеже", "макар", "ако", "който", "която", "което", "които", "където", "щом",
  "и", "или", "но", "что", "когда", "пока", "потому",
]);

export function startsWithConjunction(token: string): boolean {
  const { word } = bareWord(token);
  return CONJ.has(word);
}

/** True when the token ends a sentence (. ? ! … possibly followed by closing quotes), and is not a known abbreviation. */
const ABBREV = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "etc", "e.g", "i.e", "inc", "ltd",
  "г", "гр", "ул", "бул", "св", "напр", "т.е", "т.н", "проф", "доц", "д-р", "инж", "бр", "стр", "вж", "срв", "т.к",
]);

/** The marks a sentence ends with: Latin and Cyrillic, Chinese and Japanese, Hindi, Arabic and Persian, Urdu. */
export const SENTENCE_MARKS = ".!?…。！？｡।॥؟۔";
/** What may still follow such a mark: closing quotes and brackets (written for use inside a character class). */
export const CLOSING_MARKS = "\"'”’)\\]»」』）】";
const PAUSE_END = new RegExp(`[,;:、，；：،؛—–${SENTENCE_MARKS}-][${CLOSING_MARKS}]*$`);
const SENTENCE_END = new RegExp(`^(.*?)([${SENTENCE_MARKS}]+)([${CLOSING_MARKS}]*)$`);

export function endsSentence(token: string): boolean {
  const m = SENTENCE_END.exec(token.replace(/<\/?[a-z][^>]*>/gi, ""));
  if (!m) return false;
  const body = (m[1] as string).toLowerCase().replace(/^["'“‘(\[«¿¡]+/, "");
  const terminal = m[2] as string;
  if (terminal === "." && (ABBREV.has(body) || (/^[a-zа-я]$/i.test(body) && body !== "i"))) {
    // "Dr." / "г." / single-letter initials are not sentence ends
    return false;
  }
  return true;
}
