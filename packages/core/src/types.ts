/**
 * Shared types for the pure pipeline. Everything here is plain data so it can
 * cross the extension <-> helper boundary as JSON.
 *
 * All times are integer milliseconds unless a field name says otherwise.
 */

/** One subtitle cue. `id` is 1-based and stays stable through translation. */
export interface Cue {
  id: number;
  /** Start time in ms. */
  start: number;
  /** End time in ms. */
  end: number;
  /** Display text; lines are separated by "\n". May contain <i>, <b>, <u>. */
  text: string;
  /** Speaker label (e.g. "c0:speaker_1" or a character name), when known. */
  speaker?: string;
  /** Set on two-speaker dash cues ("- Line one\n- Line two"): speakers in line order. */
  speakers?: string[];
}

/** A timed word coming out of ASR (already converted to ms). */
export interface Word {
  text: string;
  start: number;
  end: number;
  speaker?: string;
  confidence?: number;
  /** "audio_event" words such as "(laughter)"; default is a normal word. */
  type?: "word" | "audio_event";
}

/** Token usage and cost of one model call (or the sum of several). */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  /** Real cost in USD as reported by the provider; undefined when the provider did not say. */
  costUsd?: number;
  /** Audio seconds (ASR calls). */
  audioSeconds?: number;
}

/** One recorded model call. */
export interface CallRecord {
  tag: string;
  model: string;
  ms: number;
  usage: Usage;
  attempt?: number;
}

export const EMPTY_USAGE: Readonly<Usage> = Object.freeze({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
});

export function addUsage(a: Usage, b: Usage): Usage {
  const out: Usage = {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) {
    out.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  }
  if (a.costUsd !== undefined || b.costUsd !== undefined) {
    out.costUsd = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  }
  if (a.audioSeconds !== undefined || b.audioSeconds !== undefined) {
    out.audioSeconds = (a.audioSeconds ?? 0) + (b.audioSeconds ?? 0);
  }
  return out;
}

export function sumUsage(items: Usage[]): Usage {
  return items.reduce((acc, u) => addUsage(acc, u), { ...EMPTY_USAGE });
}
