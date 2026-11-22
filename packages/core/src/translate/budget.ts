import { visibleLength } from "../formats/text.js";
import type { Cue } from "../types.js";

/**
 * A character budget for every cue: what a viewer can read in the time the cue can be on screen, at the
 * reading-speed limit, never more than two lines of 42 characters. The translator gets it as `max` and is told to
 * condense to fit; a cue that still comes back over is asked once more, alone (translate/shorten.ts).
 */
export interface BudgetOptions {
  /** Reading speed ceiling in characters per second. Default 17. */
  maxCps?: number;
  maxCharsPerLine?: number;
  maxLines?: number;
  /** A cue is shown at least this long (so a very short cue still has this much time). Default 1000. */
  minDurationMs?: number;
  /** A cue is never shown longer than this. Default 7000. */
  maxDurationMs?: number;
  /** The silence kept between two cues: the time up to the next cue minus this can be used. Default 80. */
  minGapMs?: number;
  /** No budget is ever lower than this, so a one-word cue can still hold a word. Default 12. */
  floorChars?: number;
}

/** Characters a viewer has to read: line breaks do not count. */
export const readableLength = (text: string): number => visibleLength(text.replace(/\n/g, ""));

/** The budget (characters) of every cue, by cue id. */
export function cueBudgets(cues: readonly Cue[], o: BudgetOptions = {}): Map<number, number> {
  const cps = o.maxCps ?? 17;
  const cap = (o.maxCharsPerLine ?? 42) * (o.maxLines ?? 2);
  const minMs = o.minDurationMs ?? 1000;
  const maxMs = o.maxDurationMs ?? 7000;
  const gap = o.minGapMs ?? 80;
  const floor = o.floorChars ?? 12;
  const out = new Map<number, number>();
  cues.forEach((c, i) => {
    const next = cues[i + 1];
    const own = Math.max(0, c.end - c.start);
    const room = next && next.start >= c.start ? Math.max(0, next.start - gap - c.start) : own;
    const span = Math.min(maxMs, Math.max(minMs, own, room));
    out.set(c.id, Math.max(floor, Math.min(cap, Math.floor((span / 1000) * cps))));
  });
  return out;
}

/** True when `text` is more than `tolerance` (30% by default) over its budget. */
export function overBudget(text: string, budget: number, tolerance = 0.3): boolean {
  return readableLength(text) > budget * (1 + tolerance);
}
