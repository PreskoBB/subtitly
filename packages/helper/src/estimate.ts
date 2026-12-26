/**
 * "About X for this video": duration x the chosen models' prices. Costs are tiny, so this is one line of text, shown
 * before anything is spent. The money OpenRouter really charged is what job.costUsd reports afterwards.
 * OpenRouter bills in US dollars; the window shows euros at this approximate rate (a few cents either way does not matter).
 */
import {
  REVIEW_COST_FACTOR,
  DEFAULT_TRANSCRIPTION_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  TRANSCRIPTION_MODELS,
  TRANSLATION_MODELS,
  type ModelOption,
} from "./models.js";

export const EUR_PER_USD = 0.86;
export const usdToEur = (usd: number): number => usd * EUR_PER_USD;

/**
 * "About X, at most Y": the estimate X is the list price for the video's length; real bills differ (a model's thinking
 * on a few lines can cost several times its share, BUG-213), so the person also sees, and says yes to, Y: 1.5 x X, and
 * at least about one euro cent. A paid step never spends past Y; the monthly limit counts what was really spent.
 */
export const AT_MOST_FACTOR = 1.5;
export const AT_MOST_FLOOR_USD = 0.012;
export const maxUsdFor = (usd: number): number => (usd > 0 ? Math.max(usd * AT_MOST_FACTOR, AT_MOST_FLOOR_USD) : 0);

/** What the work on a video will need: nothing, the translation only, listening only (the speech is already in the subtitle language), or both. */
export type EstimateRoute = "free" | "translate" | "listen" | "transcribe";

/** Per-film prices read from OpenRouter's live model list (prices.ts): model id -> USD per 2-hour film. Empty: the table. */
let live: ReadonlyMap<string, number> = new Map();
export function setLivePrices(prices: Record<string, number>): void {
  live = new Map(Object.entries(prices).filter(([, v]) => Number.isFinite(v) && v > 0));
}
/** A model's price per 2-hour film: the live list's when it has one, else the table's. */
export const filmPrice = (m: ModelOption | undefined): number | undefined => (m ? (live.get(m.id) ?? m.usdPer2hFilm) : undefined);
/** The model lists with the live prices filled in (what Settings shows). */
export const withLivePrices = (list: readonly ModelOption[]): ModelOption[] => list.map((m) => {
  const p = filmPrice(m);
  return p === undefined ? { ...m } : { ...m, usdPer2hFilm: p };
});

export interface ModelChoice {
  translationModel: string;
  transcriptionModel: string;
  /** The hidden review pass is on: translation costs more. */
  reviewPass?: boolean;
}

const perHour = (list: readonly ModelOption[], id: string, fallbackId: string): number => {
  const price = (m: ModelOption | undefined): number | undefined => {
    const p = filmPrice(m);
    return p === undefined ? undefined : p / 2;
  };
  return price(list.find((m) => m.id === id)) ?? price(list.find((m) => m.id === fallbackId)) ?? 0;
};

/** USD per hour of video for each paid step at these models (a model without a confirmed price counts as the default one). */
export function pricePerHour(models: ModelChoice): { listen: number; translate: number } {
  return {
    listen: perHour(TRANSCRIPTION_MODELS, models.transcriptionModel, DEFAULT_TRANSCRIPTION_MODEL),
    translate: perHour(TRANSLATION_MODELS, models.translationModel, DEFAULT_TRANSLATION_MODEL) * (models.reviewPass ? REVIEW_COST_FACTOR : 1),
  };
}

export function estimateUsd(route: EstimateRoute, durationSec: number, models: ModelChoice): number {
  if (route === "free" || !(durationSec > 0)) return 0;
  const p = pricePerHour(models);
  const hours = durationSec / 3600;
  return hours * (route === "transcribe" ? p.listen + p.translate : route === "listen" ? p.listen : p.translate);
}

/**
 * What translating THIS text costs. The per-hour price of a translation model is for an ordinary film, about 30,000
 * characters of speech an hour; a talkative film has far more and a quiet one far less, so once the text exists the
 * price comes from the text. The fixed part is the story notes and each request's own overhead (measured on three
 * recorded runs: the price this gives was 6 to 9 % above what they cost).
 */
export const TRANSLATE_CHARS_PER_HOUR = 30_000;
export const TRANSLATE_FIXED_HOURS = 0.03;
export function translateUsdForText(chars: number, models: ModelChoice): number {
  if (!(chars > 0)) return 0;
  return pricePerHour(models).translate * (TRANSLATE_FIXED_HOURS + chars / TRANSLATE_CHARS_PER_HOUR);
}

/** How many hours of video a credit buys: listening plus translating, at the current models. */
export function hoursOfVideo(creditUsd: number, models: ModelChoice): number {
  const p = pricePerHour(models);
  const per = p.listen + p.translate;
  return per > 0 ? Math.max(0, creditUsd) / per : 0;
}
