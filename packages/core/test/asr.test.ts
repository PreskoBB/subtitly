import { describe, expect, it } from "vitest";
import {
  OpenRouterTranscriber,
  ProviderError,
  buildCues,
  bytesPerSecond,
  chunkWords,
  effectiveMaxChunkSec,
  mergeTranscripts,
  parseTranscriptionResponse,
  planChunks,
  segmentsToWords,
  speakerOf,
  toBase64,
  transcribeChunks,
} from "../src/index.js";
import type { Chunk, Silence, TranscribeRequest, Transcriber, Transcript } from "../src/index.js";
import { ASR_BITRATE_KBPS, ASR_MAX_BYTES, ASR_MAX_CHUNK_SEC } from "../src/node/transcribe.js";

// ---------------------------------------------------------------------------
describe("planChunks", () => {
  const hours = (h: number): number => h * 3600;

  /** a 0.8 s silence every 20 s, plus a 2 s one near each 5-minute mark */
  function silences(total: number): Silence[] {
    const out: Silence[] = [];
    for (let t = 15; t < total; t += 20) out.push({ start: t, end: t + 0.8 });
    return out;
  }

  function invariants(chunks: Chunk[], duration: number, maxBytes = 22_000_000): void {
    expect(chunks[0]?.startSec).toBe(0);
    expect(chunks[chunks.length - 1]?.endSec).toBeCloseTo(duration, 6);
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i] as Chunk;
      expect(c.index).toBe(i);
      expect(c.durationSec).toBeCloseTo(c.endSec - c.startSec, 6);
      expect(c.estBytes).toBeLessThanOrEqual(maxBytes);
      if (i > 0) expect(c.startSec).toBeCloseTo((chunks[i - 1] as Chunk).endSec, 6);
    }
  }

  it("makes a short first chunk and a few even chunks for a 2 h film", () => {
    const d = hours(2);
    const chunks = planChunks({ durationSec: d, silences: silences(d) });
    invariants(chunks, d);
    expect(chunks.length).toBe(5);
    expect(chunks[0]?.durationSec).toBeGreaterThan(240);
    expect(chunks[0]?.durationSec).toBeLessThan(360);
    for (const c of chunks.slice(1)) {
      expect(c.durationSec).toBeLessThanOrEqual(1800);
      expect(c.durationSec).toBeGreaterThan(1500); // even split, not one long and one tiny
    }
  });

  it("cuts inside silences", () => {
    const d = hours(1);
    const sil = silences(d);
    const chunks = planChunks({ durationSec: d, silences: sil });
    for (const c of chunks.slice(0, -1)) {
      const hit = sil.some((s) => c.endSec >= s.start && c.endSec <= s.end);
      expect(hit, `cut at ${c.endSec}`).toBe(true);
    }
  });

  it("prefers a long silence near the ideal cut", () => {
    const sil: Silence[] = [
      { start: 299, end: 299.5 }, // right on the target but short
      { start: 310, end: 313 }, // a bit later but 3 s long
    ];
    const chunks = planChunks({ durationSec: 1000, silences: sil });
    expect(chunks[0]?.endSec).toBeCloseTo(311.5, 6);
  });

  it("falls back to a hard cut when there are no silences", () => {
    const chunks = planChunks({ durationSec: hours(1), silences: [] });
    invariants(chunks, hours(1));
    expect(chunks[0]?.endSec).toBeCloseTo(300, 6);
  });

  it("keeps short media in one chunk and splits a ten-minute one in two", () => {
    expect(planChunks({ durationSec: 200 })).toHaveLength(1);
    expect(planChunks({ durationSec: 400 })).toHaveLength(1);
    const ten = planChunks({ durationSec: 600, silences: silences(600) });
    expect(ten).toHaveLength(2);
    expect(planChunks({ durationSec: 0 })).toEqual([]);
  });

  it("respects the byte cap by shortening chunks", () => {
    const d = hours(2);
    const maxBytes = 6_000_000;
    const chunks = planChunks({ durationSec: d, silences: silences(d), maxBytes });
    invariants(chunks, d, maxBytes);
    const limit = effectiveMaxChunkSec({ maxBytes });
    expect(limit).toBeLessThan(1800);
    for (const c of chunks) expect(c.durationSec).toBeLessThanOrEqual(limit + 0.001);
    // higher bitrate -> shorter chunks for the same cap
    expect(effectiveMaxChunkSec({ maxBytes, bitrateKbps: 64 })).toBeLessThan(limit);
    expect(bytesPerSecond(32)).toBeGreaterThan(4000);
  });

  it("honours a custom first chunk and max chunk length", () => {
    const d = 5400;
    const chunks = planChunks({ durationSec: d, silences: silences(d), firstChunkSec: 120, maxChunkSec: 600 });
    invariants(chunks, d);
    expect(chunks[0]?.durationSec).toBeLessThan(160);
    for (const c of chunks) expect(c.durationSec).toBeLessThanOrEqual(600.001);
  });

  it("firstChunkSec 0 splits evenly with no special first chunk", () => {
    const d = 4000;
    const chunks = planChunks({ durationSec: d, silences: silences(d), firstChunkSec: 0, maxChunkSec: 1800 });
    invariants(chunks, d);
    expect(chunks).toHaveLength(3);
    for (const c of chunks) expect(Math.abs(c.durationSec - d / 3)).toBeLessThan(120);
    expect(planChunks({ durationSec: 1500, firstChunkSec: 0 })).toHaveLength(1);
  });

  it("never exceeds the length or byte cap, whatever the duration, silences and settings (randomised)", () => {
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let i = 0; i < 400; i++) {
      const duration = 30 + rnd() * 14_000;
      const sil: Silence[] = [];
      const count = Math.floor(rnd() * 200);
      for (let k = 0; k < count; k++) {
        const start = rnd() * duration;
        sil.push({ start, end: start + 0.4 + rnd() * 3 });
      }
      sil.sort((a, b) => a.start - b.start);
      const opts = {
        durationSec: duration,
        silences: sil,
        firstChunkSec: rnd() < 0.2 ? 0 : 60 + rnd() * 400,
        maxChunkSec: 120 + rnd() * 2000,
        maxBytes: rnd() < 0.5 ? 22_000_000 : 3_000_000 + rnd() * 10_000_000,
        bitrateKbps: rnd() < 0.5 ? 32 : 24,
      };
      const limit = effectiveMaxChunkSec(opts);
      const chunks = planChunks(opts);
      expect(chunks[0]?.startSec).toBe(0);
      expect(chunks[chunks.length - 1]?.endSec).toBeCloseTo(duration, 6);
      for (let j = 0; j < chunks.length; j++) {
        const c = chunks[j] as Chunk;
        if (opts.firstChunkSec !== 0 && j === 0) expect(c.durationSec).toBeLessThanOrEqual(Math.max(limit, 0) + 0.001);
        else expect(c.durationSec, `${JSON.stringify({ ...opts, silences: sil.length })} chunk ${j}`).toBeLessThanOrEqual(limit + 0.001);
        expect(c.durationSec).toBeGreaterThan(0);
        if (j > 0) expect(c.startSec).toBeCloseTo((chunks[j - 1] as Chunk).endSec, 6);
      }
    }
  });

  it("does not leave a sliver at the end", () => {
    const chunks = planChunks({ durationSec: 1810, silences: [], minChunkSec: 60 });
    for (const c of chunks) expect(c.durationSec).toBeGreaterThanOrEqual(60);
  });
});

// ---------------------------------------------------------------------------
describe("merging chunk transcripts", () => {
  const tr = (words: Transcript["words"], extra: Partial<Transcript> = {}): Transcript => ({ text: words.map((w) => w.word).join(" "), words, segments: [], ...extra });

  it("offsets timestamps, namespaces speakers per chunk and keeps chunk order", () => {
    const c1 = { index: 1, startSec: 300, endSec: 900 };
    const c0 = { index: 0, startSec: 0, endSec: 300 };
    const merged = mergeTranscripts([
      { chunk: c1, transcript: tr([{ word: "later", start: 1.5, end: 1.9, speaker: 0 }, { word: "words", start: 2, end: 2.4, speakerLabel: "speaker_1" }], { language: "en", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.01, audioSeconds: 600 } }) },
      { chunk: c0, transcript: tr([{ word: "early", start: 0.2, end: 0.6, speaker: 0 }], { language: "en", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.005, audioSeconds: 300 } }) },
    ]);
    expect(merged.words).toEqual([
      { text: "early", start: 200, end: 600, speaker: "c0:speaker_0" },
      { text: "later", start: 301_500, end: 301_900, speaker: "c1:speaker_0" },
      { text: "words", start: 302_000, end: 302_400, speaker: "c1:speaker_1" },
    ]);
    expect(merged.language).toBe("en");
    expect(merged.usage.costUsd).toBeCloseTo(0.015, 9);
    expect(merged.usage.audioSeconds).toBe(900);
    expect(merged.text).toBe("early\nlater words");
  });

  it("the same provider speaker in two chunks becomes two different labels", () => {
    const a = chunkWords({ chunk: { index: 0, startSec: 0, endSec: 100 }, transcript: tr([{ word: "a", start: 1, end: 2, speaker: 0 }]) });
    const b = chunkWords({ chunk: { index: 1, startSec: 100, endSec: 200 }, transcript: tr([{ word: "b", start: 1, end: 2, speaker: 0 }]) });
    expect(a[0]?.speaker).not.toBe(b[0]?.speaker);
  });

  it("leaves speaker undefined when the model did not diarize, and flags audio events", () => {
    const w = chunkWords({
      chunk: { index: 0, startSec: 0, endSec: 100 },
      transcript: tr([{ word: "plain", start: 1, end: 2 }, { word: "(laughs)", start: 2, end: 3, type: "audio_event" }]),
    });
    expect(w[0]?.speaker).toBeUndefined();
    expect(w[1]?.type).toBe("audio_event");
  });

  it("clamps timestamps to the chunk and skips non-finite ones", () => {
    const w = chunkWords({
      chunk: { index: 0, startSec: 10, endSec: 20 },
      transcript: tr([{ word: "over", start: 9.5, end: 25 }, { word: "bad", start: Number.NaN, end: 1 }]),
    });
    expect(w).toHaveLength(1);
    expect(w[0]?.start).toBeGreaterThanOrEqual(10_000);
    expect(w[0]?.end).toBeLessThanOrEqual(20_000);
  });

  it("falls back to segments when the model returned no word timestamps", () => {
    const words = segmentsToWords([
      { id: 0, start: 10, end: 12, text: "hello brave world", speaker: 2 },
      { id: 1, start: 12, end: 13, text: "" },
    ]);
    expect(words.map((w) => w.word)).toEqual(["hello", "brave", "world"]);
    expect(words[0]?.start).toBe(10);
    expect(words[2]?.end).toBeCloseTo(12, 9);
    expect(words.every((w) => w.start <= w.end)).toBe(true);
    const merged = mergeTranscripts([{ chunk: { index: 0, startSec: 0, endSec: 60 }, transcript: { text: "x", words: [], segments: [{ id: 0, start: 1, end: 3, text: "two words" }] } }]);
    expect(merged.words).toHaveLength(2);
  });

  it("speakerOf prefers the label, then 'speaker_<n>'", () => {
    expect(speakerOf({ speakerLabel: "Anna", speaker: 3 })).toBe("Anna");
    expect(speakerOf({ speaker: 3 })).toBe("speaker_3");
    expect(speakerOf({})).toBeUndefined();
  });

  it("merged words feed straight into the cue builder", () => {
    const merged = mergeTranscripts([
      { chunk: { index: 0, startSec: 0, endSec: 300 }, transcript: tr([{ word: "Hello", start: 1, end: 1.4, speaker: 0 }, { word: "world.", start: 1.5, end: 2, speaker: 0 }]) },
      { chunk: { index: 1, startSec: 300, endSec: 600 }, transcript: tr([{ word: "Second", start: 1, end: 1.5, speaker: 0 }, { word: "chunk.", start: 1.6, end: 2, speaker: 0 }]) },
    ]);
    const cues = buildCues(merged.words);
    expect(cues.map((c) => c.text)).toEqual(["Hello world.", "Second chunk."]);
    expect(cues[1]?.start).toBe(301_000);
  });
});

// ---------------------------------------------------------------------------
describe("parseTranscriptionResponse", () => {
  it("reads verbose_json with top-level words, segments, speakers and usage", () => {
    const t = parseTranscriptionResponse(
      {
        text: "Hello world",
        language: "en",
        duration: 3.2,
        words: [
          { word: "Hello", start: 0, end: 0.4, speaker: 0, speaker_label: "speaker_0", confidence: 0.98 },
          { word: "world", start: 0.5, end: 1, speaker: 1 },
          { word: "(music)", start: 1, end: 3, type: "audio_event" },
        ],
        segments: [{ id: 0, start: 0, end: 1, text: "Hello world", speaker: 0 }],
        usage: { cost: 0.0004, seconds: 3.2, input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
      "elevenlabs/scribe-v2",
    );
    expect(t.words[0]).toMatchObject({ word: "Hello", speakerLabel: "speaker_0", speaker: 0, confidence: 0.98 });
    expect(t.words[2]?.type).toBe("audio_event");
    expect(t.language).toBe("en");
    expect(t.durationSec).toBe(3.2);
    expect(t.usage).toMatchObject({ costUsd: 0.0004, audioSeconds: 3.2, promptTokens: 5, completionTokens: 2 });
    expect(t.model).toBe("elevenlabs/scribe-v2");
  });

  it("reads OpenAI-style nested segment words and `text` word keys", () => {
    const t = parseTranscriptionResponse({
      text: "a b",
      segments: [{ id: 0, start: 0, end: 2, text: "a b", words: [{ word: "a", start: 0, end: 1 }, { text: "b", start: 1, end: 2 }] }],
    });
    expect(t.words.map((w) => w.word)).toEqual(["a", "b"]);
  });

  it("works with the plain json format (text only)", () => {
    const t = parseTranscriptionResponse({ text: "just text", usage: { cost: 0.001 } });
    expect(t.words).toEqual([]);
    expect(t.segments).toEqual([]);
    expect(t.usage?.costUsd).toBe(0.001);
  });

  it("rejects replies without text and ignores malformed words", () => {
    expect(() => parseTranscriptionResponse({ words: [] })).toThrow(ProviderError);
    expect(() => parseTranscriptionResponse(null)).toThrow(ProviderError);
    const t = parseTranscriptionResponse({ text: "x", words: [{ word: "ok", start: 0, end: 1 }, { word: "bad" }, 7, null] });
    expect(t.words).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("OpenRouterTranscriber (mocked fetch)", () => {
  const KEY = "sk-or-v1-abcdefghijklmnopqrstuvwxyz";
  const audio = new Uint8Array([79, 103, 103, 83, 0, 1, 2, 3, 250, 251, 252]);
  const okJson = { text: "hi", words: [{ word: "hi", start: 0, end: 0.3 }], segments: [{ id: 0, start: 0, end: 0.3, text: "hi" }], usage: { cost: 0.0001, seconds: 1 } };

  function setup(handler: (init: RequestInit, n: number) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return handler(init ?? {}, calls.length);
    }) as typeof globalThis.fetch;
    return { calls, fetch };
  }

  it("multipart: file part, verbose_json, word+segment granularities, diarize, keyterms", async () => {
    const { calls, fetch } = setup(() => new Response(JSON.stringify(okJson)));
    const client = new OpenRouterTranscriber({ apiKey: KEY, fetch });
    const res = await client.transcribe({ audio, format: "ogg", model: "elevenlabs/scribe-v2", language: "bg", diarize: true, keyterms: ["Acme", "Lisbon"] });
    expect(res.words[0]?.word).toBe("hi");
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    const init = calls[0]?.init as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined(); // fetch adds the multipart boundary
    const form = init.body as FormData;
    expect(form.get("model")).toBe("elevenlabs/scribe-v2");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["word", "segment"]);
    expect(form.get("language")).toBe("bg");
    expect(form.get("diarize")).toBe("true");
    expect(form.getAll("keyterms[]")).toEqual(["Acme", "Lisbon"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("audio.ogg");
    expect(file.type).toBe("audio/ogg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
  });

  it("json transport: base64 input_audio and the same options", async () => {
    const { calls, fetch } = setup(() => new Response(JSON.stringify(okJson)));
    const client = new OpenRouterTranscriber({ apiKey: KEY, fetch, transport: "json" });
    await client.transcribe({ audio: new Blob([audio]), format: "ogg", model: "openai/whisper-large-v3-turbo" });
    const init = calls[0]?.init as RequestInit;
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      model: "openai/whisper-large-v3-turbo",
      response_format: "verbose_json",
      timestamp_granularities: ["word", "segment"],
      input_audio: { format: "ogg" },
    });
    expect(Uint8Array.from(atob(body.input_audio.data), (c) => c.charCodeAt(0))).toEqual(audio);
    expect(body).not.toHaveProperty("diarize");
    expect(body).not.toHaveProperty("language");
  });

  it("base64 helper handles large inputs", () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(Uint8Array.from(atob(toBase64(big)), (c) => c.charCodeAt(0))).toEqual(big);
  });

  it("surfaces a 400 about diarization as a non-retryable ProviderError", async () => {
    const { calls, fetch } = setup(() => new Response(JSON.stringify({ error: { message: "diarize is not supported by this model" } }), { status: 400 }));
    const client = new OpenRouterTranscriber({ apiKey: KEY, fetch, sleep: async () => {} });
    const err = (await client.transcribe({ audio, format: "ogg", model: "m", diarize: true }).catch((e: unknown) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("transcribeChunks", () => {
  const chunks: Chunk[] = [
    { index: 0, startSec: 0, endSec: 300, durationSec: 300, estBytes: 1 },
    { index: 1, startSec: 300, endSec: 1000, durationSec: 700, estBytes: 1 },
    { index: 2, startSec: 1000, endSec: 1700, durationSec: 700, estBytes: 1 },
  ];
  const getAudio = async (c: Chunk) => ({ bytes: new Uint8Array([c.index]), format: "ogg" });

  function transcriber(handler: (req: TranscribeRequest, n: number) => Promise<Transcript> | Transcript): Transcriber & { calls: TranscribeRequest[] } {
    const calls: TranscribeRequest[] = [];
    return {
      calls,
      async transcribe(req) {
        calls.push(req);
        return handler(req, calls.length);
      },
    };
  }

  const reply = (req: TranscribeRequest, text = "word."): Transcript => {
    const idx = (req.audio as Uint8Array)[0] as number;
    return {
      text,
      words: [{ word: `w${idx}`, start: 1, end: 1.5, speaker: 0 }],
      segments: [],
      language: "en",
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.01, audioSeconds: 100 },
    };
  };

  it("transcribes in parallel, merges with offsets, reports chunks as they finish and sums cost", async () => {
    const t = transcriber(async (req) => {
      const idx = (req.audio as Uint8Array)[0] as number;
      await new Promise((r) => setTimeout(r, idx === 0 ? 20 : 1)); // chunk 0 is the slowest
      return reply(req);
    });
    const order: number[] = [];
    const res = await transcribeChunks({ chunks, getAudio, transcriber: t, model: "m", diarize: true, onChunk: (c) => order.push(c.chunk.index) });
    expect(res.words.map((w) => [w.text, w.start])).toEqual([
      ["w0", 1000],
      ["w1", 301_000],
      ["w2", 1_001_000],
    ]);
    expect(res.words.map((w) => w.speaker)).toEqual(["c0:speaker_0", "c1:speaker_0", "c2:speaker_0"]);
    expect(order.sort()).toEqual([0, 1, 2]);
    expect(res.usage.costUsd).toBeCloseTo(0.03, 9);
    expect(res.calls.map((c) => c.tag).sort()).toEqual(["asr:0", "asr:1", "asr:2"]);
    expect(t.calls.every((c) => c.diarize === true && c.model === "m")).toBe(true);
  });

  it("starts the first chunk first and limits concurrency", async () => {
    let now = 0;
    let max = 0;
    const started: number[] = [];
    const t = transcriber(async (req) => {
      started.push((req.audio as Uint8Array)[0] as number);
      now += 1;
      max = Math.max(max, now);
      await new Promise((r) => setTimeout(r, 5));
      now -= 1;
      return reply(req);
    });
    await transcribeChunks({ chunks, getAudio, transcriber: t, model: "m", concurrency: 2 });
    expect(started[0]).toBe(0);
    expect(max).toBe(2);
  });

  it("drops diarization when the model answers 400 about it, and says so", async () => {
    const t = transcriber((req) => {
      if (req.diarize) throw new ProviderError("OpenRouter 400 bad request: diarize is not supported", { status: 400 });
      return reply(req);
    });
    const res = await transcribeChunks({ chunks, getAudio, transcriber: t, model: "openai/whisper-large-v3-turbo", diarize: true, concurrency: 1 });
    expect(res.diarizationDropped).toBe(true);
    expect(res.words).toHaveLength(3);
    // after the first refusal the later chunks do not even try
    expect(t.calls.filter((c) => c.diarize).length).toBe(1);
  });

  it("retries a retryable provider error once, but not a permanent one", async () => {
    let n = 0;
    const flaky = transcriber((req) => {
      n += 1;
      if (n === 1) throw new ProviderError("502", { status: 502, retryable: true });
      return reply(req);
    });
    const res = await transcribeChunks({ chunks: [chunks[0] as Chunk], getAudio, transcriber: flaky, model: "m" });
    expect(res.words).toHaveLength(1);
    expect(flaky.calls).toHaveLength(2);

    const broken = transcriber(() => {
      throw new ProviderError("402 out of credits", { status: 402, retryable: false });
    });
    await expect(transcribeChunks({ chunks, getAudio, transcriber: broken, model: "m" })).rejects.toThrow(/out of credits/);
  });
});

// ---------------------------------------------------------------------------
// film defaults: the first minutes (fast start), then parallel chunks of at most 30 minutes. Speaker labels are
// mapped across chunks by the story notes, so smaller chunks cost no consistency and finish much sooner.

describe("chunk plan with the film defaults (24 kbps, 24 MB, 30-minute parallel chunks)", () => {
  const plan = (durationSec: number, extra: Partial<Parameters<typeof planChunks>[0]> = {}): Chunk[] => {
    const silences: Silence[] = [];
    for (let t = 15; t < durationSec; t += 20) silences.push({ start: t, end: t + 0.8 });
    return planChunks({ durationSec, silences, firstChunkSec: 300, bitrateKbps: ASR_BITRATE_KBPS, maxChunkSec: ASR_MAX_CHUNK_SEC, maxBytes: ASR_MAX_BYTES, ...extra });
  };

  it("the 92-minute film: five minutes, then three parallel chunks of at most 30 minutes", () => {
    const chunks = plan(5504.5);
    expect(chunks).toHaveLength(4);
    expect(chunks[0]?.durationSec).toBeGreaterThan(240);
    expect(chunks[0]?.durationSec).toBeLessThan(360);
    for (const c of chunks.slice(1)) {
      expect(c.durationSec).toBeLessThanOrEqual(ASR_MAX_CHUNK_SEC + 1);
      expect(c.estBytes).toBeLessThan(24_000_000);
    }
  });

  it("two hours: the first minutes plus 30-minute chunks, each far under the 25 MB limit", () => {
    const chunks = plan(7200);
    expect(chunks.length).toBeGreaterThanOrEqual(5);
    const mb = chunks.map((c) => c.estBytes / 1e6);
    expect(Math.max(...mb)).toBeLessThan(7);
  });

  it("a longer film is split at silences into chunks of at most 30 minutes, never over the size cap", () => {
    for (const hoursLong of [2.5, 3, 4.2]) {
      const chunks = plan(hoursLong * 3600);
      expect(chunks.length).toBeGreaterThanOrEqual(Math.ceil((hoursLong * 3600 - 300) / ASR_MAX_CHUNK_SEC) + 1);
      for (const c of chunks) {
        expect(c.estBytes).toBeLessThanOrEqual(24_000_000);
        expect(c.durationSec).toBeLessThanOrEqual(ASR_MAX_CHUNK_SEC + 1);
      }
      // the cuts are inside silences
      for (const c of chunks.slice(0, -1)) expect(c.endSec % 20).toBeGreaterThan(14.9);
    }
  });

  it("the 92-minute film cuts at five minutes, then evenly into chunks of at most 30 minutes", () => {
    const chunks = plan(5504.5, { firstChunkSec: 300 });
    const minutes = chunks.map((c) => Math.round(c.durationSec / 60));
    expect(minutes[0]).toBe(5);
    expect(Math.max(...minutes.slice(1))).toBeLessThanOrEqual(30);
    expect(minutes.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(91);
  });
});

describe("OpenRouterTranscriber: a long request gets a long time limit", () => {
  it("scales the time limit with the audio length, and never goes below the configured one", async () => {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout;
    // observe the limit by spying on AbortSignal.timeout, which the HTTP layer calls once per request
    AbortSignal.timeout = ((ms: number) => {
      timeouts.push(ms);
      return realTimeout.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout;
    try {
      const fetchStub = (async () => new Response(JSON.stringify({ text: "hi", words: [], segments: [] }), { status: 200 })) as unknown as typeof fetch;
      const t = new OpenRouterTranscriber({ apiKey: "sk-or-test-key-12345678", fetch: fetchStub });
      const audio = new Uint8Array(10);
      await t.transcribe({ audio, format: "ogg", model: "m" });
      await t.transcribe({ audio, format: "ogg", model: "m", durationSec: 300 });
      await t.transcribe({ audio, format: "ogg", model: "m", durationSec: 5204 });
    } finally {
      AbortSignal.timeout = realTimeout;
    }
    expect(timeouts[0]).toBe(180_000);
    expect(timeouts[1]).toBe(240_000); // 120 s + 300 s x 0.4
    expect(timeouts[2]).toBe(Math.round(120_000 + 5204 * 400)); // about 36 minutes for the 87-minute request
  });

  it("a fractional audio length never breaks the request (AbortSignal.timeout only takes whole milliseconds)", async () => {
    // the owner's 46-minute StreamSite episode: 1243.36875 s of audio gave a 617347.5 ms limit and ERR_OUT_OF_RANGE
    const fetchStub = (async () => new Response(JSON.stringify({ text: "hi", words: [], segments: [] }), { status: 200 })) as unknown as typeof fetch;
    const t = new OpenRouterTranscriber({ apiKey: "sk-or-test-key-12345678", fetch: fetchStub });
    await expect(t.transcribe({ audio: new Uint8Array(10), format: "ogg", model: "m", durationSec: 1243.36875 })).resolves.toBeDefined();
  });
});
