/**
 * Prices from OpenRouter's public model list (GET /api/v1/models; ?output_modalities=transcription for speech models):
 * no key, nothing about the person is sent. Read at most once a day, kept in the app's data folder, and used for every
 * estimate (estimate.ts setLivePrices); offline or on anything unexpected the last good list stays, else the built-in
 * table (models.ts), which was checked against the same list.
 *  - A speech model priced per audio second (prompt price, no completion price, in a sane range): x 7200 per 2-hour film.
 *  - A translation model: the table's measured per-film price, scaled by how its token prices changed since then.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setLivePrices } from "./estimate.js";
import { TRANSCRIPTION_MODELS, TRANSLATION_MODELS } from "./models.js";

export const MODELS_URL = "https://openrouter.ai/api/v1/models";
export const PRICES_EVERY_MS = 24 * 3600_000;

interface ListedModel {
  id?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown };
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const rows = (json: unknown): ListedModel[] => {
  const data = json && typeof json === "object" ? (json as { data?: unknown }).data : undefined;
  return Array.isArray(data) ? (data as ListedModel[]) : [];
};

/** Speech models of the list that Subtitly offers: model id -> USD per 2-hour film. */
export function speechPrices(json: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const ours = new Set(TRANSCRIPTION_MODELS.map((m) => m.id));
  for (const r of rows(json)) {
    const id = typeof r.id === "string" ? r.id : "";
    if (!ours.has(id)) continue;
    const perSec = num(r.pricing?.prompt);
    const completion = num(r.pricing?.completion) ?? 0;
    // per audio second: more than 0.001 USD a second (3.60 an hour) is no per-second price; a token-priced model neither
    if (perSec === undefined || perSec <= 0 || perSec > 0.001 || completion > 0) continue;
    out[id] = perSec * 7200;
  }
  return out;
}

/** Translation models of the list that Subtitly offers: the measured per-film price x (live token price / its reference). */
export function translationPrices(json: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const byId = new Map(rows(json).map((r) => [typeof r.id === "string" ? r.id : "", r]));
  for (const m of TRANSLATION_MODELS) {
    const r = byId.get(m.id);
    if (!r || !m.refPrice || m.usdPer2hFilm === undefined) continue;
    const p = num(r.pricing?.prompt);
    const c = num(r.pricing?.completion);
    if (p === undefined || c === undefined) continue;
    const ratio = (p + c) / (m.refPrice.prompt + m.refPrice.completion);
    // a ratio far outside what a price change looks like is a misread list, not a new price
    if (!(ratio > 0.1 && ratio < 10)) continue;
    out[m.id] = m.usdPer2hFilm * ratio;
  }
  return out;
}

export interface PriceBookOptions {
  /** Where the last good list is kept (the app's data folder). */
  file: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

interface Saved {
  at: number;
  prices: Record<string, number>;
}

export class PriceBook {
  private saved: Saved | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly o: PriceBookOptions) {
    this.now = o.now ?? Date.now;
  }

  /** The prices in use now (model id -> USD per 2-hour film); empty = the built-in table. */
  current(): Record<string, number> {
    return { ...(this.saved?.prices ?? {}) };
  }

  /** The last good list from disk, applied at once (no network). */
  async load(): Promise<void> {
    try {
      const s = JSON.parse(await readFile(this.o.file, "utf8")) as Saved;
      if (s && typeof s.at === "number" && s.prices && typeof s.prices === "object") {
        this.saved = { at: s.at, prices: s.prices };
        setLivePrices(s.prices);
      }
    } catch {
      /* no list yet: the table */
    }
  }

  /** Read the list now unless the last one is less than a day old (force: anyway). "fresh" | "updated" | "offline". Never rejects. */
  async refresh(force = false): Promise<string> {
    if (!force && this.saved && this.now() - this.saved.at < PRICES_EVERY_MS) return "fresh";
    const get = this.o.fetch ?? fetch;
    try {
      const read = async (url: string): Promise<unknown> => {
        const res = await get(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      };
      const [all, speech] = await Promise.all([read(MODELS_URL), read(`${MODELS_URL}?output_modalities=transcription`)]);
      const prices = { ...translationPrices(all), ...speechPrices(speech) };
      if (Object.keys(prices).length === 0) throw new Error("no prices in the list");
      this.saved = { at: this.now(), prices };
      setLivePrices(prices);
      await mkdir(dirname(this.o.file), { recursive: true });
      await writeFile(`${this.o.file}.tmp`, JSON.stringify(this.saved), "utf8");
      await rename(`${this.o.file}.tmp`, this.o.file);
      this.o.log?.(`prices: read from OpenRouter's model list (${Object.keys(prices).length} models)`);
      return "updated";
    } catch (e) {
      // offline or a list that cannot be read: the last good prices (or the table) stay
      this.o.log?.(`prices: kept the ${this.saved ? "last list" : "built-in table"} (${String((e as Error)?.message ?? e).slice(0, 120)})`);
      return "offline";
    }
  }

  /** Now (in the background), then once a day. */
  start(): void {
    const tick = (delay: number): void => {
      this.timer = setTimeout(() => void this.refresh().finally(() => tick(PRICES_EVERY_MS)), delay);
      this.timer.unref?.();
    };
    tick(0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}
