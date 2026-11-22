import { type Usage, type Word, sumUsage } from "../types.js";
import type { Chunk } from "./chunks.js";
import type { AsrSegment, AsrWord, Transcript } from "./types.js";

/** Speaker label of an ASR word: the provider's label, else "speaker_<n>"; undefined when not diarized. */
export function speakerOf(w: Pick<AsrWord, "speaker" | "speakerLabel">): string | undefined {
  if (w.speakerLabel !== undefined && w.speakerLabel !== "") return w.speakerLabel;
  if (w.speaker !== undefined && w.speaker !== "") return typeof w.speaker === "number" ? `speaker_${w.speaker}` : w.speaker;
  return undefined;
}

/**
 * Fallback when a model returns segments but no word timestamps: spread each
 * segment's duration over its words by character length. Timing is only
 * as good as the segment boundaries.
 */
export function segmentsToWords(segments: readonly AsrSegment[]): AsrWord[] {
  const out: AsrWord[] = [];
  for (const seg of segments) {
    const tokens = seg.text.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const totalChars = tokens.reduce((n, t) => n + t.length, 0) || 1;
    const span = Math.max(0, seg.end - seg.start);
    let at = seg.start;
    for (const tok of tokens) {
      const dur = (span * tok.length) / totalChars;
      const w: AsrWord = { word: tok, start: at, end: at + dur };
      if (seg.speaker !== undefined) w.speaker = seg.speaker;
      if (seg.speakerLabel !== undefined) w.speakerLabel = seg.speakerLabel;
      out.push(w);
      at += dur;
    }
  }
  return out;
}

export interface ChunkTranscript {
  chunk: Pick<Chunk, "index" | "startSec" | "endSec">;
  transcript: Transcript;
}

export interface MergedTranscript {
  words: Word[];
  text: string;
  language?: string;
  usage: Usage;
}

/** Convert one chunk's transcript to absolute-time words in ms, with speaker labels namespaced "c<chunk>:<label>". */
export function chunkWords(item: ChunkTranscript): Word[] {
  const { chunk, transcript } = item;
  const src = transcript.words.length > 0 ? transcript.words : segmentsToWords(transcript.segments);
  const offsetMs = chunk.startSec * 1000;
  const minMs = chunk.startSec * 1000;
  const maxMs = chunk.endSec * 1000;
  const out: Word[] = [];
  for (const w of src) {
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end)) continue;
    const label = speakerOf(w);
    const start = Math.min(maxMs, Math.max(minMs, Math.round(w.start * 1000 + offsetMs)));
    const end = Math.min(maxMs, Math.max(start, Math.round(w.end * 1000 + offsetMs)));
    const word: Word = { text: w.word, start, end };
    if (label !== undefined) word.speaker = `c${chunk.index}:${label}`;
    if (w.confidence !== undefined) word.confidence = w.confidence;
    if (w.type === "audio_event") word.type = "audio_event";
    out.push(word);
  }
  return out;
}

/** Merge per-chunk transcripts into one absolute-time word list (chunk order, offset timestamps, namespaced speakers). */
export function mergeTranscripts(items: readonly ChunkTranscript[]): MergedTranscript {
  const sorted = [...items].sort((a, b) => a.chunk.index - b.chunk.index);
  const words: Word[] = [];
  const texts: string[] = [];
  const langs = new Map<string, number>();
  const usages: Usage[] = [];
  for (const item of sorted) {
    words.push(...chunkWords(item));
    if (item.transcript.text) texts.push(item.transcript.text.trim());
    const lang = item.transcript.language;
    if (lang) langs.set(lang, (langs.get(lang) ?? 0) + (item.chunk.endSec - item.chunk.startSec));
    if (item.transcript.usage) usages.push(item.transcript.usage);
  }
  let language: string | undefined;
  let best = -1;
  for (const [l, n] of langs) {
    if (n > best) {
      best = n;
      language = l;
    }
  }
  const merged: MergedTranscript = { words, text: texts.join("\n"), usage: sumUsage(usages) };
  if (language) merged.language = language;
  return merged;
}
