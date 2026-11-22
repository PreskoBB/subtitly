import type { Cue } from "@subtitly/core";
import { describe, expect, it } from "vitest";
import { estimateUsd } from "../src/estimate.js";
import { DEFAULT_TRANSLATION_MODEL, FALLBACK_TRANSLATION_MODEL, REVIEW_COST_FACTOR, TRANSLATION_MODELS, presetFor } from "../src/models.js";
import { retryScriptIssues, scriptIssueIds } from "../src/script-retry.js";
import { defaultSettings, sanitizeSettings } from "../src/settings.js";


describe("model presets (settled by the quality test)", () => {
  it("Luna: prompts v3, reasoning medium, no review pass (the round-2 winner)", () => {
    expect(presetFor("openai/gpt-6-luna")).toEqual({ promptVersion: 3, reasoningEffort: "medium", review: false });
  });

  it("Gemini 3.8 Flash: prompts v2, reasoning low (minimal is rejected), no review pass", () => {
    expect(presetFor("google/gemini-3.8-flash")).toEqual({ promptVersion: 2, reasoningEffort: "low", review: false });
  });

  it("every picker model has a preset (Luna prompts v3, the others v2), nothing runs the review pass by default", () => {
    for (const m of TRANSLATION_MODELS) {
      expect(m.preset?.promptVersion).toBe(m.id === "openai/gpt-6-luna" ? 3 : 2);
      expect(m.preset?.review).toBe(false);
    }
    expect(presetFor("some/unknown-model")).toMatchObject({ promptVersion: 2, review: false });
  });

  it("only Luna is recommended; Haiku stays in the picker without the label; Gemini is the fallback", () => {
    expect(TRANSLATION_MODELS.filter((m) => m.recommended).map((m) => m.id)).toEqual([DEFAULT_TRANSLATION_MODEL]);
    expect(TRANSLATION_MODELS.find((m) => m.id === "anthropic/claude-haiku-5.5")?.recommended).toBeFalsy();
    expect(FALLBACK_TRANSLATION_MODEL).toBe("google/gemini-3.8-flash");
  });

  it("prices match the test: Luna about $0.085 and Gemini about $0.30 per 2-hour film", () => {
    expect(TRANSLATION_MODELS.find((m) => m.id === "openai/gpt-6-luna")?.usdPer2hFilm).toBeCloseTo(0.085);
    expect(TRANSLATION_MODELS.find((m) => m.id === "google/gemini-3.8-flash")?.usdPer2hFilm).toBeCloseTo(0.3);
  });

  it("the hidden review switch is off by default, stored, and costs about 1.7x on the translation", () => {
    const s = defaultSettings();
    expect(s.reviewPass).toBe(false);
    expect(sanitizeSettings({ reviewPass: true }, s).reviewPass).toBe(true);
    const m = { translationModel: DEFAULT_TRANSLATION_MODEL, transcriptionModel: "elevenlabs/scribe-v2" };
    const base = estimateUsd("translate", 7200, m);
    expect(estimateUsd("translate", 7200, { ...m, reviewPass: true })).toBeCloseTo(base * REVIEW_COST_FACTOR);
  });
});

describe("mixed Latin/Cyrillic words: retry just those lines, once", () => {
  const cue = (id: number, text: string): Cue => ({ id, start: id * 3000, end: id * 3000 + 2000, text });
  const LATIN_O_IN_CYRILLIC = "привeт"; // Latin "e" inside a Cyrillic word
  const lines = [cue(1, "Добър ден."), cue(2, `Казах ${LATIN_O_IN_CYRILLIC} на всички.`), cue(3, "Довиждане.")];

  it("finds the lines with a mixed word", () => {
    expect([...scriptIssueIds(lines, "bg")]).toEqual([2]);
    expect([...scriptIssueIds(lines, "en")]).toEqual([]); // not a Cyrillic language: nothing to check
  });

  it("asks again for just those lines and uses the new text where it is clean; timing is kept", async () => {
    const asked: number[][] = [];
    const out = await retryScriptIssues(lines, "bg", async (ids) => {
      asked.push([...ids]);
      return { cues: [{ ...cue(2, "Казах здравей на всички."), start: 0, end: 1 }], costUsd: 0.001 };
    });
    expect(asked).toEqual([[2]]);
    expect(out).toMatchObject({ attempted: 1, fixed: 1, costUsd: 0.001 });
    expect(out.cues[1]).toEqual({ ...lines[1], text: "Казах здравей на всички." });
    expect(out.cues[0]).toBe(lines[0]);
  });

  it("keeps the first answer when the second is not clean either (one retry only)", async () => {
    let calls = 0;
    const out = await retryScriptIssues(lines, "bg", async () => {
      calls += 1;
      return { cues: [cue(2, `пак ${LATIN_O_IN_CYRILLIC}`)] };
    });
    expect(calls).toBe(1);
    expect(out).toMatchObject({ attempted: 1, fixed: 0 });
    expect(out.cues[1]).toBe(lines[1]);
  });

  it("does nothing, and asks for nothing, when every line is clean", async () => {
    let calls = 0;
    const clean = [lines[0] as Cue, lines[2] as Cue];
    const out = await retryScriptIssues(clean, "bg", async () => {
      calls += 1;
      return { cues: [] };
    });
    expect(calls).toBe(0);
    expect(out.attempted).toBe(0);
  });
});

describe("the real translate step applies the model's preset", () => {
  const seen: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;

  const attempt = async (model: string, settings = defaultSettings(), withBible = true): Promise<void> => {
    const { createRealDeps } = await import("../src/deps.js");
    const deps = createRealDeps({ getKey: async () => "sk-or-test-key-000000", settings: () => settings, cacheDir: "unused", workDir: () => "unused", env: {} });
    seen.length = 0;
    // every call is answered "bad key", so the first request is all we look at
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { message: "no" } }), { status: 401 });
    }) as typeof fetch;
    try {
      await deps.translate({ ...(withBible ? { bible: { summary: "s", characters: [], speakerMap: {}, relationships: [], glossary: [] } } : {}), cues: [{ id: 1, start: 0, end: 2000, text: "Hello there." }], from: "en", to: "bg", title: "t", model, signal: new AbortController().signal, onProgress: () => undefined });
    } catch {
      /* expected */
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const systemOf = (req: Record<string, unknown> | undefined): string => ((req?.messages as { role: string; content: string }[] | undefined)?.[0]?.content ?? "");

  it("Luna runs with medium reasoning and prompts version 3 (the round-2 winner)", async () => {
    await attempt("openai/gpt-6-luna");
    expect(seen[0]).toMatchObject({ model: "openai/gpt-6-luna", reasoning: { effort: "medium" } });
    expect(systemOf(seen[0])).toContain("match the strength of every swear"); // a version 3 rule
    expect(systemOf(seen[0])).not.toContain("break a leg"); // version 2 carried test-clip examples
  });

  it("Gemini 3.8 Flash runs with low reasoning and keeps prompts version 2", async () => {
    await attempt("google/gemini-3.8-flash");
    expect(seen[0]).toMatchObject({ model: "google/gemini-3.8-flash", reasoning: { effort: "low" } });
    expect(systemOf(seen[0])).toContain("break a leg");
  });

  it("the story notes are made with low thinking even when the batches think at medium", async () => {
    await attempt("openai/gpt-6-luna", defaultSettings(), false);
    expect(seen[0]).toMatchObject({ model: "openai/gpt-6-luna", reasoning: { effort: "low" } });
    expect(JSON.stringify(seen[0]?.messages)).toContain("SOURCE TEXT");
  });

  it("Haiku sends no reasoning setting at all", async () => {
    await attempt("anthropic/claude-haiku-5.5");
    expect(seen[0]?.reasoning).toBeUndefined();
  });
});
