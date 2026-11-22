/** Timecode helpers shared by the SRT and WebVTT parsers/writers. */

const TC_PART = String.raw`(?:\d{1,3}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?`;

/** Matches "start --> end" (with optional trailing settings, e.g. WebVTT cue settings). */
export const TIMING_LINE = new RegExp(String.raw`^\s*(${TC_PART})\s*-->\s*(${TC_PART})(.*)$`);

/** Parse "HH:MM:SS,mmm", "HH:MM:SS.mmm" or "MM:SS.mmm" into ms. Returns NaN when malformed. */
export function parseTimecode(tc: string): number {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(tc.trim());
  if (!m) return Number.NaN;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const s = Number(m[3]);
  // The fraction is a decimal: ".5" is 500 ms, ".05" is 50 ms.
  const ms = m[4] ? Math.round(Number(`0.${m[4]}`) * 1000) : 0;
  return ((h * 60 + min) * 60 + s) * 1000 + ms;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

function split(ms: number): { h: number; m: number; s: number; ms: number } {
  const total = Math.max(0, Math.round(ms));
  return {
    h: Math.floor(total / 3_600_000),
    m: Math.floor((total % 3_600_000) / 60_000),
    s: Math.floor((total % 60_000) / 1000),
    ms: total % 1000,
  };
}

/** "HH:MM:SS,mmm" (SubRip). */
export function formatSrtTimecode(ms: number): string {
  const p = split(ms);
  return `${pad(p.h, 2)}:${pad(p.m, 2)}:${pad(p.s, 2)},${pad(p.ms, 3)}`;
}

/** "HH:MM:SS.mmm" (WebVTT). */
export function formatVttTimecode(ms: number): string {
  const p = split(ms);
  return `${pad(p.h, 2)}:${pad(p.m, 2)}:${pad(p.s, 2)}.${pad(p.ms, 3)}`;
}
