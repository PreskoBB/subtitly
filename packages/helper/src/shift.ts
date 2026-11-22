import type { Cue } from "@subtitly/core";

/** Move every cue by deltaMs (positive = later). Cues pushed before the start are cut, ids stay in order from 1. */
export function shiftCues(cues: readonly Cue[], deltaMs: number): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const end = c.end + deltaMs;
    if (end <= 0) continue;
    out.push({ ...c, start: Math.max(0, c.start + deltaMs), end });
  }
  return out.map((c, i) => ({ ...c, id: i + 1 }));
}

/** The nudge steps are half a second; the total stays within a sensible range. */
export const SHIFT_STEP_MS = 500;
export const SHIFT_LIMIT_MS = 60_000;
