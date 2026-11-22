import type { Usage } from "../types.js";

/** A word as returned by an ASR API: times in SECONDS, relative to the audio that was sent. */
export interface AsrWord {
  word: string;
  start: number;
  end: number;
  /** Diarization index (when `speaker_label` is absent). */
  speaker?: number | string;
  speakerLabel?: string;
  confidence?: number;
  type?: "word" | "audio_event";
}

export interface AsrSegment {
  id: number;
  start: number;
  end: number;
  text: string;
  speaker?: number | string;
  speakerLabel?: string;
}

/** Normalised transcription result for one audio chunk. */
export interface Transcript {
  text: string;
  language?: string;
  durationSec?: number;
  words: AsrWord[];
  segments: AsrSegment[];
  usage?: Usage;
  model?: string;
}

export interface TranscribeRequest {
  /** Encoded audio (Ogg Opus recommended). */
  audio: Uint8Array | Blob;
  /** Container/codec name for the API: "ogg", "mp3", "wav", "flac", "m4a", "webm"... */
  format: string;
  model: string;
  /** ISO 639-1; auto-detected when omitted. */
  language?: string;
  /** Speaker labels on words. Needs a model that supports it, else the API answers 400. */
  diarize?: boolean;
  /** Names/terms that help recognition (max 1000, each 1-100 chars; some providers only). */
  keyterms?: string[];
  temperature?: number;
  /** Length of the audio in seconds: a long request gets a proportionally longer time limit. */
  durationSec?: number;
  signal?: AbortSignal;
}

export interface Transcriber {
  transcribe(req: TranscribeRequest): Promise<Transcript>;
}
