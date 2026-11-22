export interface Silence {
  /** seconds */
  start: number;
  end: number;
}

export interface Chunk {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  /** Estimated encoded size at the planned bitrate. */
  estBytes: number;
}

export interface PlanChunksOptions {
  durationSec: number;
  /** Silence intervals (ffmpeg silencedetect), seconds. Cuts snap to these. */
  silences?: readonly Silence[];
  /** Length of the first chunk so playback can start early. Default 300 (5 min). 0 = no special first chunk (even split). */
  firstChunkSec?: number;
  /** Longest later chunk. Default 1800 (30 min). Lower it for slow ASR models (providers time out around 60 s per request). */
  maxChunkSec?: number;
  /** Hard size cap per chunk in bytes. Default 22,000,000 (the API limit is 25 MB; margin for container overhead). */
  maxBytes?: number;
  /** Encoded bitrate used for the size estimate. Default 32 kbps. */
  bitrateKbps?: number;
  /** Do not leave a final chunk shorter than this. Default 20 s. */
  minChunkSec?: number;
}

/** Ogg Opus container overhead on top of the raw bitrate. */
const CONTAINER_OVERHEAD = 1.06;

export function bytesPerSecond(bitrateKbps: number): number {
  return ((bitrateKbps * 1000) / 8) * CONTAINER_OVERHEAD;
}

/** Longest chunk (seconds) allowed by both the length and the size caps. */
export function effectiveMaxChunkSec(o: Pick<PlanChunksOptions, "maxChunkSec" | "maxBytes" | "bitrateKbps">): number {
  const bps = bytesPerSecond(o.bitrateKbps ?? 32);
  const bySize = Math.floor((o.maxBytes ?? 22_000_000) / bps);
  return Math.max(30, Math.min(o.maxChunkSec ?? 1800, bySize));
}

/** Pick the cut near `target` inside [lo, hi]: the silence whose middle is closest, with a bonus for longer silences. */
function snap(target: number, lo: number, hi: number, silences: readonly Silence[]): number {
  let best: number | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const s of silences) {
    const mid = (s.start + s.end) / 2;
    if (mid < lo || mid > hi) continue;
    const score = Math.abs(mid - target) - Math.min(s.end - s.start, 3) * 5;
    if (score < bestScore) {
      bestScore = score;
      best = mid;
    }
  }
  return best ?? Math.min(hi, Math.max(lo, target));
}

/**
 * Plan audio chunks for transcription.
 *
 * The first chunk is short (~5 min) so the first subtitles come back fast and
 * playback can start; the rest is split evenly into the fewest chunks that
 * respect the length and size caps, and every cut is moved to the nearest
 * silence so no word is split. Chunks are contiguous and cover [0, duration].
 */
export function planChunks(o: PlanChunksOptions): Chunk[] {
  const duration = o.durationSec;
  if (!(duration > 0)) return [];
  const silences = o.silences ?? [];
  const bps = bytesPerSecond(o.bitrateKbps ?? 32);
  const maxChunk = effectiveMaxChunkSec(o);
  const first = Math.max(30, o.firstChunkSec ?? 300);
  const minChunk = o.minChunkSec ?? 20;

  // firstChunkSec: 0 means "no special first chunk": an even split of everything (used for the rest of a film
  // after its first chunk has already been sent).
  const noFirst = o.firstChunkSec === 0;
  const cuts: number[] = [];
  const singleChunk = noFirst ? duration <= maxChunk : duration <= Math.min(maxChunk, first * 1.4);
  if (!singleChunk) {
    let base = 0;
    if (!noFirst) {
      const firstWindow = Math.min(60, first * 0.25);
      base = snap(first, Math.max(minChunk, first - firstWindow), Math.min(first + firstWindow, maxChunk), silences);
      cuts.push(base);
    }
    const remaining = duration - base;
    const n = Math.max(1, Math.ceil(remaining / maxChunk));
    const target = remaining / n;
    for (let k = 1; k < n; k++) {
      const prev = cuts.length ? (cuts[cuts.length - 1] as number) : 0;
      const ideal = base + k * target;
      const window = Math.min(90, target * 0.2);
      // the chunks after this cut (n - k of them) must still fit under maxChunk
      const lo = Math.max(prev + minChunk, ideal - window, duration - (n - k) * maxChunk);
      const hi = Math.min(prev + maxChunk, ideal + window, duration - minChunk);
      if (hi < lo) {
        cuts.push(Math.min(Math.max(ideal, lo), prev + maxChunk)); // no room to search: hard cut at the nearest legal point
        continue;
      }
      cuts.push(snap(ideal, lo, hi, silences));
    }
  }

  const bounds = [0, ...cuts, duration];
  const chunks: Chunk[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const startSec = bounds[i] as number;
    const endSec = bounds[i + 1] as number;
    const durationSec = endSec - startSec;
    chunks.push({ index: i, startSec, endSec, durationSec, estBytes: Math.ceil(durationSec * bps) });
  }
  // A leftover sliver is glued to its neighbour when the caps allow it.
  const last = chunks[chunks.length - 1] as Chunk;
  if (chunks.length > 1 && last.durationSec < minChunk) {
    const prev = chunks[chunks.length - 2] as Chunk;
    if (prev.durationSec + last.durationSec <= maxChunk) {
      prev.endSec = last.endSec;
      prev.durationSec += last.durationSec;
      prev.estBytes = Math.ceil(prev.durationSec * bps);
      chunks.pop();
    }
  }
  return chunks;
}
