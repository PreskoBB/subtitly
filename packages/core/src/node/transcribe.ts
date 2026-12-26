import { rm } from "node:fs/promises";
import { type Chunk, planChunks } from "../asr/chunks.js";
import { type TranscribeChunksResult, transcribeChunks } from "../asr/pipeline.js";
import type { Transcriber } from "../asr/types.js";
import { type CueBuilderOptions, buildCues } from "../cues/builder.js";
import { type CallRecord, type Cue, type Usage, type Word, sumUsage } from "../types.js";
import { type PreparedAudio, cutAudioChunk, prepareAudio, readAudioFile } from "./audio.js";
import { probeMedia } from "./probe.js";

/**
 * The speech model hears a film in as few requests as possible: the first minutes (so the first words arrive
 * in seconds) and then the rest in ONE request, so every speaker keeps one label for the whole rest of the film.
 * At 24 kbps Opus speech 2 hours are about 22 MB, under the 25 MB upload limit; a longer film is split at silences.
 */
export const ASR_BITRATE_KBPS = 24;
/** Longest later chunk (seconds). Chunks run in parallel; the story notes map speaker labels across chunks, so smaller chunks cost no consistency. */
export const ASR_MAX_CHUNK_SEC = 1800;
/** Per-request audio size cap in bytes (the API limit is 25 MB; margin for container overhead). */
export const ASR_MAX_BYTES = 24_000_000;

export interface StepTiming {
  name: string;
  ms: number;
  detail?: string;
  costUsd?: number;
}

export interface TranscribeMediaOptions {
  mediaPath: string;
  transcriber: Transcriber;
  asrModel: string;
  /** ISO 639-1 of the spoken language, or undefined to auto-detect. */
  language?: string;
  /** Ask for speaker labels. If the model refuses, chunks run without. Default true. */
  diarize?: boolean;
  keyterms?: string[];
  /** Where the encoded audio goes. Use a drive with room (2 h of film is about 30 MB). */
  workDir: string;
  /** Opus bitrate in kbps. Default 24 (see ASR_BITRATE_KBPS). */
  bitrateKbps?: number;
  audioStream?: number;
  /** Length of the first chunk in seconds. Default 300. */
  firstChunkSec?: number;
  /** Longest chunk after the first, in seconds. Default ASR_MAX_CHUNK_SEC: the upload size cap decides. */
  maxChunkSec?: number;
  /** Largest upload per request in bytes. Default ASR_MAX_BYTES. */
  maxBytes?: number;
  /** Parallel ASR requests. Default 4. */
  concurrency?: number;
  /**
   * Fast start (default on for media of fastStartMinSec or more): encode only the first chunk's section of the
   * file, send it to ASR right away, and decode the remainder while that request is in flight. The first
   * subtitles then arrive after seconds, not after the whole film has been decoded.
   */
  fastStart?: boolean;
  /** Media shorter than this skips fast start. Default 600 s. */
  fastStartMinSec?: number;
  cue?: CueBuilderOptions;
  /** Keep the encoded audio files afterwards. Default false. */
  keepWork?: boolean;
  onStep?: (step: StepTiming) => void;
  /** Fires as each chunk's ASR finishes, with what it cost. With fast start, chunk 0 arrives first. */
  onChunk?: (info: { chunk: Chunk; words: Word[]; done: number; total: number; language?: string; costUsd?: number }) => void;
  /** Asked right before each chunk is sent (nothing paid yet): false stops the run (ChunkStoppedError). */
  beforeChunk?: (chunk: Chunk) => boolean;
  onAudioProgress?: (fraction: number) => void;
  /**
   * A stretch of the media that was heard already (its words, in milliseconds of the media's own time): it is not sent again. The media
   * before and after it is heard as usual, the part after it first (that is where a person who watches goes next). Its
   * two ends are taken as they are: the caller cut them at quiet moments, so no word is split there.
   * Several stretches may be given (they must not overlap): the media right after the FIRST one listed is heard first,
   * then the other gaps in the order of the film.
   */
  heard?: HeardStretch | HeardStretch[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface HeardStretch {
  startSec: number;
  endSec: number;
  words: Word[];
  language?: string;
}

export interface TranscribeMediaResult {
  cues: Cue[];
  words: Word[];
  language?: string;
  durationSec: number;
  chunks: Chunk[];
  usage: Usage;
  calls: CallRecord[];
  steps: StepTiming[];
  diarizationDropped: boolean;
  /** Milliseconds from the start of the call until the first chunk's words were ready (the "can start watching" moment). */
  timeToFirstChunkMs: number;
  fastStart: boolean;
}

interface Collected {
  chunks: Chunk[];
  words: Word[];
  language?: string;
  usage: Usage;
  calls: CallRecord[];
  diarizationDropped: boolean;
}

/**
 * Media file -> subtitle cues in the spoken language:
 * ffmpeg (audio + silences) -> chunk plan -> OpenRouter ASR in parallel -> cue builder.
 */
export async function transcribeMedia(o: TranscribeMediaOptions): Promise<TranscribeMediaResult> {
  const steps: StepTiming[] = [];
  const t0 = Date.now();
  const step = (s: StepTiming): void => {
    steps.push(s);
    o.onStep?.(s);
  };
  const files: PreparedAudio[] = [];
  let firstChunkAt = 0;
  let doneCount = 0;
  let plannedTotal = 1;

  const info = await probeMedia(o.mediaPath, o.env);
  const first = o.firstChunkSec ?? 300;
  const fast = (o.fastStart ?? true) && info.durationSec >= (o.fastStartMinSec ?? 600) && info.durationSec > first * 1.4 + 60;

  const asrCommon = {
    transcriber: o.transcriber,
    model: o.asrModel,
    language: o.language,
    diarize: o.diarize ?? true,
    keyterms: o.keyterms,
    concurrency: o.concurrency,
    signal: o.signal,
    ...(o.beforeChunk ? { beforeChunk: o.beforeChunk } : {}),
    onChunk: (c: { chunk: Chunk; words: Word[]; language?: string; costUsd?: number }) => {
      doneCount += 1;
      if (firstChunkAt === 0) firstChunkAt = Date.now() - t0;
      o.onChunk?.({ ...c, done: doneCount, total: plannedTotal });
    },
  };
  const prep = (extra: { startSec?: number; durationSec?: number }): Promise<PreparedAudio> =>
    prepareAudio(o.mediaPath, {
      workDir: o.workDir,
      bitrateKbps: o.bitrateKbps ?? ASR_BITRATE_KBPS,
      audioStream: o.audioStream,
      onProgress: extra.startSec === undefined ? o.onAudioProgress : undefined,
      signal: o.signal,
      env: o.env,
      info,
      ...extra,
    });

  let collected: Collected;
  try {
    const heardBefore = (Array.isArray(o.heard) ? o.heard : o.heard ? [o.heard] : []).filter((h) => h.endSec > h.startSec);
    collected = heardBefore.length ? await runAround(heardBefore) : fast ? await runFast() : await runWhole();
  } finally {
    if (!o.keepWork) await Promise.all(files.map((f) => rm(f.file, { force: true })));
  }

  const t = Date.now();
  const lang = collected.language ?? o.language;
  const cues = buildCues(collected.words, { ...o.cue, lang: o.cue?.lang ?? lang });
  step({ name: "cues", ms: Date.now() - t, detail: `${cues.length} cues` });

  const out: TranscribeMediaResult = {
    cues,
    words: collected.words,
    durationSec: info.durationSec,
    chunks: collected.chunks,
    usage: collected.usage,
    calls: collected.calls,
    steps,
    diarizationDropped: collected.diarizationDropped,
    timeToFirstChunkMs: firstChunkAt,
    fastStart: fast,
  };
  if (lang) out.language = lang;
  return out;

  // ------------------------------------------------------------------

  async function runWhole(): Promise<Collected> {
    let t = Date.now();
    const audio = await prep({});
    files.push(audio);
    step({ name: "audio", ms: Date.now() - t, detail: `${audio.durationSec.toFixed(0)} s of audio, ${audio.silences.length} silences` });

    const chunks = planChunks({
      durationSec: audio.durationSec,
      silences: audio.silences,
      firstChunkSec: o.firstChunkSec,
      maxChunkSec: o.maxChunkSec ?? ASR_MAX_CHUNK_SEC,
      maxBytes: o.maxBytes ?? ASR_MAX_BYTES,
      bitrateKbps: audio.bitrateKbps,
    });
    plannedTotal = chunks.length;
    step({ name: "plan", ms: 0, detail: `${chunks.length} chunk(s): ${chunks.map((c) => `${Math.round(c.durationSec)}s`).join(", ")}` });

    let whole: Uint8Array | undefined;
    t = Date.now();
    const r = await transcribeChunks({
      chunks,
      getAudio: async (chunk) => {
        if (chunks.length === 1) {
          whole ??= await readAudioFile(audio.file);
          return { bytes: whole, format: "ogg" };
        }
        return { bytes: await cutAudioChunk(audio.file, chunk, o.env), format: "ogg" };
      },
      ...asrCommon,
    });
    asrStep(r, t);
    return collect(chunks, [r]);
  }

  /** The media around the stretches that were heard before: what comes right after the first one listed first, then the other gaps in order. */
  async function runAround(list: HeardStretch[]): Promise<Collected> {
    let t = Date.now();
    const audio = await prep({});
    files.push(audio);
    step({ name: "audio", ms: Date.now() - t, detail: `${audio.durationSec.toFixed(0)} s of audio, ${audio.silences.length} silences` });
    const end = audio.durationSec;
    const clamp = (v: number): number => Math.min(Math.max(0, v), end);
    // in the order of the film, each inside the media and none reaching into the one before it
    const stretches = [...list].sort((x, y) => x.startSec - y.startSec).map((h) => ({ h, a: clamp(h.startSec), b: clamp(h.endSec) }));
    for (let i = 1; i < stretches.length; i++) stretches[i]!.a = Math.max(stretches[i]!.a, stretches[i - 1]!.b);
    const gaps: Array<{ from: number; to: number; first: boolean }> = [];
    let at = 0;
    for (const x of stretches) {
      gaps.push({ from: at, to: x.a, first: false });
      at = Math.max(at, x.b);
    }
    gaps.push({ from: at, to: end, first: false });
    // the gap that starts where the first listed stretch ends is where a person who watches goes next
    const lead = stretches.find((x) => x.h === list[0]);
    for (const g of gaps) g.first = !!lead && Math.abs(g.from - lead.b) < 1e-6;
    // (a rest of under two seconds holds no speech worth a request)
    const part = (from: number, to: number): Chunk[] =>
      to - from < 2
        ? []
        : planChunks({
            durationSec: to - from,
            silences: audio.silences.filter((x) => x.end > from && x.start < to).map((x) => ({ start: Math.max(0, x.start - from), end: Math.min(to, x.end) - from })),
            firstChunkSec: 0,
            maxChunkSec: o.maxChunkSec ?? ASR_MAX_CHUNK_SEC,
            maxBytes: o.maxBytes ?? ASR_MAX_BYTES,
            bitrateKbps: audio.bitrateKbps,
          }).map((c) => ({ ...c, startSec: c.startSec + from, endSec: c.endSec + from }));
    const ordered = [...gaps.filter((g) => g.first), ...gaps.filter((g) => !g.first)];
    const chunks = ordered.flatMap((g) => part(g.from, g.to)).map((c, index) => ({ ...c, index }));
    plannedTotal = Math.max(1, chunks.length);
    step({ name: "plan", ms: 0, detail: `${Math.round(stretches.reduce((n, x) => n + (x.b - x.a), 0))} s heard before in ${stretches.length} stretch(es); ${chunks.length} chunk(s) around: ${chunks.map((c) => `${Math.round(c.durationSec)}s`).join(", ")}` });
    t = Date.now();
    const r = await transcribeChunks({
      chunks,
      getAudio: async (chunk) => ({ bytes: await cutAudioChunk(audio.file, chunk, o.env), format: "ogg" }),
      ...asrCommon,
    });
    asrStep(r, t);
    const c = collect(chunks, [r]);
    // (words are in milliseconds of the media's own time)
    const inside = (ms: number): boolean => stretches.some((x) => ms >= x.a * 1000 && ms < x.b * 1000);
    c.words = [...c.words.filter((w) => !inside(w.start)), ...stretches.flatMap((x) => x.h.words)].sort((x, y) => x.start - y.start);
    if (!c.language) {
      const known = list.find((h) => h.language)?.language;
      if (known) c.language = known;
    }
    return c;
  }

  async function runFast(): Promise<Collected> {
    // Phase A: just the head of the file, enough to find a silence near the end of the first chunk.
    let t = Date.now();
    const head = await prep({ startSec: 0, durationSec: first + 120 });
    files.push(head);
    step({ name: "audio", ms: Date.now() - t, detail: `first ${head.durationSec.toFixed(0)} s encoded, ${head.silences.length} silences` });

    const chunk0 = planChunks({
      durationSec: info.durationSec,
      silences: head.silences,
      firstChunkSec: first,
      maxChunkSec: o.maxChunkSec ?? ASR_MAX_CHUNK_SEC,
      maxBytes: o.maxBytes ?? ASR_MAX_BYTES,
      bitrateKbps: head.bitrateKbps,
    })[0] as Chunk;
    const cut = chunk0.endSec;
    plannedTotal = 2;
    step({ name: "plan", ms: 0, detail: `first chunk ${Math.round(chunk0.durationSec)} s, the rest (${Math.round(info.durationSec - cut)} s) is still being decoded` });

    // Phase B (decode the rest) runs while chunk 0 is already at the ASR provider.
    const tAsr = Date.now();
    const p0 = transcribeChunks({
      chunks: [chunk0],
      getAudio: async (c) => ({ bytes: await cutAudioChunk(head.file, c, o.env), format: "ogg" }),
      ...asrCommon,
    }).then((r) => {
      step({ name: "asr-first", ms: Date.now() - tAsr, detail: `${r.words.length} words in the first ${Math.round(chunk0.durationSec)} s`, costUsd: r.usage.costUsd });
      return r;
    });

    const pRest = (async (): Promise<{ chunks: Chunk[]; r: TranscribeChunksResult }> => {
      const tb = Date.now();
      const tail = await prep({ startSec: cut });
      files.push(tail);
      step({ name: "audio-rest", ms: Date.now() - tb, detail: `${tail.durationSec.toFixed(0)} s decoded, ${tail.silences.length} silences` });
      const rest = planChunks({
        durationSec: info.durationSec - cut,
        silences: tail.silences,
        firstChunkSec: 0,
        maxChunkSec: o.maxChunkSec ?? ASR_MAX_CHUNK_SEC,
        maxBytes: o.maxBytes ?? ASR_MAX_BYTES,
        bitrateKbps: tail.bitrateKbps,
      }).map((c) => ({ ...c, index: c.index + 1, startSec: c.startSec + cut, endSec: c.endSec + cut }));
      plannedTotal = 1 + rest.length;
      const r = await transcribeChunks({
        chunks: rest,
        getAudio: async (c) => ({ bytes: await cutAudioChunk(tail.file, { startSec: c.startSec - cut, durationSec: c.durationSec }, o.env), format: "ogg" }),
        ...asrCommon,
      });
      return { chunks: rest, r };
    })();

    const [r0, rest] = await Promise.all([p0, pRest]);
    step({ name: "asr", ms: Date.now() - tAsr, detail: `${r0.words.length + rest.r.words.length} words${r0.diarizationDropped || rest.r.diarizationDropped ? " (diarization refused, ran without speaker labels)" : ""}`, costUsd: sumUsage([r0.usage, rest.r.usage]).costUsd });
    return collect([chunk0, ...rest.chunks], [r0, rest.r]);
  }

  function asrStep(r: TranscribeChunksResult, since: number): void {
    step({
      name: "asr",
      ms: Date.now() - since,
      detail: `${r.words.length} words${r.diarizationDropped ? " (model refused diarization, ran without speaker labels)" : ""}`,
      costUsd: r.usage.costUsd,
    });
  }

  function collect(chunks: Chunk[], results: TranscribeChunksResult[]): Collected {
    const words = results.flatMap((r) => r.words).sort((a, b) => a.start - b.start);
    const longest = [...results].filter((r) => r.language).sort((a, b) => b.words.length - a.words.length)[0];
    const c: Collected = {
      chunks,
      words,
      usage: sumUsage(results.map((r) => r.usage)),
      calls: results.flatMap((r) => r.calls),
      diarizationDropped: results.some((r) => r.diarizationDropped),
    };
    if (longest?.language) c.language = longest.language;
    return c;
  }
}
