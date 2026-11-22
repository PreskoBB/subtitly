/**
 * BUG-213: the prices come from OpenRouter's public model list when it can be read (once a day, no key), from the last
 * good list or the corrected built-in table when it cannot. Canned answers only: nothing is fetched here.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateUsd, setLivePrices, withLivePrices } from "../src/estimate.js";
import { DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSLATION_MODEL, TRANSCRIPTION_MODELS } from "../src/models.js";
import { MODELS_URL, PriceBook, speechPrices, translationPrices } from "../src/prices.js";

const MODELS = { translationModel: DEFAULT_TRANSLATION_MODEL, transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL };
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
afterEach(async () => {
  setLivePrices({});
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

// the shape of OpenRouter's list (2026-11-21): speech models priced per audio second in "prompt"
const SPEECH = {
  data: [
    { id: "elevenlabs/scribe-v2", pricing: { prompt: "0.0000611111111111", completion: "0" } },
    { id: "openai/whisper-large-v3-turbo", pricing: { prompt: "0.00000333", completion: "0" } },
    { id: "microsoft/mai-transcribe-2", pricing: { prompt: "0.1", completion: "0" } },
    { id: "google/gemini-3.5-transcribe", pricing: { prompt: "0.000002", completion: "0.000012" } },
    { id: "someone/else", pricing: { prompt: "0.00001", completion: "0" } },
  ],
};
const ALL = {
  data: [
    { id: "openai/gpt-6-luna", pricing: { prompt: "0.0000002", completion: "0.000001" } },
    { id: "google/gemini-3.8-flash", pricing: { prompt: "0.000000825", completion: "0.000004125" } },
    { id: "deepseek/deepseek-v4.1-flash", pricing: { prompt: "garbage" } },
  ],
};

describe("the price of each model", () => {
  it("the built-in table has Scribe v2 at its real price: 0.22 USD an audio hour, 0.44 per 2-hour film", () => {
    expect(TRANSCRIPTION_MODELS.find((m) => m.id === "elevenlabs/scribe-v2")?.usdPer2hFilm).toBe(0.44);
    // the Tears of Steel listening (734.25 s) was billed 0.044859 USD
    expect(estimateUsd("listen", 734.25, MODELS)).toBeCloseTo(0.044859, 4);
  });

  it("speech prices per audio second become per-film prices; a figure that is not per second, or a token price, is ignored", () => {
    const p = speechPrices(SPEECH);
    expect(p["elevenlabs/scribe-v2"]).toBeCloseTo(0.44, 6);
    expect(p["openai/whisper-large-v3-turbo"]).toBeCloseTo(0.024, 4);
    expect(p["microsoft/mai-transcribe-2"]).toBeUndefined();
    expect(p["google/gemini-3.5-transcribe"]).toBeUndefined();
    expect(p["someone/else"]).toBeUndefined();
  });

  it("a translation model's per-film price follows its token prices; an unreadable entry is ignored", () => {
    const p = translationPrices(ALL);
    expect(p["openai/gpt-6-luna"]).toBeCloseTo(0.085 * 2, 6); // its token prices doubled
    expect(p["google/gemini-3.8-flash"]).toBeCloseTo(0.3, 6); // unchanged
    expect(p["deepseek/deepseek-v4.1-flash"]).toBeUndefined();
  });

  it("reads the list (both addresses, no key), uses it for every estimate and Settings, keeps it for a day, and reloads it from disk", async () => {
    await mkdir(scratch, { recursive: true });
    const dir = await mkdtemp(join(scratch, "prices-"));
    made.push(dir);
    const asked: string[] = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      asked.push(String(url));
      expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/authorization/i);
      return new Response(JSON.stringify(String(url).includes("transcription") ? { data: [{ id: "elevenlabs/scribe-v2", pricing: { prompt: "0.0001", completion: "0" } }] } : ALL), { status: 200 });
    }) as typeof fetch;
    let t = 1_800_000_000_000;
    const book = new PriceBook({ file: join(dir, "prices.json"), fetch: fetchImpl, now: () => t });
    expect(await book.refresh()).toBe("updated");
    expect(asked.sort()).toEqual([MODELS_URL, `${MODELS_URL}?output_modalities=transcription`].sort());
    expect(estimateUsd("listen", 3600, MODELS)).toBeCloseTo(0.36, 6); // 0.0001 USD a second
    expect(withLivePrices(TRANSCRIPTION_MODELS).find((m) => m.id === "elevenlabs/scribe-v2")?.usdPer2hFilm).toBeCloseTo(0.72, 6);
    // a day has not passed: not read again
    t += 3600_000;
    expect(await book.refresh()).toBe("fresh");
    expect(asked).toHaveLength(2);
    // a restart: the last good list from disk, before any network
    setLivePrices({});
    const again = new PriceBook({ file: join(dir, "prices.json"), fetch: (async () => Promise.reject(new Error("offline"))) as typeof fetch, now: () => t });
    await again.load();
    expect(estimateUsd("listen", 3600, MODELS)).toBeCloseTo(0.36, 6);
  });

  it("offline, or a list that cannot be read: the built-in table (or the last good list) stays", async () => {
    await mkdir(scratch, { recursive: true });
    const dir = await mkdtemp(join(scratch, "prices-"));
    made.push(dir);
    const offline = new PriceBook({ file: join(dir, "prices.json"), fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch });
    expect(await offline.refresh(true)).toBe("offline");
    expect(estimateUsd("listen", 3600, MODELS)).toBeCloseTo(0.22, 6);
    const broken = new PriceBook({ file: join(dir, "prices.json"), fetch: (async () => new Response("not json", { status: 200 })) as typeof fetch });
    expect(await broken.refresh(true)).toBe("offline");
    await writeFile(join(dir, "prices.json"), "{ broken");
    await new PriceBook({ file: join(dir, "prices.json") }).load();
    expect(estimateUsd("listen", 3600, MODELS)).toBeCloseTo(0.22, 6);
  });
});
