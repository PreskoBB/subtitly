import { describe, expect, it } from "vitest";
import {
  MemoryCheckpoint,
  ProviderError,
  buildBatchMessages,
  buildBibleMessages,
  buildSpeakerSheet,
  cueBudgets,
  overBudget,
  planBatches,
  reuseEarly,
  translateCues as translateCuesFor,
  translateSpeech,
  type Bible,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
  type Cue,
  type Usage,
  type Word,
} from "../src/index.js";

/** These tests translate into Bulgarian: the library itself has no default target language. */
const translateCues = (list: Parameters<typeof translateCuesFor>[0], o: Omit<Parameters<typeof translateCuesFor>[1], "targetLang"> & { targetLang?: string }) => translateCuesFor(list, { targetLang: "bg", ...o });

const usage = (cost = 0.001): Usage => ({ promptTokens: 100, completionTokens: 50, totalTokens: 150, costUsd: cost });

/** Cues one second apart, 0.9 s long, with a speaker label that cycles. */
function cues(n: number, text = (i: number) => `Line number ${i}.`): Cue[] {
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    return { id: i, start: i * 1000, end: i * 1000 + 900, text: text(i), speaker: i % 2 ? "c0:speaker_0" : "c0:speaker_1" };
  });
}

const BIBLE_JSON = JSON.stringify({ summary: "A test film.", characters: [{ name: "Anna", gender: "female", target: "Ана", speakerIds: ["c0:speaker_0"] }], speakerMap: { "c0:speaker_0": "Anna" }, relationships: [], glossary: [] });

/** Cue lines of a section of a prompt ("TRANSLATE THESE ...") as objects. */
function lines(req: ChatRequest, header = "TRANSLATE THESE"): { id: number; text: string; max?: number; draft?: string; src?: string }[] {
  const user = req.messages[req.messages.length - 1]?.content ?? "";
  const m = new RegExp(`${header}[^\\n]*\\n([\\s\\S]*?)\\n\\n`).exec(user);
  return m ? (m[1] as string).split("\n").map((l) => JSON.parse(l) as { id: number; text: string }) : [];
}

interface Mock extends ChatClient {
  requests: ChatRequest[];
  calls(prefix: string): number;
}

function mock(opts: { translate?: (c: { id: number; text: string; max?: number }) => string; shorten?: (c: { id: number; draft: string; max: number }) => string; failBatchWith?: (req: ChatRequest) => unknown } = {}): Mock {
  const requests: ChatRequest[] = [];
  return {
    requests,
    calls: (prefix) => requests.filter((r) => (r.tag ?? "").startsWith(prefix)).length,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req);
      await new Promise((r) => setTimeout(r, 1));
      const tag = req.tag ?? "";
      let text: string;
      if (tag.startsWith("bible")) text = BIBLE_JSON;
      else if (tag.startsWith("shorten")) {
        const wanted = lines(req, "SHORTEN THESE") as unknown as { id: number; draft: string; max: number }[];
        text = JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), opts.shorten ? opts.shorten(c) : c.draft.slice(0, c.max)])));
      } else {
        const err = opts.failBatchWith?.(req);
        if (err) throw err;
        const wanted = lines(req);
        text = JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), opts.translate ? opts.translate(c) : `[bg] ${c.text}`])));
      }
      return { text, usage: usage(), model: req.model };
    },
  };
}

describe("character budgets", () => {
  it("a cue's budget is what can be read in the time it can be on screen, at 17 cps, between 12 and 84", () => {
    const list: Cue[] = [
      { id: 1, start: 0, end: 2000, text: "a" }, // the next cue is 4 s away: room until 3.92 s -> 66
      { id: 2, start: 4000, end: 4300, text: "b" }, // spoken in 0.3 s but 4.92 s are free before the next one -> 83
      { id: 3, start: 9000, end: 9100, text: "c" }, // 11 s are free, but a cue is never shown longer than 7 s -> 119, capped at 2 x 42
      { id: 4, start: 20_000, end: 40_000, text: "d" },
      { id: 5, start: 40_100, end: 40_300, text: "e" }, // the last cue, 0.2 s long: the 1 s minimum -> 17
    ];
    const b = cueBudgets(list);
    expect([1, 2, 3, 4, 5].map((id) => b.get(id))).toEqual([66, 83, 84, 84, 17]);
    expect(cueBudgets(list, { maxCps: 12 }).get(5)).toBe(12);
    expect(overBudget("x".repeat(44), 34)).toBe(false); // 29% over
    expect(overBudget("x".repeat(45), 34)).toBe(true);
    expect(overBudget("line one\nline two", 40)).toBe(false);
  });

  it("the budget travels with every cue as \"max\" and the prompt asks to condense to fit", () => {
    const list = cues(6);
    const batch = planBatches(list, {})[0]!;
    const budgets = cueBudgets(list);
    const msgs = buildBatchMessages(batch, { targetLang: "bg", budgets, maxCps: 17 });
    const user = msgs[1]?.content ?? "";
    expect(lines({ model: "m", messages: msgs }).map((c) => c.max)).toEqual(list.map((c) => budgets.get(c.id)));
    expect(user).toContain('"max":');
    expect(msgs[0]?.content).toContain('has "max"');
    expect(msgs[0]?.content).toContain("17 characters per second");
    expect(msgs[0]?.content).toContain("Never drop a whole sentence");
    // without budgets the prompt is the old one
    const plain = buildBatchMessages(batch, { targetLang: "bg" });
    expect(plain[1]?.content).not.toContain('"max":');
    expect(plain[0]?.content).not.toContain('has "max"');
  });
});

describe("translateCues: shorten retry", () => {
  it("asks again, alone, for the cues that came back more than 30% over budget, and uses the shorter answer", async () => {
    const list = cues(10); // 0.9 s cues, 100 ms apart: budget 17
    const long = "Това е твърде дълъг превод за толкова кратко време на екрана";
    const client = mock({ translate: (c) => (c.id % 5 === 0 ? long : `Ред ${c.id}`), shorten: (c) => `Кратко ${c.id}` });
    const r = await translateCues(list, { client, model: "m", promptVersion: 3, reasoningEffort: "medium", postProcess: false });
    expect(client.calls("shorten")).toBe(1);
    const asked = lines(client.requests.find((q) => q.tag?.startsWith("shorten")) as ChatRequest, "SHORTEN THESE") as unknown as { id: number; draft: string; max: number }[];
    expect(asked.map((a) => a.id)).toEqual([5, 10]);
    expect(asked.every((a) => a.draft === long && a.max === 17)).toBe(true);
    expect(r.rawCues.find((c) => c.id === 5)?.text).toBe("Кратко 5");
    expect(r.rawCues.find((c) => c.id === 3)?.text).toBe("Ред 3");
    expect(r.shortened).toEqual({ over: 2, improved: 2 });
    // the shorten call thinks little: low
    expect(client.requests.find((q) => q.tag?.startsWith("shorten"))?.reasoningEffort).toBe("low");
  });

  it("keeps the first translation when the retry is no shorter, or cannot be parsed, and never fails the job", async () => {
    const list = cues(5);
    const long = "Това е твърде дълъг превод за толкова кратко време на екрана";
    const same = await translateCues(list, { client: mock({ translate: () => long, shorten: (c) => c.draft + "!" }), model: "m", postProcess: false });
    expect(same.rawCues.every((c) => c.text === long)).toBe(true);
    expect(same.shortened).toEqual({ over: 5, improved: 0 });

    const broken: ChatClient = {
      chat: async (req) => {
        if ((req.tag ?? "").startsWith("shorten")) return { text: "not json at all", usage: usage(), model: "m" };
        return mock({ translate: () => long }).chat(req);
      },
    };
    const r = await translateCues(list, { client: broken, model: "m", postProcess: false });
    expect(r.rawCues.every((c) => c.text === long)).toBe(true);
  });

  it("can be switched off, and so can the budgets", async () => {
    const list = cues(5);
    const long = "Това е твърде дълъг превод за толкова кратко време на екрана";
    const c1 = mock({ translate: () => long });
    await translateCues(list, { client: c1, model: "m", shorten: false, postProcess: false });
    expect(c1.calls("shorten")).toBe(0);
    const c2 = mock({ translate: () => long });
    const r = await translateCues(list, { client: c2, model: "m", budgets: false, postProcess: false });
    expect(c2.calls("shorten")).toBe(0);
    expect(r.budgetOf).toEqual({});
    expect(lines(c2.requests.find((q) => q.tag?.startsWith("batch")) as ChatRequest).every((x) => x.max === undefined)).toBe(true);
  });
});

describe("translateCues: checkpoint and resume", () => {
  it("saves the story notes and every finished batch, and a second run pays for nothing", async () => {
    const list = cues(300);
    const store = new MemoryCheckpoint();
    const a = mock();
    const first = await translateCues(list, { client: a, model: "m", batchSize: 100, checkpoint: store, postProcess: false });
    expect(first.batches).toBe(3);
    expect([...store.records.keys()].sort()).toEqual(["batch-1-100", "batch-101-200", "batch-201-300", "bible"]);
    expect(a.requests.length).toBe(4);

    const b = mock();
    const second = await translateCues(list, { client: b, model: "m", batchSize: 100, checkpoint: store, postProcess: false });
    expect(b.requests).toHaveLength(0);
    expect(second.resumed).toEqual({ bible: true, batches: 3 });
    expect(second.usage.costUsd ?? 0).toBe(0);
    expect(second.rawCues.map((c) => c.text)).toEqual(first.rawCues.map((c) => c.text));
  });

  it("a crash in the middle loses nothing: the batches that finished are kept and only the rest is paid for on resume", async () => {
    const list = cues(300);
    const store = new MemoryCheckpoint();
    // the second batch fails for good (its ids are 101..200), the others work
    const flaky = mock({
      failBatchWith: (req) => (lines(req).some((c) => c.id === 150) ? new ProviderError("provider exploded", { status: 500, retryable: false }) : undefined),
    });
    await expect(translateCues(list, { client: flaky, model: "m", batchSize: 100, checkpoint: store, scheduler: false, postProcess: false })).rejects.toThrow(/exploded/);
    expect(store.records.has("batch-1-100")).toBe(true);
    expect(store.records.has("batch-201-300")).toBe(true);
    expect(store.records.has("batch-101-200")).toBe(false);
    expect(store.records.has("bible")).toBe(true);

    const fixed = mock();
    const r = await translateCues(list, { client: fixed, model: "m", batchSize: 100, checkpoint: store, postProcess: false });
    expect(fixed.requests.map((q) => q.tag)).toEqual(["batch:1"]); // one call: the batch that was missing
    expect(r.resumed).toEqual({ bible: true, batches: 2 });
    expect(r.rawCues).toHaveLength(300);
    expect(r.rawCues.every((c) => c.text.startsWith("[bg] "))).toBe(true);
  });

  it("ignores a record made by something else (another model, other source text) and `resume: false` starts from nothing", async () => {
    const list = cues(120);
    const store = new MemoryCheckpoint();
    await translateCues(list, { client: mock(), model: "model-a", checkpoint: store, postProcess: false });

    const other = mock();
    await translateCues(list, { client: other, model: "model-b", checkpoint: store, postProcess: false });
    expect(other.requests.length).toBeGreaterThan(0); // another model: nothing reused

    const edited = list.map((c) => (c.id === 7 ? { ...c, text: "Something else entirely." } : c));
    const third = mock();
    const r = await translateCues(edited, { client: third, model: "model-b", checkpoint: store, postProcess: false });
    expect(r.resumed.batches).toBe(0);

    const fourth = mock();
    const again = await translateCues(edited, { client: fourth, model: "model-b", checkpoint: store, resume: false, postProcess: false });
    expect(fourth.requests.length).toBeGreaterThan(0);
    expect(again.resumed).toEqual({ bible: false, batches: 0 });
  });

  it("a checkpoint that cannot be read or written never stops the translation", async () => {
    const broken = {
      load: async () => {
        throw new Error("disk gone");
      },
      save: async () => {
        throw new Error("disk full");
      },
    };
    const r = await translateCues(cues(30), { client: mock(), model: "m", checkpoint: broken, postProcess: false });
    expect(r.rawCues).toHaveLength(30);
  });

  it("default batches are 120 cues", async () => {
    expect(planBatches(cues(250), {}).map((b) => b.cues.length)).toEqual([120, 130]);
    expect(Math.max(...planBatches(cues(1000), {}).map((b) => b.cues.length))).toBeLessThanOrEqual(144);
    const r = await translateCues(cues(250), { client: mock(), model: "m", postProcess: false });
    expect(r.batches).toBe(2);
  });
});

describe("translateCues: prefilled cues and the story notes", () => {
  it("cues that already have a translation are not sent again, but stay in the context of their neighbours", async () => {
    const list = cues(40);
    const prefilled = new Map<number, string>(list.filter((c) => c.id <= 10).map((c) => [c.id, `[done] ${c.id}`]));
    const c = mock();
    const r = await translateCues(list, { client: c, model: "m", prefilled, postProcess: false });
    const sent = c.requests.filter((q) => q.tag?.startsWith("batch")).flatMap((q) => lines(q).map((x) => x.id));
    expect(Math.min(...sent)).toBe(11);
    expect(sent).toHaveLength(30);
    expect(r.rawCues.slice(0, 10).every((x, i) => x.text === `[done] ${i + 1}`)).toBe(true);
    const user = c.requests.find((q) => q.tag?.startsWith("batch"))?.messages[1]?.content ?? "";
    expect(user).toContain("CONTEXT BEFORE");
    expect(user).toContain('"id":10');
  });

  it("the story notes are made with low thinking, whatever the batches use", async () => {
    const c = mock();
    await translateCues(cues(20), { client: c, model: "m", reasoningEffort: "medium", postProcess: false });
    expect(c.requests.find((q) => q.tag === "bible")?.reasoningEffort).toBe("low");
    expect(c.requests.find((q) => q.tag === "batch:0")?.reasoningEffort).toBe("medium");
    const lower = mock();
    await translateCues(cues(20), { client: lower, model: "m", reasoningEffort: "minimal", postProcess: false });
    expect(lower.requests.find((q) => q.tag === "bible")?.reasoningEffort).toBe("minimal");
    const explicit = mock();
    await translateCues(cues(20), { client: explicit, model: "m", reasoningEffort: "medium", bibleReasoningEffort: "high", postProcess: false });
    expect(explicit.requests.find((q) => q.tag === "bible")?.reasoningEffort).toBe("high");
  });

  it("the story-notes prompt lists every speaker label with sample lines so the model can map labels to characters", () => {
    const list: Cue[] = [
      ...Array.from({ length: 6 }, (_, k) => ({ id: k + 1, start: k * 3000, end: k * 3000 + 2000, text: `Hildy line ${k}, long enough to be a sample.`, speaker: "c1:speaker_0" })),
      ...Array.from({ length: 6 }, (_, k) => ({ id: k + 7, start: 60_000 + k * 3000, end: 60_000 + k * 3000 + 2000, text: `Hildy again ${k}, the same woman in the next part.`, speaker: "c2:speaker_5" })),
      { id: 13, start: 100_000, end: 101_000, text: "Noise.", speaker: "c2:speaker_19" },
    ];
    const sheet = buildSpeakerSheet(list);
    expect(sheet).toContain("c1:speaker_0 (6 cues, first at 0:00)");
    expect(sheet).toContain("c2:speaker_5 (6 cues, first at 1:00)");
    expect(sheet).not.toContain("speaker_19"); // a one-cue label is noise
    expect(sheet.split("\n")[1]).toMatch(/"Hildy/);
    const msgs = buildBibleMessages({ transcript: "x", targetLang: "bg", speakerSheet: sheet });
    expect(msgs[0]?.content).toContain("the same person has a different label in each part of the film");
    expect(msgs[0]?.content).toContain("gender must come from the story");
    expect(msgs[1]?.content).toContain("SPEAKER LABELS");
    // no sheet, no speaker rule
    expect(buildBibleMessages({ transcript: "x", targetLang: "bg" })[1]?.content).not.toContain("SPEAKER LABELS");
    expect(buildSpeakerSheet(cues(5).map(({ speaker: _s, ...c }) => c))).toBe("");
  });

  it("the speaker map from the notes names the speakers in every batch, so genders come from the story", async () => {
    const c = mock();
    await translateCues(cues(20), { client: c, model: "m", postProcess: false });
    const user = c.requests.find((q) => q.tag?.startsWith("batch"))?.messages[1]?.content ?? "";
    expect(user).toContain('"speaker":"Anna (f)"');
  });
});

describe("rate limits inside translateCues", () => {
  it("a 429 on a batch is waited out and the job still finishes, with the scheduler's story in the result", async () => {
    let hit = false;
    const inner = mock();
    const client: ChatClient = {
      chat: async (req) => {
        if (!hit && (req.tag ?? "").startsWith("batch")) {
          hit = true;
          throw new ProviderError("OpenRouter 429 rate limited: limited to 20 requests per minute", { status: 429, retryable: true, retryAfterMs: 5 });
        }
        return inner.chat(req);
      },
    };
    const r = await translateCues(cues(250), { client, model: "m", batchSize: 50, concurrency: 4, postProcess: false });
    expect(r.rawCues.every((x) => x.text.startsWith("[bg] "))).toBe(true);
    expect(r.scheduler?.rateLimited).toBe(1);
    expect(r.scheduler?.lowestLimit).toBe(2);
    expect(r.scheduler?.rpm).toBe(20);
    expect(r.scheduler?.startParallel).toBe(4);
  });

  it("the first parallel calls: six by default", async () => {
    let running = 0;
    let peak = 0;
    const inner = mock();
    const client: ChatClient = {
      chat: async (req) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return inner.chat(req);
      },
    };
    await translateCues(cues(300), { client, model: "m", batchSize: 50, bible: false, postProcess: false }); // six batches
    expect(peak).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// listening and translating at once

/** Words of one cue's sentence at 300 ms each. */
function sentenceWords(i: number, at: number, speaker: string): Word[] {
  return `Sentence number ${i} is spoken here.`.split(" ").map((tok, k) => ({ text: tok, start: at + k * 300, end: at + k * 300 + 280, speaker }));
}

function film(n: number, perSentenceMs = 4000): Word[] {
  return Array.from({ length: n }, (_, i) => sentenceWords(i + 1, i * perSentenceMs, i < n / 2 ? "c0:speaker_0" : "c1:speaker_3")).flat();
}

describe("translateSpeech: the first minutes are translated while the rest is still being heard", () => {
  it("translates the first part as soon as it is heard, then only the cues that are left; nothing is translated twice", async () => {
    const words = film(40);
    const firstWords = words.filter((w) => w.speaker === "c0:speaker_0");
    const untilMs = Math.max(...firstWords.map((w) => w.end)) + 500;
    const c = mock();
    const order: string[] = [];
    let release!: () => void;
    const restHeard = new Promise<void>((r) => (release = r));
    const result = translateSpeech({
      first: Promise.resolve({ words: firstWords, language: "en", untilMs }),
      all: restHeard.then(() => ({ words, language: "en" })),
      translate: { client: c, model: "m", targetLang: "bg", postProcess: false, bibleReasoningEffort: "low" },
      onEarly: (e) => {
        order.push(`early:${e.sourceCues.length}`);
        // the rest of the film is released only after the first minutes are ready
        release();
      },
    });
    const r = await result;
    expect(order).toHaveLength(1);
    const early = r.early;
    expect(early?.cues).toBeGreaterThan(5);
    expect(early?.reused).toBeGreaterThanOrEqual((early?.cues ?? 0) - 2); // all but the cues at the seam
    // every source sentence reached the model exactly once (except the seam, which may differ by a cue)
    const sent = c.requests.filter((q) => q.tag?.startsWith("batch")).flatMap((q) => lines(q).map((x) => x.text));
    const unique = new Set(sent);
    expect(sent.length - unique.size).toBeLessThanOrEqual(2);
    expect(r.translation.rawCues.every((x) => x.text.startsWith("[bg] ") || !/\p{L}/u.test(x.text))).toBe(true);
    expect(r.sourceCues.length).toBe(r.translation.cues.length);
    // two story-notes calls: quick notes for the first minutes, full notes for the film
    expect(c.requests.filter((q) => q.tag === "bible")).toHaveLength(2);
    const full = c.requests.filter((q) => q.tag === "bible")[1]?.messages[1]?.content ?? "";
    expect(full).toContain("NOTES ALREADY IN USE");
    expect(full).toContain("SPEAKER LABELS");
    expect(r.timings.earlyReadyMs).toBeDefined();
  });

  it("an early failure never fails the job: the whole film is translated normally", async () => {
    const words = film(20);
    let n = 0;
    const base = mock();
    const client: ChatClient = {
      chat: async (req) => {
        if (n++ === 0) throw new ProviderError("quick notes broke", { status: 500, retryable: false });
        return base.chat(req);
      },
    };
    const r = await translateSpeech({
      first: Promise.resolve({ words: words.slice(0, 40), language: "en", untilMs: 9000 }),
      all: Promise.resolve({ words, language: "en" }),
      translate: { client, model: "m", targetLang: "bg", postProcess: false, scheduler: false },
    });
    expect(r.early?.error).toMatch(/quick notes broke/);
    expect(r.translation.rawCues.every((x) => x.text.startsWith("[bg] "))).toBe(true);
  });

  it("no first part, no early work", async () => {
    const c = mock();
    const r = await translateSpeech({ all: Promise.resolve({ words: film(10), language: "en" }), translate: { client: c, model: "m", targetLang: "bg", postProcess: false } });
    expect(r.early).toBeUndefined();
    expect(c.requests.filter((q) => q.tag === "bible")).toHaveLength(1);
  });

  it("reuseEarly matches by text, speaker and place in time, and does not use a translation twice", () => {
    const src = (id: number, start: number, text: string): Cue => ({ id, start, end: start + 1000, text, speaker: "s" });
    const early = [src(1, 0, "Hello."), src(2, 2000, "Hello."), src(3, 4000, "Bye.")];
    const raw = early.map((c) => ({ ...c, text: `[bg] ${c.text}${c.id}` }));
    const full = [src(1, 10, "Hello."), src(2, 2100, "Hello."), src(3, 3900, "Bye."), src(4, 6000, "Bye."), src(5, 4000, "Different.")];
    const m = reuseEarly(full, early, raw, 5000);
    expect([...m]).toEqual([
      [1, "[bg] Hello.1"],
      [2, "[bg] Hello.2"],
      [3, "[bg] Bye.3"],
    ]);
  });
});

describe("the story notes keep their shape", () => {
  it("an object bible passed in is used as it is", async () => {
    const bible: Bible = { summary: "s", characters: [], speakerMap: {}, relationships: [], glossary: [] };
    const c = mock();
    const r = await translateCues(cues(10), { client: c, model: "m", bible, postProcess: false });
    expect(c.calls("bible")).toBe(0);
    expect(r.bible).toBe(bible);
  });
});
