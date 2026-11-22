import type { Cue } from "../types.js";

/**
 * Subtitle-to-audio alignment (the ffsubsync idea, without the AI): compare
 * when the subtitles say someone is talking with when the audio has speech,
 * by cross-correlating the two on/off signals. Searches a time shift and the
 * usual frame-rate stretch factors (25 <-> 23.976 and friends). Pure maths on
 * arrays, so it runs in Node and in a browser; the audio side is in node/sync.ts.
 */

export interface RatioHypothesis {
  /** Multiplier applied to subtitle times: sub times were made for fps A, the video runs at fps B, ratio = A / B. */
  ratio: number;
  label: string;
}

const hyp = (a: number, b: number): RatioHypothesis => ({ ratio: a / b, label: `${a} -> ${b} fps` });

/** The frame-rate mismatches seen in practice. */
export const FPS_RATIOS: RatioHypothesis[] = [
  { ratio: 1, label: "same timing" },
  hyp(25, 23.976),
  hyp(23.976, 25),
  hyp(24, 23.976),
  hyp(23.976, 24),
  hyp(25, 24),
  hyp(24, 25),
];
/** Rare telecine / PAL-NTSC pairs, tried only when asked. */
export const FPS_RATIOS_EXTENDED: RatioHypothesis[] = [...FPS_RATIOS, hyp(30, 25), hyp(25, 30), hyp(29.97, 23.976), hyp(23.976, 29.97)];

export interface AlignOptions {
  /** Length of one signal frame in ms (the speech signal's resolution). */
  frameMs: number;
  ratios?: readonly RatioHypothesis[];
  /** Largest shift searched in either direction, seconds. Default 90 (less for short audio). */
  maxShiftSec?: number;
  /** Windows used for the consistency check. Default 5. */
  windows?: number;
  /** Cap how long a cue counts as speech: characters / this many per second. Default 20; 0 turns the cap off. */
  speechRateCps?: number;
  /** With the cap on: how long after a cue appears the speech starts, ms. Default 100. */
  cueLeadMs?: number;
  /** Fine-tune a non-trivial frame-rate ratio (default true). */
  refine?: boolean;
}

export interface WindowOffset {
  startSec: number;
  offsetMs: number;
  corr: number;
  /** False when too few cues fall in the window to say anything. */
  informative: boolean;
}

export interface SyncEstimate {
  /** Subtitle time t becomes ratio * t + offsetMs. */
  ratio: number;
  offsetMs: number;
  ratioLabel: string;
  /** 0..1. */
  confidence: number;
  level: "high" | "medium" | "low";
  /** Peak normalised correlation (-1..1). */
  correlation: number;
  /** Peak / strongest rival peak at another shift. */
  prominence: number;
  /** Peak height in standard deviations of the correlation at all other shifts. */
  z: number;
  /** Share of informative windows whose own offset agrees with the global one. */
  consistency: number;
  windows: WindowOffset[];
  /** Correlation of the unchanged timing (ratio 1, best shift), for comparison. */
  identityCorrelation: number;
}

// ------------------------------------------------------------------- FFT

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) {
    re[i] = re[i]! / n;
    im[i] = im[i]! / n;
  }
}

const nextPow2 = (n: number): number => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

/**
 * On/off signal of the subtitles after stretching their times by `ratio`: 1 while someone is speaking.
 * With `cps` a cue counts as speech from `leadMs` after it appears for chars/cps seconds (never past its end):
 * captions stay up for reading time and back-to-back captions leave no gaps, so the cue's own end says little.
 */
export function cueSignal(cues: readonly Cue[], ratio: number, frameMs: number, frames: number, cps?: number, leadMs = 0): Float64Array {
  const s = new Float64Array(frames);
  for (const c of cues) {
    let from = c.start;
    let to = c.end;
    if (cps) {
      const chars = c.text.replace(/<[^>]+>/g, "").length;
      from = Math.min(c.end - 200, c.start + leadMs);
      to = Math.min(c.end, from + Math.max(400, (chars / cps) * 1000));
    }
    const a = Math.floor((from * ratio) / frameMs);
    const b = Math.ceil((to * ratio) / frameMs);
    for (let m = Math.max(0, a); m < Math.min(frames, b); m++) s[m] = 1;
  }
  return s;
}

function zeroMean(x: ArrayLike<number>): { z: Float64Array; norm: number } {
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += x[i]!;
  const mean = sum / Math.max(1, x.length);
  const z = new Float64Array(x.length);
  let sq = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i]! - mean;
    z[i] = v;
    sq += v * v;
  }
  return { z, norm: Math.sqrt(sq) };
}

interface Peak {
  lag: number;
  value: number;
  rival: number;
  /** Peak height in standard deviations of the correlation at the other shifts. */
  z: number;
  corrAtLag: Float64Array;
  maxLag: number;
}

/** Normalised cross-correlation of the audio signal and a cue signal for lags in [-maxLag, +maxLag] frames. */
function correlate(aFft: { re: Float64Array; im: Float64Array; norm: number }, s: Float64Array, size: number, maxLag: number, rivalGuard: number): Peak {
  const { z, norm: sNorm } = zeroMean(s);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(z);
  fft(re, im, false);
  // C = IFFT( FFT(a) * conj(FFT(s)) ): C[L] = sum_m a[m+L] s[m]
  for (let i = 0; i < size; i++) {
    const ar = aFft.re[i]!;
    const ai = aFft.im[i]!;
    const br = re[i]!;
    const bi = -im[i]!;
    re[i] = ar * br - ai * bi;
    im[i] = ar * bi + ai * br;
  }
  fft(re, im, true);
  const denom = Math.max(1e-9, aFft.norm * sNorm);
  const corr = new Float64Array(2 * maxLag + 1);
  let best = -Infinity;
  let bestK = 0;
  for (let k = 0; k <= 2 * maxLag; k++) {
    const lag = k - maxLag;
    const v = re[(lag + size) % size]! / denom;
    corr[k] = v;
    if (v > best) {
      best = v;
      bestK = k;
    }
  }
  let rival = -Infinity;
  for (let k = 0; k <= 2 * maxLag; k++) if (Math.abs(k - bestK) > rivalGuard && corr[k]! > rival) rival = corr[k]!;
  // Parabolic refinement of the peak position.
  let frac = 0;
  if (bestK > 0 && bestK < 2 * maxLag) {
    const y0 = corr[bestK - 1]!;
    const y1 = corr[bestK]!;
    const y2 = corr[bestK + 1]!;
    const d = y0 - 2 * y1 + y2;
    if (d < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / d));
  }
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let k = 0; k <= 2 * maxLag; k++) {
    if (Math.abs(k - bestK) <= rivalGuard) continue;
    n += 1;
    sum += corr[k]!;
    sq += corr[k]! * corr[k]!;
  }
  const mean = n ? sum / n : 0;
  const sd = n ? Math.sqrt(Math.max(1e-12, sq / n - mean * mean)) : 1;
  return { lag: bestK - maxLag + frac, value: best, rival: Number.isFinite(rival) ? rival : 0, z: (best - mean) / sd, corrAtLag: corr, maxLag };
}

/** Local offset of one time window: direct correlation over a narrow lag range around the global lag. */
function windowOffset(a: Float64Array, s: Float64Array, from: number, to: number, centreLag: number, span: number): { lag: number; corr: number } {
  let best = -Infinity;
  let bestLag = centreLag;
  let aSq = 0;
  let sSq = 0;
  for (let m = from; m < to; m++) {
    aSq += a[m]! * a[m]!;
    sSq += s[m]! * s[m]!;
  }
  const denom = Math.max(1e-9, Math.sqrt(aSq * sSq));
  for (let lag = centreLag - span; lag <= centreLag + span; lag++) {
    let sum = 0;
    for (let m = from; m < to; m++) {
      const j = m + lag;
      if (j >= 0 && j < a.length) sum += a[j]! * s[m]!;
    }
    if (sum > best) {
      best = sum;
      bestLag = lag;
    }
  }
  return { lag: bestLag, corr: best / denom };
}

/**
 * Estimate the time shift and frame-rate stretch that make the subtitles match
 * the speech in the audio. `speech` is the audio's speech-activity signal
 * (0..1 per frame of `opts.frameMs`).
 */
export function estimateSync(speech: ArrayLike<number>, cues: readonly Cue[], opts: AlignOptions): SyncEstimate {
  const frame = opts.frameMs;
  const N = speech.length;
  const durSec = (N * frame) / 1000;
  const maxLag = Math.max(10, Math.min(Math.floor(((opts.maxShiftSec ?? 90) * 1000) / frame), Math.floor(N * 0.3)));
  const size = nextPow2(N + maxLag + 8);
  const { z: aZ, norm: aNorm } = zeroMean(speech);
  const aRe = new Float64Array(size);
  const aIm = new Float64Array(size);
  aRe.set(aZ);
  fft(aRe, aIm, false);
  const aFft = { re: aRe, im: aIm, norm: aNorm };
  const guard = Math.round(1500 / frame);
  const cps = opts.speechRateCps === 0 ? undefined : (opts.speechRateCps ?? 20);
  const lead = opts.cueLeadMs ?? 100;

  const ratios = opts.ratios ?? FPS_RATIOS;
  let identity: Peak | undefined;
  const peaks: Array<{ h: RatioHypothesis; p: Peak }> = [];
  for (const h of ratios) {
    const p = correlate(aFft, cueSignal(cues, h.ratio, frame, N, cps, lead), size, maxLag, guard);
    peaks.push({ h, p });
    if (h.ratio === 1) identity = p;
  }
  peaks.sort((x, y) => y.p.value - x.p.value);
  let chosen = peaks[0]!;
  // Occam: leave the frame rate alone unless another one is clearly better.
  if (identity && chosen.h.ratio !== 1 && chosen.p.value < identity.value * 1.12 + 0.005) chosen = peaks.find((x) => x.h.ratio === 1)!;
  let { h, p } = chosen;
  const identityCorr = identity?.value ?? p.value;

  // The standard ratios are 0.1% apart (24 vs 23.976); refine around a non-trivial one so a short clip does not pick the wrong neighbour.
  if (h.ratio !== 1 && durSec >= 45 && opts.refine !== false) {
    const base = h.ratio;
    const probes: Array<{ d: number; p: Peak }> = [{ d: 0, p }];
    for (const d of [-0.0015, -0.001, -0.0005, 0.0005, 0.001, 0.0015]) probes.push({ d, p: correlate(aFft, cueSignal(cues, base * (1 + d), frame, N, cps, lead), size, maxLag, guard) });
    probes.sort((x, y) => y.p.value - x.p.value);
    const top = probes[0]!;
    let d = top.d;
    const left = probes.find((x) => Math.abs(x.d - (top.d - 0.0005)) < 1e-9);
    const right = probes.find((x) => Math.abs(x.d - (top.d + 0.0005)) < 1e-9);
    if (left && right) {
      const den = left.p.value - 2 * top.p.value + right.p.value;
      if (den < 0) d = top.d + Math.max(-0.0005, Math.min(0.0005, (0.5 * (left.p.value - right.p.value)) / den * 0.0005));
    }
    // On a short clip the correlation is nearly flat across such small ratio changes; only accept a clear improvement.
    if ((top.d !== 0 || d !== 0) && top.p.value >= p.value * 1.04) {
      const ratio = base * (1 + d);
      p = correlate(aFft, cueSignal(cues, ratio, frame, N, cps, lead), size, maxLag, guard);
      h = { ratio, label: `${h.label}${Math.abs(d) > 0.00005 ? `, fine-tuned ${(d * 100).toFixed(3)}%` : ""}` };
    }
  }
  const offsetMs = p.lag * frame;

  // Window check: does the same shift hold across the file?
  const sChosen = cueSignal(cues, h.ratio, frame, N, cps, lead);
  const K = Math.max(1, Math.min(opts.windows ?? 5, Math.floor(durSec / 25)));
  const windows: WindowOffset[] = [];
  const winLen = Math.floor(N / K);
  for (let w = 0; w < K; w++) {
    const from = w * winLen;
    const to = w === K - 1 ? N : from + winLen;
    let on = 0;
    for (let m = from; m < to; m++) if (sChosen[m]! > 0 && (m === from || sChosen[m - 1]! === 0)) on += 1;
    const local = windowOffset(aZ, zeroMean(sChosen).z, from, to, Math.round(p.lag), Math.round(3000 / frame));
    windows.push({ startSec: (from * frame) / 1000, offsetMs: local.lag * frame, corr: local.corr, informative: on >= 6 });
  }
  const info = windows.filter((x) => x.informative);
  const agree = info.filter((x) => Math.abs(x.offsetMs - offsetMs) <= 600).length;
  const consistency = info.length ? agree / info.length : 0;

  const prominence = p.rival > 0 ? p.value / p.rival : p.value > 0 ? 3 : 0;
  const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
  const confidence = clamp01(0.4 * clamp01((p.z - 4.5) / 6) + 0.3 * clamp01((prominence - 1.05) / 0.4) + 0.15 * clamp01((p.value - 0.05) / 0.15) + 0.15 * consistency);
  const level: SyncEstimate["level"] = confidence >= 0.65 ? "high" : confidence >= 0.45 ? "medium" : "low";
  return {
    ratio: h.ratio,
    offsetMs,
    ratioLabel: h.label,
    confidence,
    level,
    correlation: p.value,
    z: p.z,
    prominence,
    consistency,
    windows,
    identityCorrelation: identityCorr,
  };
}

/** Apply an estimate: every time becomes ratio * time + offset. Cues pushed before zero are clipped or dropped. */
export function applySync(cues: readonly Cue[], est: Pick<SyncEstimate, "ratio" | "offsetMs">): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    const start = Math.round(c.start * est.ratio + est.offsetMs);
    const end = Math.round(c.end * est.ratio + est.offsetMs);
    if (end <= 0) continue;
    out.push({ ...c, start: Math.max(0, start), end: Math.max(1, end) });
  }
  return out.map((c, i) => ({ ...c, id: i + 1 }));
}

/** Shift and/or stretch cues (used to build test cases and by the "earlier / later" nudge). */
export function transformCues(cues: readonly Cue[], ratio: number, offsetMs: number): Cue[] {
  return cues.map((c) => ({ ...c, start: Math.round(c.start * ratio + offsetMs), end: Math.round(c.end * ratio + offsetMs) }));
}
