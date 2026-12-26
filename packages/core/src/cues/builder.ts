import { visibleLength } from "../formats/text.js";
import { type LineBreakOptions, formatCueText } from "../postprocess/linebreak.js";
import { CLOSING_MARKS, SENTENCE_MARKS, danglingWeight, endsSentence, startsWithConjunction } from "../postprocess/stopwords.js";
import { type TimingOptions, normalizeTiming, readingChars } from "../postprocess/timing.js";
import type { Cue, Word } from "../types.js";
import { joinWords, needsSpace } from "./join.js";
import { smoothSpeakers } from "./speakers.js";

export interface CueBuilderOptions extends TimingOptions {
  /** Max lines per cue. Default 2. */
  maxLines?: number;
  /** Max characters per line. Default 42. */
  maxCharsPerLine?: number;
  /** A silence this long between words always starts a new cue. Default 1000 ms. */
  pauseSplitMs?: number;
  /** Combine two short consecutive speaker turns into "- A\n- B". Default true. */
  dashDialogue?: boolean;
  /** Max gap between the two turns of a dash cue. Default 1000 ms. */
  dashMaxGapMs?: number;
  /** Keep ASR audio-event tokens such as "(laughter)". Default false. */
  keepAudioEvents?: boolean;
  /** Clamp implausibly long single words (ASR stretching a word over silence). Default true. */
  clampWords?: boolean;
  /** Keep a cue on screen this long after the last word, when the next cue allows it. Default 200 ms. */
  tailPadMs?: number;
  /** Language code of the words, for the dangling-word lists. */
  lang?: string;
  /** Most silence bridged when sentences are joined into one cue. Default 900 ms. */
  mergeGapMs?: number;
  /** Ignore speaker labels that flip for a word or two (diarization noise). Default true. */
  smoothSpeakers?: boolean;
}

/** A sentence, or the part of a long sentence that fits one cue: the unit the assembly step chooses between. */
interface Atom {
  words: Word[];
  speaker?: string;
  start: number;
  end: number;
  text: string;
  chars: number;
}

/** One side of a cue: all the words one speaker says in it. */
interface Seg {
  words: Word[];
  speaker?: string;
  text: string;
}

/** What one cue will show: one speaker's text, or two speakers' lines as "- A
- B". */
interface Group {
  segs: Seg[];
  start: number;
  end: number;
  /** Visible characters that have to be read (dash marks included, line breaks not). */
  chars: number;
}

const DEFAULTS = {
  maxLines: 2,
  maxCharsPerLine: 42,
  minDurationMs: 1000,
  maxDurationMs: 7000,
  maxCps: 17,
  minGapMs: 80,
  pauseSplitMs: 1000,
  dashDialogue: true,
  dashMaxGapMs: 1000,
  keepAudioEvents: false,
  clampWords: true,
  tailPadMs: 200,
  mergeGapMs: 900,
  smoothSpeakers: true,
} as const;

/** Clean and order ASR words: drop empties/audio events, fix inverted times, clamp stretched words. */
export function prepareWords(
  words: readonly Word[],
  opts: Pick<CueBuilderOptions, "keepAudioEvents" | "clampWords"> = {},
): Word[] {
  const keepEvents = opts.keepAudioEvents ?? DEFAULTS.keepAudioEvents;
  const clamp = opts.clampWords ?? DEFAULTS.clampWords;
  const out: Word[] = [];
  for (const w of words) {
    if (w.type === "audio_event" && !keepEvents) continue;
    const text = w.text.trim();
    if (text === "") continue;
    let start = Math.max(0, Math.round(w.start));
    let end = Math.max(start, Math.round(w.end));
    if (clamp) {
      const maxMs = Math.min(3000, 700 + 150 * visibleLength(text));
      if (end - start > maxMs) end = start + maxMs;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      start = 0;
      end = 0;
    }
    out.push({ ...w, text, start, end });
  }
  // stable sort by start time
  return out
    .map((w, i) => ({ w, i }))
    .sort((a, b) => a.w.start - b.w.start || a.i - b.i)
    .map((x) => x.w);
}

/** Cue text for a run of words, before line breaking. */
function textOf(words: readonly Word[]): string {
  return joinWords(words.map((w) => w.text));
}

/**
 * Words (+ optional speaker labels) -> subtitle cues.
 *
 * 1. clean the words, attach stray punctuation, ignore speaker labels that flip for a word or two;
 * 2. cut the speech into atoms: sentences (terminal punctuation, a long pause or a speaker change); a sentence
 *    that does not fit one cue (2 lines x 42 chars, <= 7 s) is cut by dynamic programming into balanced
 *    pieces, preferring breaks after punctuation / at pauses / before conjunctions, never after a dangling
 *    preposition or article;
 * 3. a second dynamic program groups the atoms into cues: sentences stay whole when they can be read in the
 *    time they are spoken; a sentence too short or too fast for that is joined with its neighbour (same
 *    speaker), or with the other speaker's reply as a two-speaker dash cue, whichever reads better;
 * 4. text is wrapped into balanced lines and the timing normalised (minimum duration, reading speed, minimum
 *    gap); a last pass joins neighbours that still cannot be read in their time.
 */
export function buildCues(input: readonly Word[], options: CueBuilderOptions = {}): Cue[] {
  const o = { ...DEFAULTS, ...definedOnly(options) };
  let words = attachPunctuation(prepareWords(input, o));
  if (words.length === 0) return [];
  if (o.smoothSpeakers) words = smoothSpeakers(words);

  const maxChars = o.maxCharsPerLine;
  const lb: LineBreakOptions = { maxChars, maxLines: o.maxLines, lang: options.lang, strict: true };

  // 1. turns -> sentences -> atoms
  const atoms: Atom[] = [];
  const turns: Word[][] = [];
  for (const w of words) {
    const last = turns[turns.length - 1];
    if (last && (last[last.length - 1] as Word).speaker === w.speaker) last.push(w);
    else turns.push([w]);
  }
  for (const turnWords of turns) {
    for (const unit of splitSentences(turnWords, o.pauseSplitMs)) {
      for (const part of splitUnit(unit, o, options.lang)) atoms.push(makeAtom(part));
    }
  }

  // 2. atoms -> groups -> cues
  let groups = assemble(atoms, o);
  groups = mergeStarved(groups, o, lb);
  return composeTimed(groups, o, lb);
}

const PUNCTUATION_ONLY = new RegExp(`^[\\s,;:、，；：،؛${SENTENCE_MARKS}${CLOSING_MARKS}-]+$`);

/** Pure punctuation tokens ("." "...") ride on the word before them instead of becoming cues of their own. */
function attachPunctuation(words: readonly Word[]): Word[] {
  const out: Word[] = [];
  for (const w of words) {
    const prev = out[out.length - 1];
    if (prev && PUNCTUATION_ONLY.test(w.text) && /[\p{L}\p{N}]/u.test(prev.text)) {
      out[out.length - 1] = { ...prev, text: prev.text + w.text, end: Math.max(prev.end, w.end) };
      continue;
    }
    out.push(w);
  }
  return out;
}

function makeAtom(words: Word[]): Atom {
  const text = textOf(words);
  const first = words[0] as Word;
  const last = words[words.length - 1] as Word;
  const atom: Atom = { words, start: first.start, end: Math.max(...words.map((w) => w.end), last.end), text, chars: visibleLength(text) };
  if (first.speaker !== undefined) atom.speaker = first.speaker;
  return atom;
}

// ---------------------------------------------------------------------------
// atoms -> groups: the cost model

const MAX_ATOMS = 5;
/** Every cue costs this much: more cues than needed is worse. */
const C_CUE = 10;
/** Each further sentence glued into a cue: comfortable sentences stay apart unless gluing buys reading time. */
const C_EXTRA = 14;
/** A two-speaker dash cue: slightly cheaper than two flashing cues, dearer than one. */
const C_DASH = 8;
/** Per millisecond a cue is shorter than it needs to be (its text at the reading speed, and the minimum duration). */
const C_DEFICIT = 0.03;
/** Per millisecond of silence bridged inside one cue. */
const C_GAP = 0.006;
/** Per millisecond beyond 5.5 s. */
const C_LONG = 0.004;

type Opt = ResolvedOptions;

function dashFits(a: Atom, b: Atom, o: Opt): boolean {
  const inner = o.maxCharsPerLine - 2;
  return o.dashDialogue && a.speaker !== undefined && b.speaker !== undefined && a.speaker !== b.speaker && a.chars <= inner && b.chars <= inner && b.start - a.end <= o.dashMaxGapMs && Math.max(a.end, b.end) - a.start <= o.maxDurationMs;
}

/** Reading-time shortfall (ms) of a cue with `chars` to read over [start, end], counting silence after it that timing can use. */
function deficitOf(chars: number, start: number, end: number, gapAfter: number, o: Opt): number {
  const need = Math.min(o.maxDurationMs, Math.max(o.minDurationMs, (chars / o.maxCps) * 1000));
  const room = Math.max(0, Math.min(gapAfter - o.minGapMs, o.tailPadMs + need));
  return Math.max(0, need - (end - start) - room);
}

/** The group a run of atoms would become, or undefined when they cannot share a cue. */
function groupOf(run: readonly Atom[], o: Opt): Group | undefined {
  const first = run[0] as Atom;
  const last = run[run.length - 1] as Atom;
  const start = first.start;
  const end = Math.max(...run.map((a) => a.end));
  if (run.length === 1) {
    return { segs: [{ words: first.words, text: first.text, ...(first.speaker !== undefined ? { speaker: first.speaker } : {}) }], start, end, chars: first.chars };
  }
  if (end - start > o.maxDurationMs) return undefined;
  const sameSpeaker = run.every((a) => a.speaker === first.speaker);
  if (sameSpeaker) {
    for (let t = 1; t < run.length; t++) if ((run[t] as Atom).start - (run[t - 1] as Atom).end > o.mergeGapMs) return undefined;
    const words = run.flatMap((a) => a.words);
    const text = textOf(words);
    if (!fitsInLines(text, o.maxCharsPerLine, o.maxLines)) return undefined;
    return { segs: [{ words, text, ...(first.speaker !== undefined ? { speaker: first.speaker } : {}) }], start, end, chars: visibleLength(text) };
  }
  if (run.length === 2 && dashFits(first, last, o)) {
    return {
      segs: run.map((a) => ({ words: a.words, text: a.text, ...(a.speaker !== undefined ? { speaker: a.speaker } : {}) })),
      start,
      end,
      chars: first.chars + last.chars + 4,
    };
  }
  return undefined;
}

/** Choose how to group the atoms into cues (minimum total cost; see the constants above). */
function assemble(atoms: Atom[], o: Opt): Group[] {
  const n = atoms.length;
  const INF = Number.POSITIVE_INFINITY;
  const best: number[] = new Array<number>(n + 1).fill(INF);
  const from: number[] = new Array<number>(n + 1).fill(-1);
  const made: (Group | undefined)[] = new Array<Group | undefined>(n + 1).fill(undefined);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    const gapAfter = j < n ? (atoms[j] as Atom).start - (atoms[j - 1] as Atom).end : INF;
    for (let i = Math.max(0, j - MAX_ATOMS); i < j; i++) {
      const prev = best[i] as number;
      if (prev === INF) continue;
      const run = atoms.slice(i, j);
      const g = groupOf(run, o);
      if (!g) continue;
      const dash = g.segs.length === 2;
      let cost = C_CUE + (dash ? C_DASH : (run.length - 1) * C_EXTRA);
      cost += C_DEFICIT * deficitOf(g.chars, g.start, g.end, gapAfter, o);
      if (!dash) for (let t = 1; t < run.length; t++) cost += C_GAP * Math.max(0, (run[t] as Atom).start - (run[t - 1] as Atom).end);
      if (g.end - g.start > 5500) cost += C_LONG * (g.end - g.start - 5500);
      const total = prev + cost;
      if (total < (best[j] as number)) {
        best[j] = total;
        from[j] = i;
        made[j] = g;
      }
    }
  }
  const out: Group[] = [];
  for (let j = n; j > 0; j = from[j] as number) out.unshift(made[j] as Group);
  return out;
}

/** Cue text for a group: balanced lines, or the dash lines of a two-speaker cue. */
function groupText(g: Group, lb: LineBreakOptions): string {
  if (g.segs.length === 2) return g.segs.map((s) => `- ${s.text}`).join("\n");
  return formatCueText((g.segs[0] as Seg).text, lb);
}

function groupCue(g: Group, lb: LineBreakOptions, id: number): Cue {
  const cue: Cue = { id, start: g.start, end: g.end, text: groupText(g, lb) };
  const first = g.segs[0] as Seg;
  if (first.speaker !== undefined) cue.speaker = first.speaker;
  if (g.segs.length === 2) cue.speakers = g.segs.map((s) => s.speaker).filter((s): s is string => s !== undefined);
  return cue;
}

function mergeGroups(a: Group, b: Group, o: Opt): Group | undefined {
  if (a.segs.length === 1 && b.segs.length === 1) {
    const sa = a.segs[0] as Seg;
    const sb = b.segs[0] as Seg;
    const end = Math.max(a.end, b.end);
    if (end - a.start > o.maxDurationMs) return undefined;
    if (sa.speaker === sb.speaker) {
      if (b.start - a.end > o.mergeGapMs) return undefined;
      const words = [...sa.words, ...sb.words];
      const text = textOf(words);
      if (!fitsInLines(text, o.maxCharsPerLine, o.maxLines)) return undefined;
      return { segs: [{ words, text, ...(sa.speaker !== undefined ? { speaker: sa.speaker } : {}) }], start: a.start, end, chars: visibleLength(text) };
    }
    const atomOf = (s: Seg, g: Group): Atom => ({ words: s.words, text: s.text, chars: visibleLength(s.text), start: g.start, end: g.end, ...(s.speaker !== undefined ? { speaker: s.speaker } : {}) });
    const aa = atomOf(sa, a);
    const bb = atomOf(sb, b);
    if (!dashFits(aa, bb, o)) return undefined;
    return { segs: [sa, sb], start: a.start, end, chars: aa.chars + bb.chars + 4 };
  }
  return undefined;
}

/** How badly a timed cue misses its reading time: share over the speed limit plus share under the minimum duration. */
function strain(c: Cue, o: Opt): number {
  const dur = Math.max(1, c.end - c.start);
  const rate = readingChars(c.text) / (dur / 1000);
  return Math.max(0, rate - o.maxCps) / o.maxCps + Math.max(0, o.minDurationMs - dur) / o.minDurationMs;
}

/** Layout + timing for a list of groups (ids are 1-based and in order). */
function composeTimed(groups: Group[], o: Opt, lb: LineBreakOptions): Cue[] {
  const cues = groups.map((g, i) => groupCue(g, lb, i + 1));
  const padded = cues.map((c, i) => {
    const next = cues[i + 1];
    const limit = next ? next.start - o.minGapMs : Number.POSITIVE_INFINITY;
    return { ...c, end: Math.max(c.end, Math.min(c.end + o.tailPadMs, limit)) };
  });
  return normalizeTiming(padded, o).map((c, i) => ({ ...c, id: i + 1 }));
}

/**
 * After timing: neighbours whose combined text still fits 2 x 42 characters and 7 s are joined (or made a
 * dash cue) when one of them is over the reading speed or too short and the join reads better.
 */
function mergeStarved(groups: Group[], o: Opt, lb: LineBreakOptions): Group[] {
  let cur = groups;
  for (let pass = 0; pass < 4; pass++) {
    const timed = composeTimed(cur, o, lb);
    const out: Group[] = [];
    let merged = 0;
    for (let i = 0; i < cur.length; i++) {
      const g = cur[i] as Group;
      const h = cur[i + 1];
      const sg = strain(timed[i] as Cue, o);
      const sh = h ? strain(timed[i + 1] as Cue, o) : 0;
      if (h && (sg > 0.02 || sh > 0.02)) {
        const m = mergeGroups(g, h, o);
        if (m) {
          const nextOfH = timed[i + 2];
          const probe = composeTimed([m], o, lb)[0] as Cue;
          // the merged cue may extend into the gap before the cue after it
          if (nextOfH) probe.end = Math.min(Math.max(probe.end, m.end), nextOfH.start - o.minGapMs);
          if (strain(probe, o) + 0.02 < Math.max(sg, sh)) {
            out.push(m);
            merged += 1;
            i += 1;
            continue;
          }
        }
      }
      out.push(g);
    }
    cur = out;
    if (merged === 0) break;
  }
  return cur;
}

function splitSentences(turn: Word[], pauseMs: number): Word[][] {
  const units: Word[][] = [];
  let cur: Word[] = [];
  for (let i = 0; i < turn.length; i++) {
    const w = turn[i] as Word;
    cur.push(w);
    const next = turn[i + 1];
    const boundary = endsSentence(w.text) || (next !== undefined && next.start - w.end >= pauseMs);
    if (boundary) {
      units.push(cur);
      cur = [];
    }
  }
  if (cur.length) units.push(cur);
  return units;
}

type ResolvedOptions = Required<
  Pick<
    CueBuilderOptions,
    "maxLines" | "maxCharsPerLine" | "minDurationMs" | "maxDurationMs" | "maxCps" | "minGapMs" | "pauseSplitMs" | "dashDialogue" | "dashMaxGapMs" | "tailPadMs" | "mergeGapMs"
  >
> &
  CueBuilderOptions;

/** A comma, a semicolon or a colon: a good place inside a sentence to go on in the next cue. */
const PART_END = new RegExp(`[,;:、，；：،؛][${CLOSING_MARKS}]*$`);

/** Cut one sentence into cue-sized pieces. */
function splitUnit(unit: Word[], o: ResolvedOptions, lang?: string): Word[][] {
  const n = unit.length;
  if (n <= 1) return [unit];
  const sp: number[] = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) sp[i] = needsSpace((unit[i - 1] as Word).text, (unit[i] as Word).text) ? 1 : 0;
  const P: number[] = [0];
  for (let k = 1; k <= n; k++) {
    P.push((P[k - 1] as number) + (k - 1 >= 1 ? (sp[k - 1] as number) : 0) + visibleLength((unit[k - 1] as Word).text));
  }
  const chars = (i: number, j: number): number => (P[j] as number) - (P[i] as number) - (i >= 1 ? (sp[i] as number) : 0);
  const dur = (i: number, j: number): number => (unit[j - 1] as Word).end - (unit[i] as Word).start;

  // lineEnd[i] = greedy end (exclusive) of one line of at most maxChars starting at word i
  const maxChars = o.maxCharsPerLine;
  const lineEnd: number[] = new Array<number>(n + 1).fill(n);
  for (let i = 0, e = 0; i < n; i++) {
    if (e < i + 1) e = i + 1;
    while (e < n && chars(i, e + 1) <= maxChars) e++;
    lineEnd[i] = e;
  }
  lineEnd[n] = n;
  const fits = (i: number, j: number): boolean => {
    let p = i;
    for (let l = 0; l < o.maxLines; l++) {
      p = lineEnd[p] as number;
      if (p >= j) return true;
    }
    return false;
  };

  const total = chars(0, n);
  const totalDur = dur(0, n);
  if (fits(0, n) && totalDur <= o.maxDurationMs) return [unit];

  const cap = maxChars * o.maxLines;
  const pieces = Math.max(Math.ceil(total / cap), Math.ceil(totalDur / o.maxDurationMs), 2);
  const target = total / pieces;

  const INF = Number.POSITIVE_INFINITY;
  const best: number[] = new Array<number>(n + 1).fill(INF);
  const from: number[] = new Array<number>(n + 1).fill(-1);
  best[0] = 0;
  const MAX_SPAN = 80;
  for (let j = 1; j <= n; j++) {
    for (let i = Math.max(0, j - MAX_SPAN); i < j; i++) {
      const prev = best[i] as number;
      if (prev === INF) continue;
      const c = chars(i, j);
      const d = dur(i, j);
      if (j - i > 1 && (!fits(i, j) || d > o.maxDurationMs)) continue;
      let cost = prev + 25;
      cost += ((c - target) / target) ** 2 * 60;
      if (c < 10) cost += 20;
      const rate = c / (Math.max(d, o.minDurationMs) / 1000);
      if (rate > o.maxCps) cost += (rate - o.maxCps) * 3;
      if (j < n) {
        const tok = (unit[j - 1] as Word).text;
        const nextW = unit[j] as Word;
        if (PART_END.test(tok)) cost -= 12;
        else if (endsSentence(tok)) cost -= 20;
        else if (/[—–]$/.test(tok)) cost -= 8;
        const gap = nextW.start - (unit[j - 1] as Word).end;
        cost -= (Math.min(Math.max(gap, 0), 500) / 500) * 18;
        cost += 100 * danglingWeight(tok, lang);
        if (startsWithConjunction(nextW.text)) cost -= 8;
      }
      if (cost < (best[j] as number)) {
        best[j] = cost;
        from[j] = i;
      }
    }
  }
  const cuts: number[] = [];
  let j = n;
  while (j > 0) {
    const i = from[j] as number;
    if (i < 0) return [unit];
    cuts.unshift(i);
    j = i;
  }
  const out: Word[][] = [];
  for (let k = 0; k < cuts.length; k++) {
    out.push(unit.slice(cuts[k] as number, k + 1 < cuts.length ? (cuts[k + 1] as number) : n));
  }
  return out;
}

/** Greedy word-wrap feasibility: does this text fit in maxLines lines of maxChars? */
function fitsInLines(text: string, maxChars: number, maxLines: number): boolean {
  let lines = 1;
  let cur = 0;
  for (const tok of text.split(" ")) {
    const l = visibleLength(tok);
    if (l > maxChars) return false;
    if (cur === 0) cur = l;
    else if (cur + 1 + l <= maxChars) cur += 1 + l;
    else {
      lines += 1;
      cur = l;
    }
  }
  return lines <= maxLines;
}

function definedOnly<T extends object>(o: T): Partial<T> {
  const r: Partial<T> = {};
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] !== undefined) r[k] = o[k];
  return r;
}
