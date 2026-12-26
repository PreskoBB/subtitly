import { cleanTags, visibleLength } from "../formats/text.js";
import { usesNoWordSpaces } from "../lang.js";
import { CLOSING_MARKS, SENTENCE_MARKS, danglingWeight, endsSentence, startingWeight, startsWithConjunction } from "./stopwords.js";

const SENTENCE_END = new RegExp(`[${SENTENCE_MARKS}][${CLOSING_MARKS}]*$`);

export interface LineBreakOptions {
  /** Max visible characters per line. Default 42. */
  maxChars?: number;
  /** Max lines per cue. Default 2. */
  maxLines?: number;
  /** Target language code ("bg", "en", ...) for the dangling-word lists. Unknown: bg+en lists. */
  lang?: string;
  /**
   * Never exceed maxChars (used when building cues, where the splitter can always cut differently).
   * Default false: a line may run up to ~2 chars over when that is the only way to avoid ending a
   * line on a preposition or conjunction (translated text cannot be re-split).
   */
  strict?: boolean;
}

const MUSIC = /[♪♫♬]/;

/** Marks that never begin a line (they belong to what stands before them), and brackets that never end one. */
const NEVER_FIRST = /^(?:[\p{M}\p{Pe}\p{Pf}\s、。，．,.!?！？…‥：；:;・ー～%％"'”’々ゝゞぁぃぅぇぉっゃゅょァィゥェォッャュョ]+|<\/[^>]*>)$/u;
const NEVER_LAST = /(?:[\p{Ps}\p{Pi}]|<[^/>][^>]*>)$/u;

/**
 * The pieces of a text in a script without spaces between words (Chinese, Japanese, Thai); a line may end after any of
 * them. Whole words, so a Latin word or a number in the text stays in one piece and a Thai letter keeps its marks.
 */
function wordPieces(text: string): string[] {
  const pieces: string[] = [];
  const words = new Intl.Segmenter(undefined, { granularity: "word" });
  for (const part of text.split(/(<[^>]*>)/)) {
    if (part.startsWith("<")) pieces.push(part);
    else for (const s of words.segment(part)) pieces.push(s.segment);
  }
  const out: string[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last !== undefined && (NEVER_FIRST.test(p) || NEVER_LAST.test(last))) out[out.length - 1] = last + p;
    else if (p !== "") out.push(p);
  }
  return out;
}

/**
 * Break one paragraph into at most `maxLines` lines.
 *
 * Fits on one line: stays on one line. Otherwise a small dynamic program
 * picks the break points minimising (a) deviation from an ideal line length
 * that is slightly bottom-heavy (top line a few chars shorter), (b) a heavy
 * penalty for a line that ends on a preposition, conjunction, article or
 * particle, (c) a bonus for breaking after punctuation or before a
 * conjunction, (d) a steep penalty for lines over `maxChars` (still finite, so
 * text that cannot fit gets the least-bad layout instead of an error).
 */
export function breakLines(text: string, opts: LineBreakOptions = {}): string {
  const maxChars = opts.maxChars ?? 42;
  const maxLines = Math.max(1, opts.maxLines ?? 2);
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  if (visibleLength(flat) <= maxChars || maxLines === 1) return cleanTags(flat);

  const cjk = usesNoWordSpaces(flat);
  const tokens = cjk ? wordPieces(flat) : flat.split(" ");
  const sep = cjk ? 0 : 1;
  const n = tokens.length;
  const len = tokens.map((t) => visibleLength(t));
  const prefix: number[] = [0];
  for (let i = 0; i < n; i++) prefix.push((prefix[i] as number) + (len[i] as number));
  const lineLen = (i: number, j: number): number => (prefix[j] as number) - (prefix[i] as number) + (j - i - 1) * sep;

  const total = lineLen(0, n);
  const lines = Math.min(maxLines, Math.max(2, Math.ceil(total / maxChars)));
  if (n < lines) return cleanTags(tokens.join(cjk ? "" : " "));

  const avg = total / lines;
  const bias = 0.06 * total;

  const lineCost = (i: number, j: number, k: number): number => {
    const l = lineLen(i, j);
    let cost = 0;
    if (l > maxChars) cost += (l - maxChars) ** 2 * (opts.strict ? 100_000 : 60);
    const pos = lines === 1 ? 0 : (k - 1 - (lines - 1) / 2) / ((lines - 1) / 2);
    const ideal = avg + bias * pos;
    cost += (l - ideal) ** 2;
    if (k < lines) {
      const last = tokens[j - 1] as string;
      cost += 400 * danglingWeight(last, opts.lang);
      if (/[,;:]["'”’)\]»]*$/.test(last)) cost -= 8;
      else if (SENTENCE_END.test(last)) cost -= 14;
      else if (/[—–]$/.test(last)) cost -= 6;
      const next = tokens[j] as string | undefined;
      if (next && startsWithConjunction(next)) cost -= 6;
      // a word that leans on the one before it (Bulgarian "ли", "ми", "се"...) never begins a line
      if (next) cost += 400 * startingWeight(next, last, opts.lang);
      // both halves fit and the first ends a sentence: that is the natural break, even when the halves are unequal
      // ("Достатъчно. / Мислил ли си кое в плана ни те мотивира?")
      if (lines === 2 && k === 1 && endsSentence(last) && l <= maxChars && lineLen(j, n) <= maxChars) cost -= l >= 10 ? 220 : l >= 6 ? 120 : 40;
    } else if (j - i === 1 && l <= 4) {
      cost += 15; // lonely tiny word on the last line
    }
    return cost;
  };

  const INF = Number.POSITIVE_INFINITY;
  const dp: number[][] = Array.from({ length: lines + 1 }, () => new Array<number>(n + 1).fill(INF));
  const from: number[][] = Array.from({ length: lines + 1 }, () => new Array<number>(n + 1).fill(-1));
  (dp[0] as number[])[0] = 0;
  for (let k = 1; k <= lines; k++) {
    for (let j = k; j <= n; j++) {
      for (let i = k - 1; i < j; i++) {
        const prev = (dp[k - 1] as number[])[i] as number;
        if (prev === INF) continue;
        const c = prev + lineCost(i, j, k);
        if (c < ((dp[k] as number[])[j] as number)) {
          (dp[k] as number[])[j] = c;
          (from[k] as number[])[j] = i;
        }
      }
    }
  }
  const cuts: number[] = [];
  let j = n;
  for (let k = lines; k >= 1; k--) {
    const i = (from[k] as number[])[j] as number;
    cuts.unshift(i);
    j = i;
  }
  const out: string[] = [];
  for (let k = 0; k < lines; k++) {
    const a = cuts[k] as number;
    const b = k + 1 < lines ? (cuts[k + 1] as number) : n;
    out.push(tokens.slice(a, b).join(cjk ? "" : " ").trim());
  }
  return cleanTags(out.join("\n"));
}

const DASH_START = /^[-‐-―−]\s*/;

function normalizeMusicLine(line: string): string {
  let l = line.trim();
  l = l.replace(/^([♪♫♬]+)\s*/, "$1 ").replace(/\s*([♪♫♬]+)$/, " $1");
  return l.replace(/\s{2,}/g, " ").trim();
}

/**
 * Lay out one cue's text:
 *  - dialogue (every line starts with a dash) keeps one unit per speaker, each
 *    wrapped on its own and normalised to "- text";
 *  - lines containing a music note keep their line structure when it already
 *    fits, with the note kept at the edges;
 *  - everything else is flattened and re-wrapped with `breakLines`.
 */
export function formatCueText(text: string, opts: LineBreakOptions = {}): string {
  const maxChars = opts.maxChars ?? 42;
  const maxLines = opts.maxLines ?? 2;
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) return "";

  if (lines.length >= 2 && lines.every((l) => DASH_START.test(l) && l.replace(DASH_START, "") !== "")) {
    const units = lines.map((l) => l.replace(DASH_START, ""));
    return units
      .map((u) => {
        const wrapped = breakLines(u, { ...opts, maxChars: maxChars - 2, maxLines: 2 });
        const [first = "", ...rest] = wrapped.split("\n");
        return [`- ${first}`, ...rest].join("\n");
      })
      .join("\n");
  }

  if (lines.some((l) => MUSIC.test(l)) && lines.length <= maxLines && lines.every((l) => visibleLength(l) <= maxChars + 2)) {
    return cleanTags(lines.map(normalizeMusicLine).join("\n"));
  }

  const para = normalizeMusicLine(lines.join(" "));
  return breakLines(MUSIC.test(para) ? para : lines.join(" "), opts);
}
