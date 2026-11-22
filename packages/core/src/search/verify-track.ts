import type { Cue } from "../types.js";
import { alignToReference, usableReference } from "./ref-align.js";

/**
 * Is a subtitle track that came with a web page really for the video the page says it is? Sites sometimes serve the
 * track of another episode (a real streaming page served subtitles about another part of the story). The page's own track
 * is checked against human-made files the subtitle sites have for exactly that title / season / episode:
 *   - timing: two tracks of the same video switch "someone is talking" on and off at the same moments whatever their
 *     language, so the cross-correlation of align.ts finds a sharp peak (confidence 0.9+ in tests) for the same
 *     episode and nothing (0.06-0.28 in tests: Mr. Robot S02E07 / E08 / E09 against each other) for another;
 *   - text: when both are in the same language, the words of the lines that overlap in time must overlap too.
 * Pure maths, no Node APIs.
 */

export interface VerifyCandidate {
  key: string;
  lang?: string;
  cues: readonly Cue[];
  /** For exactly this episode / film (true), or only a season pack / a looser match. */
  exact?: boolean;
}

export interface TrackCheckResult {
  key: string;
  lang?: string;
  confidence: number;
  level: "high" | "medium" | "low";
  offsetMs: number;
  ratio: number;
  /** Share of the candidate's words (4+ letters) found in the page track's lines at the same moments; same language only. */
  textOverlap?: number;
}

export interface TrackVerdict {
  /** match: it is this video. mismatch: it is not (or the sites hold nothing like it). unchecked: could not tell. */
  verdict: "match" | "mismatch" | "unchecked";
  reason: "aligned" | "text-differs" | "no-agreement" | "track-too-short" | "no-candidates" | "inconclusive";
  checked: number;
  /** The best-fitting file and how it fit. */
  best?: TrackCheckResult;
  results: TrackCheckResult[];
}

export const MATCH_CONFIDENCE = 0.65; // SyncEstimate level "high"
// below this nothing sharp lines up (real episodes against each other: 0.06-0.28 in tests; synthetic ones reach 0.45)
export const MISMATCH_BELOW = 0.5;
/** Same-language lines at the same moments share at least this much of their wording when they are the same dialogue. */
export const MIN_TEXT_OVERLAP = 0.15;

const WORD = /[\p{L}\p{N}]{4,}/gu;

function words(text: string): string[] {
  return (text.toLowerCase().replace(/<[^>]+>/g, " ").match(WORD) ?? []) as string[];
}

/**
 * Share of the words of `cues` that also occur in the lines of `track` that are on screen at about the same moments
 * (within `slackMs`). `cues` must already be moved onto the track's clock. undefined when there is too little text.
 */
export function textOverlap(track: readonly Cue[], cues: readonly Cue[], slackMs = 2500): number | undefined {
  const sorted = [...track].sort((a, b) => a.start - b.start);
  let shared = 0;
  let total = 0;
  let from = 0;
  for (const c of cues) {
    const mine = words(c.text);
    if (mine.length === 0) continue;
    while (from < sorted.length && (sorted[from] as Cue).end < c.start - slackMs) from += 1;
    const around = new Set<string>();
    for (let i = from; i < sorted.length && (sorted[i] as Cue).start <= c.end + slackMs; i++) for (const w of words((sorted[i] as Cue).text)) around.add(w);
    for (const w of mine) if (around.has(w)) shared += 1;
    total += mine.length;
  }
  return total >= 80 ? shared / total : undefined;
}

const sameLang = (a?: string, b?: string): boolean => Boolean(a && b && a.toLowerCase().split(/[-_]/)[0] === b.toLowerCase().split(/[-_]/)[0]);

export function verifyTrack(track: readonly Cue[], trackLang: string | undefined, candidates: readonly VerifyCandidate[]): TrackVerdict {
  if (!usableReference(track)) return { verdict: "unchecked", reason: "track-too-short", checked: 0, results: [] };
  const usable = candidates.filter((c) => usableReference(c.cues));
  if (usable.length === 0) return { verdict: "unchecked", reason: "no-candidates", checked: 0, results: [] };

  const results: TrackCheckResult[] = usable.map((c) => {
    const a = alignToReference(track, c.cues);
    const moved = a.applied ? a.cues : c.cues;
    // `alignToReference` leaves a file that is already in sync alone; either way `moved` is on the track's clock
    const overlap = sameLang(trackLang, c.lang) ? textOverlap(track, moved) : undefined;
    return {
      key: c.key,
      ...(c.lang ? { lang: c.lang } : {}),
      confidence: Math.round(a.estimate.confidence * 100) / 100,
      level: a.estimate.level,
      offsetMs: Math.round(a.estimate.offsetMs),
      ratio: a.estimate.ratio,
      ...(overlap !== undefined ? { textOverlap: Math.round(overlap * 100) / 100 } : {}),
    };
  });
  results.sort((x, y) => y.confidence - x.confidence);

  // the same dialogue: a sharp timing peak, and (same language) the same words at the same moments
  const agrees = (r: TrackCheckResult): boolean => r.confidence >= MATCH_CONFIDENCE && (r.textOverlap === undefined || r.textOverlap >= MIN_TEXT_OVERLAP);
  const best = results.find(agrees);
  if (best) return { verdict: "match", reason: "aligned", checked: results.length, best, results };

  // a sharp timing peak but other words: not the same dialogue
  const peaked = results.find((r) => r.confidence >= MATCH_CONFIDENCE);
  if (peaked) return { verdict: "mismatch", reason: "text-differs", checked: results.length, best: peaked, results };

  // nothing agrees with it. One file that disagrees proves little (it may be the wrong file), so it takes two files, or one that
  // is for exactly this episode and long enough to be a whole episode.
  const exactLong = usable.filter((c) => c.exact && c.cues.length >= 150);
  const allLow = results.every((r) => r.confidence < MISMATCH_BELOW);
  if (allLow && (results.length >= 2 || exactLong.length >= 1)) return { verdict: "mismatch", reason: "no-agreement", checked: results.length, best: results[0] as TrackCheckResult, results };
  return { verdict: "unchecked", reason: "inconclusive", checked: results.length, best: results[0] as TrackCheckResult, results };
}
