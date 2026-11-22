import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Chunk, Silence } from "../asr/chunks.js";
import { FfmpegMissingError, type MediaInfo, ffmpegPath, probeMedia } from "./probe.js";
import { runChecked } from "./proc.js";

/**
 * Parse ffmpeg `silencedetect` log lines into intervals (seconds).
 * Handles "silence_start: 12.3", "silence_end: 15.2 | silence_duration: 2.9",
 * negative/zero starts and a final start with no end (closed at `durationSec`).
 */
export function parseSilenceDetect(lines: Iterable<string>, durationSec?: number): Silence[] {
  const out: Silence[] = [];
  let open: number | undefined;
  for (const line of lines) {
    const s = /silence_start:\s*(-?[\d.]+(?:e[-+]?\d+)?)/i.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /silence_end:\s*(-?[\d.]+(?:e[-+]?\d+)?)/i.exec(line);
    if (e) {
      const end = Number(e[1]);
      const start = open ?? Math.max(0, end - Number(/silence_duration:\s*([\d.]+)/i.exec(line)?.[1] ?? 0));
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) out.push({ start, end });
      open = undefined;
    }
  }
  if (open !== undefined && durationSec !== undefined && durationSec > open) out.push({ start: open, end: durationSec });
  return out;
}

export interface PrepareAudioOptions {
  /** Directory for the encoded audio. Created if missing. Default: SUBTITLY_WORK_DIR, else the OS temp dir. */
  workDir: string;
  /** Opus bitrate in kbps. Default 32 (2 h of film is about 29 MB in total). */
  bitrateKbps?: number;
  /** Which audio stream (0-based among audio streams). Default 0. */
  audioStream?: number;
  /** silencedetect noise floor. Default "-35dB". */
  silenceNoise?: string;
  /** Minimum silence length in seconds. Default 0.4. */
  silenceMinSec?: number;
  /** Encode only the section starting here (seconds). Silence times are then relative to this point. Default 0. */
  startSec?: number;
  /** Encode at most this many seconds from startSec. Default: to the end. */
  durationSec?: number;
  /** An earlier probeMedia() result for the same file, to skip the second probe. */
  info?: MediaInfo;
  /** 0..1 progress of the encode. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

let fileCounter = 0;

export interface PreparedAudio {
  /** Path of the encoded audio (Ogg Opus, mono, 16 kHz). */
  file: string;
  /** Length of the encoded section in seconds. */
  durationSec: number;
  /** Where the section starts in the source media (0 for a whole-file encode). */
  startSec: number;
  silences: Silence[];
  bitrateKbps: number;
}

/**
 * One ffmpeg pass: decode the chosen audio stream, downmix to mono 16 kHz,
 * encode Ogg Opus, and run silencedetect on the same decoded signal.
 * With startSec / durationSec only that section is read, which is how the first
 * five minutes of a film can be sent to ASR before the rest is even decoded.
 */
export async function prepareAudio(mediaPath: string, o: PrepareAudioOptions): Promise<PreparedAudio> {
  const env = o.env ?? process.env;
  await mkdir(o.workDir, { recursive: true });
  const info = o.info ?? (await probeMedia(mediaPath, env));
  if (info.audio.length === 0) throw new Error("This file has no audio track.");
  const stream = o.audioStream ?? 0;
  if (stream < 0 || stream >= info.audio.length) throw new Error(`Audio track ${stream} does not exist: the file has ${info.audio.length} audio track(s).`);
  const bitrate = o.bitrateKbps ?? 32;
  const file = join(o.workDir, `audio-${process.pid}-${Date.now()}-${++fileCounter}.ogg`);
  const silenceLines: string[] = [];
  const startSec = Math.max(0, o.startSec ?? 0);
  let dur = info.durationSec > 0 ? Math.max(0, info.durationSec - startSec) : 0;
  if (o.durationSec !== undefined && dur > 0) dur = Math.min(dur, o.durationSec);
  else if (o.durationSec !== undefined) dur = o.durationSec;
  const args = [
    "-hide_banner",
    "-nostdin",
    "-y",
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    ...(o.durationSec !== undefined ? ["-t", o.durationSec.toFixed(3)] : []),
    "-i",
    mediaPath,
    "-map",
    `0:a:${stream}`,
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-af",
    `silencedetect=noise=${o.silenceNoise ?? "-35dB"}:d=${o.silenceMinSec ?? 0.4}`,
    "-c:a",
    "libopus",
    "-b:a",
    `${bitrate}k`,
    "-application",
    "voip",
    "-f",
    "ogg",
    "-progress",
    "pipe:1",
    "-nostats",
    file,
  ];
  try {
    await runChecked(ffmpegPath(env), args, {
      signal: o.signal,
      onStderrLine: (line) => {
        if (line.includes("silencedetect")) silenceLines.push(line);
      },
      onStdoutLine: (line) => {
        if (!o.onProgress || dur <= 0) return;
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m) o.onProgress(Math.min(1, Number(m[1]) / 1_000_000 / dur));
      },
    });
  } catch (e) {
    await rm(file, { force: true });
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new FfmpegMissingError(ffmpegPath(env));
    throw e;
  }
  if (!(dur > 0)) dur = (await probeMedia(file, env)).durationSec; // containers without a duration header
  return { file, durationSec: dur, startSec, silences: parseSilenceDetect(silenceLines, dur), bitrateKbps: bitrate };
}

/** Cut one chunk out of the prepared Ogg Opus file without re-encoding. Returns the bytes. */
export async function cutAudioChunk(audioFile: string, chunk: Pick<Chunk, "startSec" | "durationSec">, env: NodeJS.ProcessEnv = process.env): Promise<Uint8Array> {
  const res = await runChecked(
    ffmpegPath(env),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-ss",
      chunk.startSec.toFixed(3),
      "-t",
      chunk.durationSec.toFixed(3),
      "-i",
      audioFile,
      "-c",
      "copy",
      "-f",
      "ogg",
      "pipe:1",
    ],
    { binaryStdout: true },
  );
  return new Uint8Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.byteLength);
}

/** Read a whole file as bytes (single-chunk jobs). */
export async function readAudioFile(file: string): Promise<Uint8Array> {
  const b = await readFile(file);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

/** Delete the working audio. Only ever call this on files prepareAudio created. */
export async function removeAudio(audio: Pick<PreparedAudio, "file">): Promise<void> {
  await rm(audio.file, { force: true });
}
