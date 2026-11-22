import { spawn } from "node:child_process";
import { type AlignOptions, type SyncEstimate, applySync, estimateSync } from "../search/align.js";
import type { Cue } from "../types.js";
import { FfmpegMissingError, ffmpegPath, probeMedia } from "./probe.js";

/**
 * The audio side of subtitle syncing: decode the video's audio with ffmpeg,
 * turn it into a speech-activity signal, and hand it to estimateSync
 * (search/align.ts). No AI and no network: one ffmpeg pass.
 */

export interface SpeechActivity {
  /** Signal frame length in ms. */
  frameMs: number;
  /** 0..1 per frame: how speech-like the audio is. */
  values: Float32Array;
  /** Seconds of audio analysed. */
  durationSec: number;
  startSec: number;
}

export interface SpeechActivityOptions {
  frameMs?: number;
  /** Audio stream number (0-based among audio streams). Default 0. */
  audioStream?: number;
  startSec?: number;
  /** Analyse at most this many seconds from startSec. Default: to the end. */
  durationSec?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onProgress?: (fraction: number) => void;
  /** Options for ffmpeg's input, put before -i (a web address: the player's headers, the protocol whitelist, a time limit). */
  inputArgs?: readonly string[];
}

const RATE = 8000;

/** Per-frame level in dB of the speech band (200-3400 Hz) of the chosen audio stream. */
export async function extractFrameLevels(mediaPath: string, o: SpeechActivityOptions = {}): Promise<{ frameMs: number; db: Float32Array; startSec: number }> {
  const env = o.env ?? process.env;
  const frameMs = o.frameMs ?? 20;
  const frameSamples = Math.round((RATE * frameMs) / 1000);
  const startSec = Math.max(0, o.startSec ?? 0);
  const args = [
    "-hide_banner", "-nostdin", "-v", "error",
    ...(o.inputArgs ?? []),
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    ...(o.durationSec !== undefined ? ["-t", o.durationSec.toFixed(3)] : []),
    "-i", mediaPath,
    "-map", `0:a:${o.audioStream ?? 0}`,
    "-vn", "-sn", "-dn",
    "-ac", "1", "-ar", String(RATE),
    "-af", "highpass=f=200,lowpass=f=3400",
    "-f", "s16le", "pipe:1",
  ];
  let total = 0;
  if (o.onProgress) {
    try {
      const info = await probeMedia(mediaPath, env);
      total = Math.max(0, Math.min(info.durationSec - startSec, o.durationSec ?? Infinity));
    } catch {
      /* progress is optional */
    }
  }
  const db: number[] = [];
  let carry: Buffer = Buffer.alloc(0);
  let acc = 0;
  let accN = 0;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegPath(env), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal: o.signal, env });
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString("utf8")).slice(-4000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const even = buf.length - (buf.length % 2);
      for (let i = 0; i < even; i += 2) {
        const x = buf.readInt16LE(i) / 32768;
        acc += x * x;
        if (++accN === frameSamples) {
          db.push(10 * Math.log10(acc / frameSamples + 1e-10));
          acc = 0;
          accN = 0;
        }
      }
      carry = buf.subarray(even);
      if (o.onProgress && total > 0) o.onProgress(Math.min(1, (db.length * frameMs) / 1000 / total));
    });
    child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new FfmpegMissingError(ffmpegPath(env)) : e));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}: ${err.trim().split(/\r?\n/).slice(-3).join(" | ")}`))));
  });
  if (db.length === 0) throw new Error("No audio could be decoded from this file.");
  return { frameMs, db: Float32Array.from(db), startSec };
}

/** Speech-activity signal of a media file (levels from extractFrameLevels, mapped by dbToActivity). */
export async function extractSpeechActivity(mediaPath: string, o: SpeechActivityOptions = {}): Promise<SpeechActivity> {
  const lv = await extractFrameLevels(mediaPath, o);
  return { frameMs: lv.frameMs, values: dbToActivity(lv.db), durationSec: (lv.db.length * lv.frameMs) / 1000, startSec: lv.startSec };
}

function smooth(a: ArrayLike<number>, k: number): Float32Array {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) {
    let s = 0;
    let n = 0;
    for (let j = -k; j <= k; j++) {
      const v = a[i + j];
      if (v !== undefined) {
        s += v;
        n += 1;
      }
    }
    out[i] = s / n;
  }
  return out;
}

function percentile(a: ArrayLike<number>, p: number): number {
  const sorted = Float32Array.from(a as ArrayLike<number>).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/**
 * Level in dB -> 0..1 speech-likelihood. Two cues are multiplied: loudness against the file's own noise floor and speech
 * level, and syllable-rate modulation (speech flickers by several dB within a few hundred ms, a steady music bed does not).
 * Tuned on the bake-off clips, including a narrated video with music underneath.
 */
export function dbToActivity(db: Float32Array): Float32Array {
  const floor = percentile(db, 0.1);
  const ceil = Math.max(percentile(db, 0.92), floor + 3);
  const loud = smooth(db.map((x) => Math.max(0, Math.min(1, (x - floor) / (ceil - floor)))), 2);
  const env = smooth(db, 1);
  const slow = smooth(db, 15);
  const mod = smooth(env.map((x, i) => Math.abs(x - slow[i]!)), 5);
  const hi = Math.max(percentile(mod, 0.92), 1);
  const out = new Float32Array(db.length);
  for (let i = 0; i < db.length; i++) out[i] = Math.sqrt(loud[i]! * Math.max(0, Math.min(1, mod[i]! / hi)));
  return out;
}

export interface SyncOptions extends Partial<Pick<AlignOptions, "ratios" | "maxShiftSec" | "windows">> {
  audioStream?: number;
  /** Analyse only this many seconds from the start (default: the whole file). */
  analyzeSec?: number;
  /** Apply the correction when confidence reaches this (0..1). Default 0.55. */
  minConfidenceToApply?: number;
  /** A shift smaller than this (ms) with no frame-rate change counts as already in sync. Default 60. */
  toleranceMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onProgress?: (fraction: number) => void;
  /** Reuse an earlier extractSpeechActivity() result. */
  speech?: SpeechActivity;
}

export interface SyncResult {
  /** The cues after the correction (unchanged when nothing was applied). */
  cues: Cue[];
  estimate: SyncEstimate;
  /** True when the cues were moved or stretched. */
  applied: boolean;
  /** The subtitles were already in sync (within tolerance). */
  alreadyInSync: boolean;
  /** True when the timing could not be confirmed: the user should be told. */
  timingUncertain: boolean;
  analysisMs: number;
  analysedSec: number;
}

/** Sync cues to the speech in a media file's audio. */
export async function syncSubtitleToMedia(cues: readonly Cue[], mediaPath: string, o: SyncOptions = {}): Promise<SyncResult> {
  const t0 = Date.now();
  const speech =
    o.speech ??
    (await extractSpeechActivity(mediaPath, {
      ...(o.audioStream !== undefined ? { audioStream: o.audioStream } : {}),
      ...(o.analyzeSec !== undefined ? { durationSec: o.analyzeSec } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.env ? { env: o.env } : {}),
      ...(o.onProgress ? { onProgress: o.onProgress } : {}),
    }));
  const estimate = estimateSync(speech.values, cues, {
    frameMs: speech.frameMs,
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
    analysisMs: Date.now() - t0,
    analysedSec: speech.durationSec,
  };
}
