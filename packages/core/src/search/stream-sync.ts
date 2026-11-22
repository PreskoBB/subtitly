import type { Cue } from "../types.js";
import { FPS_RATIOS, applySync, estimateSync } from "./align.js";

/**
 * Timing against the sound of a video that is a web address, not a file: a few short windows of the stream's audio are
 * enough. A subtitle file found by title is timed for some release; the stream is some other release (one measured web stream
 * of an episode spoke 3.3 s later than the HDTV subtitles, and the site's own tracks sat 0 s, -0.2 s or +4.6 s from
 * those). Pure maths; the audio windows come from ffmpeg (helper/src/stream-sync.ts).
 */

export interface SpeechWindow {
  /** Where in the video the window starts, seconds. */
  startSec: number;
  frameMs: number;
  /** Speech activity per frame, 0..1 (core/node dbToActivity). */
  values: ArrayLike<number>;
}

export interface WindowSync {
  startSec: number;
  durationSec: number;
  /** How many cues fall inside the window. */
  cues: number;
  /** Where the subtitles are in this window: t becomes t + offsetMs (after the frame-rate ratio of the whole result). */
  offsetMs: number;
  confidence: number;
  level: "high" | "medium" | "low";
  /** Enough cues and a sharp enough peak to be believed. */
  trusted: boolean;
}

export interface StreamSyncResult {
  /** The cues were moved (and, for another frame rate, stretched). */
  applied: boolean;
  /** Within a quarter of a second already: nothing needed to move. */
  alreadyInSync: boolean;
  cues: Cue[];
  /** t becomes ratio * t + offsetMs. */
  ratio: number;
  ratioLabel: string;
  offsetMs: number;
  confidence: number;
  level: "high" | "medium" | "low";
  windows: WindowSync[];
}

export const TRUSTED_CONFIDENCE = 0.55;
const MIN_CUES = 15;
/** How far from the subtitles' own time the speech may be (seconds): other releases are seconds apart, an ad break tens. */
const MAX_SHIFT_SEC = 45;
/** Two windows that agree to within this are one shift. */
const AGREE_MS = 600;

/**
 * Where to listen: one window early in the film (after the cold open) and, for a long film, one in the middle. With the
 * subtitles at hand each is moved (within a few minutes) to where they speak the most: a window over music or a montage has
 * no dialogue to line up (the middle of Mr. Robot S02E08 has three cues in 100 s, the stretch after it twenty).
 */
export function windowStarts(durationSec: number, windowSec: number, cues?: readonly Pick<Cue, "start" | "end">[]): number[] {
  const d = durationSec > 0 ? durationSec : 0;
  const denser = (target: number, lo: number, hi: number): number => {
    if (!cues || cues.length === 0) return target;
    let best = target;
    let bestN = -1;
    for (let s = Math.max(lo, target - 300); s <= Math.min(hi, target + 300); s += 10) {
      let n = 0;
      for (const c of cues) if (c.start >= s * 1000 && c.start < (s + windowSec) * 1000) n += 1;
      // the nearer to the target the better when it is as dense
      if (n > bestN || (n === bestN && Math.abs(s - target) < Math.abs(best - target))) {
        bestN = n;
        best = s;
      }
    }
    return best;
  };
  if (d === 0) return [denser(120, 30, 600)];
  if (d < windowSec * 2 + 60) return [Math.round(denser(Math.max(0, Math.min(60, d - windowSec - 5)), 0, Math.max(0, d - windowSec - 5)))];
  const first = denser(Math.min(180, Math.max(30, d * 0.08)), 30, Math.min(400, d - windowSec * 2 - 60));
  const second = denser(Math.min(d - windowSec - 60, Math.max(first + windowSec + 300, d * 0.55)), first + windowSec + 120, d - windowSec - 30);
  return second > first + windowSec ? [Math.round(first), Math.round(second)] : [Math.round(first)];
}

const scaled = (cues: readonly Cue[], ratio: number): Cue[] => (ratio === 1 ? [...cues] : cues.map((c) => ({ ...c, start: Math.round(c.start * ratio), end: Math.round(c.end * ratio) })));

function syncWindow(cues: readonly Cue[], w: SpeechWindow): WindowSync {
  const durationSec = (w.values.length * w.frameMs) / 1000;
  const from = w.startSec * 1000 - MAX_SHIFT_SEC * 1000;
  const to = (w.startSec + durationSec) * 1000 + MAX_SHIFT_SEC * 1000;
  // the subtitles' own times around the window, moved so that the window starts at 0 (what estimateSync expects)
  const near = cues.filter((c) => c.end > from && c.start < to).map((c) => ({ ...c, start: c.start - w.startSec * 1000, end: c.end - w.startSec * 1000 }));
  const inside = near.filter((c) => c.start >= 0 && c.start < durationSec * 1000).length;
  if (inside < MIN_CUES) return { startSec: w.startSec, durationSec, cues: inside, offsetMs: 0, confidence: 0, level: "low", trusted: false };
  const e = estimateSync(w.values, near, { frameMs: w.frameMs, ratios: [{ ratio: 1, label: "same timing" }], maxShiftSec: MAX_SHIFT_SEC, windows: 5 });
  return { startSec: w.startSec, durationSec, cues: inside, offsetMs: Math.round(e.offsetMs), confidence: Math.round(e.confidence * 100) / 100, level: e.level, trusted: e.confidence >= TRUSTED_CONFIDENCE };
}

interface Hypothesis {
  ratio: number;
  label: string;
  windows: WindowSync[];
  score: number;
  offsetMs: number;
  confidence: number;
}

function judge(cues: readonly Cue[], windows: readonly SpeechWindow[], ratio: number, label: string): Hypothesis {
  const scaledCues = scaled(cues, ratio);
  const results = windows.map((w) => syncWindow(scaledCues, w));
  const trusted = results.filter((r) => r.trusted);
  const [a, b] = trusted;
  let score = 0;
  let offsetMs = 0;
  let confidence = 0;
  if (a && b) {
    if (Math.abs(a.offsetMs - b.offsetMs) <= AGREE_MS) {
      offsetMs = Math.round((a.offsetMs * a.confidence + b.offsetMs * b.confidence) / (a.confidence + b.confidence));
      confidence = (a.confidence + b.confidence) / 2;
      score = confidence + 0.2; // two places in the film say the same thing
    } else {
      const sure = a.confidence >= b.confidence ? a : b;
      offsetMs = sure.offsetMs;
      confidence = sure.confidence;
      score = sure.confidence - 0.3; // they disagree: this frame rate does not hold across the film
    }
  } else if (a) {
    offsetMs = a.offsetMs;
    confidence = a.confidence;
    score = a.confidence - (windows.length > 1 ? 0.1 : 0);
  }
  return { ratio, label, windows: results, score, offsetMs, confidence };
}

/**
 * Time `cues` to the speech heard in `windows`: the shift that lines the subtitles up with the sound in each window, for
 * the frame rate that makes the windows agree (the same timing unless another standard frame rate is clearly better:
 * a PAL speed-up shows as two windows that disagree by a steady drift). Nothing is moved when no window can be trusted.
 */
export function syncToSpeechWindows(cues: readonly Cue[], windows: readonly SpeechWindow[]): StreamSyncResult {
  const identity = judge(cues, windows, 1, "same timing");
  let best = identity;
  // another frame rate only when the same timing does not hold up and the other one clearly does
  if (windows.length > 1 && identity.score < 0.75) {
    for (const r of FPS_RATIOS) {
      if (r.ratio === 1) continue;
      const h = judge(cues, windows, r.ratio, r.label);
      // it takes both windows agreeing: with this many hypotheses a single lucky peak means nothing
      if (h.score >= 0.75 && h.score > best.score + 0.1) best = h;
    }
  }
  const trustedAny = best.windows.some((x) => x.trusted);
  const level = best.confidence >= 0.65 ? "high" : best.confidence >= 0.45 ? "medium" : "low";
  const round2 = (x: number): number => Math.round(x * 100) / 100;
  if (!trustedAny) {
    return { applied: false, alreadyInSync: false, cues: [...cues], ratio: 1, ratioLabel: "same timing", offsetMs: 0, confidence: round2(best.windows.reduce((m, r) => Math.max(m, r.confidence), 0)), level: "low", windows: best.windows };
  }
  const alreadyInSync = best.ratio === 1 && Math.abs(best.offsetMs) <= 250;
  return {
    applied: !alreadyInSync,
    alreadyInSync,
    cues: alreadyInSync ? [...cues] : applySync(cues, { ratio: best.ratio, offsetMs: best.offsetMs }),
    ratio: best.ratio,
    ratioLabel: best.label,
    offsetMs: best.offsetMs,
    confidence: round2(best.confidence),
    level,
    windows: best.windows,
  };
}
