import { visibleLength } from "../formats/text.js";
import type { Cue } from "../types.js";

export interface TimingOptions {
  /** A cue is shown at least this long when the following gap allows. Default 1000. */
  minDurationMs?: number;
  /** Extension for reading speed never goes beyond this. Default 7000. */
  maxDurationMs?: number;
  /** Minimum silence between two cues. Default 80. */
  minGapMs?: number;
  /** Reading speed ceiling in characters per second. Default 17. */
  maxCps?: number;
  /** Extend cues that read too fast (cps > maxCps) into the following gap. Default true. */
  extendForReading?: boolean;
  /**
   * A cue that is still shorter than its readable time after using the gap may borrow from the NEXT cue
   * when that one has spare time above its own readable time: the boundary moves later by at most this
   * many ms (the next cue's start shifts, never beyond this, never into an overlap). 0 turns it off. Default 500.
   */
  borrowMaxMs?: number;
  /**
   * Leave cues that share the screen on purpose alone (a sign while someone talks, two speakers at once): players show
   * both. Without it every cue ends before the next one starts, whatever the source says. Default false.
   */
  keepOverlaps?: boolean;
}

export const TIMING_DEFAULTS = {
  minDurationMs: 1000,
  maxDurationMs: 7000,
  minGapMs: 80,
  maxCps: 17,
  extendForReading: true,
  borrowMaxMs: 500,
  keepOverlaps: false,
} as const;

/** Characters that count for reading speed: visible characters, newlines excluded. */
export function readingChars(text: string): number {
  return visibleLength(text.replace(/\n/g, ""));
}

/** Characters per second of a cue as currently timed. */
export function cps(cue: Pick<Cue, "start" | "end" | "text">): number {
  const secs = Math.max(1, cue.end - cue.start) / 1000;
  return readingChars(cue.text) / secs;
}

const MIN_VISIBLE_MS = 200;
/** Two cues on screen together this long are meant to be: careless timing overlaps by a few frames. */
const SHARED_SCREEN_MS = 500;

/** Captions typed live roll: every line stays up while the next ones come. More than this share of overlaps is that, and no scene. */
const ROLLING_SHARE = 0.4;

/** Does `cue` run on beside `next` on purpose: for half a second, or for half of the shorter one? */
function sharesScreen(cue: Cue, next: Cue): boolean {
  const both = Math.min(cue.end, next.end) - next.start;
  return next.start >= cue.start && both > 0 && (both >= SHARED_SCREEN_MS || both * 2 >= Math.min(cue.end - cue.start, next.end - next.start));
}

/**
 * Re-time cues without touching their text or order:
 *  - extend too-short / too-fast cues into the silence that follows them (up
 *    to the next cue minus `minGapMs`; never into the next cue);
 *  - when a cue is still shorter than its readable time because the next cue
 *    starts right after it (back-to-back source cues), borrow time from that
 *    next cue if it has spare time above its own readable time: the boundary
 *    moves later by at most `borrowMaxMs` (the next cue's start shifts);
 *  - shave a cue that touches or overlaps its successor so the gap is at least
 *    `minGapMs` (with `keepOverlaps`, not one that runs beside its successor on purpose).
 * Start times move only by that borrow (never more than `borrowMaxMs`, never into an overlap). Returns new cue objects.
 */
export function normalizeTiming(cues: readonly Cue[], opts: TimingOptions = {}): Cue[] {
  const o = { ...TIMING_DEFAULTS, ...stripUndefined(opts) };
  const out: Cue[] = [];
  const work: Cue[] = cues.map((c) => ({ ...c }));
  const wantOf = (c: Cue): number => {
    const readMs = o.extendForReading ? Math.ceil((readingChars(c.text) / o.maxCps) * 1000) : 0;
    return Math.min(Math.max(o.minDurationMs, readMs), o.maxDurationMs);
  };
  const shared = o.keepOverlaps ? cues.filter((c, i) => i + 1 < cues.length && sharesScreen(c, cues[i + 1] as Cue)).length : 0;
  const keepOverlaps = shared > 0 && (cues.length < 10 || shared / cues.length <= ROLLING_SHARE);
  for (let i = 0; i < work.length; i++) {
    const cue = work[i] as Cue;
    const next = work[i + 1];
    if (keepOverlaps && next && sharesScreen(cue, next)) {
      out.push({ ...cue });
      continue;
    }
    const wantMs = wantOf(cue);
    const desiredEnd = Math.max(cue.end, cue.start + wantMs);
    let limit = next && next.start >= cue.start ? next.start - o.minGapMs : Number.POSITIVE_INFINITY;
    if (next && next.start >= cue.start && o.borrowMaxMs > 0 && cue.start + wantMs > cue.end && limit < cue.start + wantMs) {
      const spare = next.end - next.start - wantOf(next);
      const shift = Math.min(cue.start + wantMs - limit, spare, o.borrowMaxMs, next.end - next.start - MIN_VISIBLE_MS);
      if (shift > 0) {
        next.start += shift;
        limit += shift;
      }
    }
    let end = Math.min(desiredEnd, limit);
    if (end < cue.end) {
      // gap to the next cue is below the minimum: shave, but keep the cue visible
      end = Math.max(limit, Math.min(cue.end, cue.start + MIN_VISIBLE_MS));
    }
    if (end - cue.start < MIN_VISIBLE_MS) {
      // a cue is never zero-length: when the next one starts (almost) at the same moment, the next one moves later
      // (borrowMaxMs 0 means no start may move: then the cue keeps what little time it has)
      if (next && o.borrowMaxMs > 0) {
        end = cue.start + MIN_VISIBLE_MS;
        if (next.start < end + o.minGapMs) {
          next.start = Math.min(end + o.minGapMs, next.start + o.borrowMaxMs, Math.max(next.start, next.end - MIN_VISIBLE_MS));
          if (next.end < next.start + MIN_VISIBLE_MS) next.end = next.start + MIN_VISIBLE_MS;
          end = Math.min(end, Math.max(cue.end, next.start - o.minGapMs));
        }
      } else if (!next) {
        end = cue.start + MIN_VISIBLE_MS;
      }
    }
    out.push({ ...cue, end });
  }
  return out;
}

export function stripUndefined<T extends object>(o: T): Partial<T> {
  const r: Partial<T> = {};
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] !== undefined) r[k] = o[k];
  return r;
}
