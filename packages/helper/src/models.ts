/**
 * The model pickers in Settings. One key (OpenRouter) pays for everything. Prices are OpenRouter list prices checked
 * on 2026-10-14 (PLAN.md): shown only as "about X per 2-hour film", never used for billing (the real cost of a job
 * is what OpenRouter reports).
 *
 * Verified 2026-10-15: elevenlabs/scribe-v2 returns word timestamps and speaker labels through OpenRouter, so it is
 * the default speech model. Translation defaults to GPT-6 Luna; Gemini 3.8 Flash is the "best quality" choice and
 * also the model OFFERED (with its price, as a new yes) when the chosen model refuses or fails; it never runs on its own.
 */

import type { ReasoningEffort } from "@subtitly/core";

/**
 * How the translation engine is set for a model. The person only picks the model; this applies on its own.
 * Settled by the quality tests: Luna uses prompts version 3 and thinks a little (medium), the round-2 winner (high
 * thinking costs 1.6x to 1.9x for no measurable gain); Gemini 3.8 Flash keeps prompts version 2 and thinks less (low;
 * "minimal" is rejected by it); the review pass is off (no measurable gain, about 1.7x the cost).
 */
export interface TranslationPreset {
  promptVersion: 1 | 2 | 3;
  /** null = send no reasoning setting at all (the model's own default). */
  reasoningEffort: ReasoningEffort | null;
  review: boolean;
}

/** What the "review pass" costs on top of the translation (hidden advanced switch). */
export const REVIEW_COST_FACTOR = 1.7;

export interface ModelOption {
  id: string;
  label: string;
  /** Approximate cost of one 2-hour film in USD; undefined when the price is not confirmed. */
  usdPer2hFilm?: number;
  recommended?: boolean;
  /** Shown as a tag: the best translations, at a higher price. */
  bestQuality?: boolean;
  /** Translation models only. */
  preset?: TranslationPreset;
  /**
   * Translation models: OpenRouter's token prices (USD per token) when usdPer2hFilm was measured. When the live price list
   * says otherwise, the per-film price follows the same ratio (prices.ts).
   */
  refPrice?: { prompt: number; completion: number };
}

export const DEFAULT_TRANSLATION_MODEL = "openai/gpt-6-luna";
export const DEFAULT_TRANSCRIPTION_MODEL = "elevenlabs/scribe-v2";
/** Offered with its price (never tried on its own) when the translation model refuses or answers badly. */
export const FALLBACK_TRANSLATION_MODEL = "google/gemini-3.8-flash";

/** Translation (bible pass + batches) for a 2-hour film. Haiku and DeepSeek are weaker: offered, never the default. */
export const TRANSLATION_MODELS: readonly ModelOption[] = [
  { id: "openai/gpt-6-luna", label: "GPT-6 Luna", usdPer2hFilm: 0.085, recommended: true, preset: { promptVersion: 3, reasoningEffort: "medium", review: false }, refPrice: { prompt: 0.0000001, completion: 0.0000005 } },
  { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", usdPer2hFilm: 0.3, bestQuality: true, preset: { promptVersion: 2, reasoningEffort: "low", review: false }, refPrice: { prompt: 0.000000825, completion: 0.000004125 } },
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", usdPer2hFilm: 0.05, preset: { promptVersion: 2, reasoningEffort: null, review: false }, refPrice: { prompt: 0.0000001, completion: 0.0000005 } },
  { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", usdPer2hFilm: 0.04, preset: { promptVersion: 2, reasoningEffort: null, review: false }, refPrice: { prompt: 0.0000000498, completion: 0.0000001992 } },
];

/**
 * Speech recognition for a 2-hour film: OpenRouter's price per audio second x 7200 (checked against its public model
 * list, 2026-11-21: scribe-v2 0.0000611 USD/s = 0.22 USD per audio HOUR, whisper-large-v3-turbo 0.00000333 USD/s;
 * MAI's listed figure is not per second, so it has no confirmed price). The live list replaces these when it is read.
 */
export const TRANSCRIPTION_MODELS: readonly ModelOption[] = [
  { id: "elevenlabs/scribe-v2", label: "ElevenLabs Scribe v2", usdPer2hFilm: 0.44, recommended: true },
  { id: "openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", usdPer2hFilm: 0.024 },
  { id: "microsoft/mai-transcribe-2", label: "Microsoft MAI Transcribe 2" },
];

/** The preset for a model; an unknown model gets prompts v2 and its own default thinking. */
export function presetFor(model: string): TranslationPreset {
  return TRANSLATION_MODELS.find((m) => m.id === model)?.preset ?? { promptVersion: 2, reasoningEffort: null, review: false };
}

export const isKnownTranslationModel = (id: string): boolean => TRANSLATION_MODELS.some((m) => m.id === id);
export const isKnownTranscriptionModel = (id: string): boolean => TRANSCRIPTION_MODELS.some((m) => m.id === id);
