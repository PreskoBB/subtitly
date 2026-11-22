import { ProviderError } from "../errors.js";
import { createLimiter } from "../translate/limiter.js";
import type { CallRecord, Usage, Word } from "../types.js";
import type { Chunk } from "./chunks.js";
import { type ChunkTranscript, type MergedTranscript, chunkWords, mergeTranscripts } from "./merge.js";
import type { Transcriber, Transcript } from "./types.js";

export interface ChunkAudio {
  bytes: Uint8Array | Blob;
  /** "ogg", "mp3", ... */
  format: string;
}

export interface TranscribeChunksOptions {
  chunks: readonly Chunk[];
  /** Produce the encoded audio for a chunk (Node: ffmpeg cut; browser: sliced buffer). */
  getAudio: (chunk: Chunk) => Promise<ChunkAudio>;
  transcriber: Transcriber;
  model: string;
  language?: string;
  diarize?: boolean;
  keyterms?: string[];
  /** Parallel chunk requests. Default 4. */
  concurrency?: number;
  /** Extra attempts for a chunk that fails with a retryable provider error. Default 1. */
  maxRetries?: number;
  signal?: AbortSignal;
  /** Fires as each chunk finishes (completion order) with its absolute-time words and what that request cost, so playback can start on chunk 0. */
  onChunk?: (info: { chunk: Chunk; words: Word[]; done: number; total: number; language?: string; costUsd?: number }) => void;
  /** Asked right before a chunk is sent (nothing paid yet): false stops the run with ChunkStoppedError (a spending limit). */
  beforeChunk?: (chunk: Chunk) => boolean;
  now?: () => number;
}

/** A chunk was not sent because beforeChunk said no (the caller's spending limit). */
export class ChunkStoppedError extends Error {
  constructor(readonly chunkIndex: number) {
    super(`chunk ${chunkIndex} was not sent: it would pass the spending limit`);
    this.name = "ChunkStoppedError";
  }
}

export interface TranscribeChunksResult extends MergedTranscript {
  calls: CallRecord[];
  /** True when diarization was requested but the model refused it, so chunks ran without speaker labels. */
  diarizationDropped: boolean;
  timings: { totalMs: number; perChunkMs: number[] };
}

function isDiarizeRefusal(e: unknown): boolean {
  return e instanceof ProviderError && e.status === 400 && /diari[sz]/i.test(e.message + (e.body ?? ""));
}

/**
 * Transcribe planned chunks in parallel and merge them: offset timestamps,
 * namespaced speaker labels. If the model rejects `diarize` (HTTP 400) the
 * affected chunk is retried once without it and later chunks skip it.
 */
export async function transcribeChunks(o: TranscribeChunksOptions): Promise<TranscribeChunksResult> {
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  const limit = createLimiter(o.concurrency ?? 4);
  const retries = o.maxRetries ?? 1;
  let diarize = o.diarize ?? false;
  let diarizationDropped = false;
  const calls: CallRecord[] = [];
  const results: ChunkTranscript[] = [];
  const perChunkMs: number[] = new Array<number>(o.chunks.length).fill(0);
  let done = 0;

  await Promise.all(
    o.chunks.map((chunk, i) =>
      limit(async () => {
        // the spending limit is asked BEFORE anything is sent for this chunk
        if (o.signal?.aborted) throw o.signal.reason ?? new Error("aborted");
        if (o.beforeChunk && !o.beforeChunk(chunk)) throw new ChunkStoppedError(chunk.index);
        const audio = await o.getAudio(chunk);
        const tc = now();
        let transcript: Transcript | undefined;
        let lastError: unknown;
        for (let attempt = 0; attempt <= retries; attempt++) {
          const usedDiarize = diarize;
          try {
            transcript = await o.transcriber.transcribe({
              audio: audio.bytes,
              format: audio.format,
              model: o.model,
              language: o.language,
              diarize: usedDiarize,
              keyterms: o.keyterms,
              durationSec: chunk.durationSec,
              signal: o.signal,
            });
            break;
          } catch (e) {
            lastError = e;
            if (usedDiarize && isDiarizeRefusal(e)) {
              diarize = false;
              diarizationDropped = true;
              attempt -= 1; // does not count as a failed attempt
              continue;
            }
            if (!(e instanceof ProviderError) || !e.retryable) throw e;
          }
        }
        if (!transcript) throw lastError instanceof Error ? lastError : new Error("transcription failed");
        perChunkMs[i] = now() - tc;
        const usage: Usage = transcript.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        calls.push({ tag: `asr:${chunk.index}`, model: o.model, ms: perChunkMs[i] as number, usage });
        const item: ChunkTranscript = { chunk, transcript };
        results.push(item);
        done += 1;
        o.onChunk?.({ chunk, words: chunkWords(item), done, total: o.chunks.length, ...(transcript.language ? { language: transcript.language } : {}), ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}) });
      }),
    ),
  );

  const merged = mergeTranscripts(results);
  return { ...merged, calls, diarizationDropped, timings: { totalMs: now() - t0, perChunkMs } };
}
