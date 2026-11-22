import type { Cue } from "../types.js";
import { type AlignOptions, type SyncEstimate, applySync, cueSignal, estimateSync } from "./align.js";

/**
 * Timing from another subtitle track instead of from the audio. A web video has no file to fingerprint and its sound
 * cannot be read, but the page often carries SOME subtitle track (any language). Two tracks of the same video switch
 * "someone is talking" on and off at the same moments whatever language they are in, so the same cross-correlation
 * that matches subtitles to the audio (align.ts) matches a found subtitle to the page's track: shift, frame-rate ratio,
 * and a confidence that says whether to trust it. Pure maths, no Node APIs.
 */

export interface ReferenceAlignOptions extends Partial<Pick<AlignOptions, "ratios" | "maxShiftSec" | "windows">> {
  /** Signal resolution, ms. Default 50 (two caption tracks need no audio-level precision). */
  frameMs?: number;
  /** Apply the correction when confidence reaches this (0..1). Default 0.55. */
  minConfidenceToApply?: number;
  /** A shift smaller than this (ms) with no frame-rate change counts as already in sync. Default 250. */
  toleranceMs?: number;
}

export interface ReferenceAlignment {
  /** The cues after the correction (unchanged when nothing was applied). */
  cues: Cue[];
  estimate: SyncEstimate;
  applied: boolean;
  alreadyInSync: boolean;
  /** The timing could not be confirmed: the person should be told and offered the earlier / later buttons. */
  timingUncertain: boolean;
}

/** A track is useful as a timing reference when it has enough lines spread over enough time. */
export function usableReference(reference: readonly Pick<Cue, "start" | "end">[]): boolean {
  if (reference.length < 25) return false;
  const first = Math.min(...reference.map((c) => c.start));
  const last = Math.max(...reference.map((c) => c.end));
  return last - first >= 120_000;
}

/** Move and stretch `cues` so that they speak when `reference` does. */
export function alignToReference(reference: readonly Cue[], cues: readonly Cue[], o: ReferenceAlignOptions = {}): ReferenceAlignment {
  const frameMs = o.frameMs ?? 50;
  const span = Math.max(...reference.map((c) => c.end), ...cues.map((c) => c.end), 1000);
  const frames = Math.ceil((span * 1.1 + 4000) / frameMs);
  // the reference is turned into the same kind of signal the candidate gets inside estimateSync (reading-time capped)
  const speech = cueSignal(reference, 1, frameMs, frames, 20, 100);
  const estimate = estimateSync(speech, cues, {
    frameMs,
    ...(o.ratios ? { ratios: o.ratios } : {}),
    ...(o.maxShiftSec !== undefined ? { maxShiftSec: o.maxShiftSec } : {}),
    ...(o.windows !== undefined ? { windows: o.windows } : {}),
  });
  const tol = o.toleranceMs ?? 250;
  const alreadyInSync = estimate.ratio === 1 && Math.abs(estimate.offsetMs) <= tol;
  const confident = estimate.confidence >= (o.minConfidenceToApply ?? 0.55);
  const applied = confident && !alreadyInSync;
  return {
    cues: applied ? applySync(cues, estimate) : [...cues],
    estimate,
    applied,
    alreadyInSync: alreadyInSync && confident,
    timingUncertain: estimate.level !== "high",
  };
}
