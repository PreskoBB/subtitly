import { describe, expect, it } from "vitest";
import {
  BatchTranslationError,
  BibleParseError,
  OpenRouterChatClient,
  ProviderError,
  UsageTracker,
  buildBatchMessages,
  buildBible,
  buildSystemPrompt,
  buildTranscript,
  createLimiter,
  extractJson,
  isTranslatable,
  parseBatchReply,
  parseBible,
  planBatches,
  renderBible,
  speakerLabel,
  trackUsage,
  translateBatch,
  translateCues as translateCuesFor,
} from "../src/index.js";
import type { Bible, ChatClient, ChatRequest, ChatResponse, Cue, Usage } from "../src/index.js";

// ---------------------------------------------------------------------------
// helpers

function cues(n: number, opts: { sentenceEvery?: number; textOf?: (i: number) => string } = {}): Cue[] {
  const every = opts.sentenceEvery ?? 3;
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    const base = opts.textOf ? opts.textOf(i) : `Line number ${i}`;
    return { id: i, start: i * 2000, end: i * 2000 + 1500, text: i % every === 0 ? `${base}.` : `${base},` };
  });
}

/** These tests translate into Bulgarian: the library itself has no default target language. */
const translateCues = (cues: Parameters<typeof translateCuesFor>[0], o: Omit<Parameters<typeof translateCuesFor>[1], "targetLang"> & { targetLang?: string }) => translateCuesFor(cues, { targetLang: "bg", ...o });

const usage = (cost = 0.001, p = 100, c = 50): Usage => ({ promptTokens: p, completionTokens: c, totalTokens: p + c, costUsd: cost });

/** Pull the cue lines of the "TRANSLATE THESE" section out of a batch prompt. */
function requestedCues(req: ChatRequest): { id: number; speaker?: string; text: string }[] {
  const user = req.messages[req.messages.length - 1]?.content ?? "";
  const section = /TRANSLATE THESE[^\n]*\n([\s\S]*?)\n\n/.exec(user);
  if (!section) return [];
  return (section[1] as string).split("\n").map((l) => JSON.parse(l) as { id: number; speaker?: string; text: string });
}

const BIBLE_JSON = JSON.stringify({
  summary: "A sci-fi explainer about AI agents.",
  genre: "documentary",
  tone: "casual narration",
  sourceLanguage: "en",
  characters: [{ name: "Narrator", gender: "neutral", target: "Разказвач", speakerIds: ["c0:speaker_0"] }],
  speakerMap: { "c0:speaker_0": "Narrator" },
  relationships: [],
  glossary: [{ source: "LLM", target: "ГЕМ" }],
});

interface MockOpts {
  /** return a reply for a batch; default = translate everything */
  batch?: (req: ChatRequest, call: number, wanted: { id: number; text: string }[]) => string;
  bible?: string | ((req: ChatRequest) => string);
  cost?: number;
}

function mockClient(opts: MockOpts = {}): ChatClient & { requests: ChatRequest[]; inFlight: { max: number } } {
  const requests: ChatRequest[] = [];
  const inFlight = { now: 0, max: 0 };
  let batchCalls = 0;
  return {
    requests,
    inFlight,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req);
      inFlight.now += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.now);
      await new Promise((r) => setTimeout(r, 2));
      inFlight.now -= 1;
      let text: string;
      if (req.tag?.startsWith("bible")) {
        text = typeof opts.bible === "function" ? opts.bible(req) : (opts.bible ?? BIBLE_JSON);
      } else {
        const wanted = requestedCues(req);
        batchCalls += 1;
        text = opts.batch
          ? opts.batch(req, batchCalls, wanted)
          : JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), `[bg] ${c.text}`])));
      }
      return { text, usage: usage(opts.cost ?? 0.001), model: req.model };
    },
  };
}

// ---------------------------------------------------------------------------

describe("extractJson", () => {
  it("accepts plain, fenced and chatty replies, and trailing commas", () => {
    expect(extractJson('{"a": 1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! Here you go:\n{"a": {"b": 2}}\nHope that helps')).toEqual({ a: { b: 2 } });
    expect(extractJson('{"a": 1, "b": [1,2,],}')).toEqual({ a: 1, b: [1, 2] });
    expect(() => extractJson("no json here")).toThrow();
  });
});

describe("createLimiter", () => {
  it("never runs more than N tasks at once and keeps results", async () => {
    const limit = createLimiter(3);
    let now = 0;
    let max = 0;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        limit(async () => {
          now += 1;
          max = Math.max(max, now);
          await new Promise((r) => setTimeout(r, 3));
          now -= 1;
          return i * 2;
        }),
      ),
    );
    expect(max).toBe(3);
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i * 2));
  });

  it("keeps going after a task fails", async () => {
    const limit = createLimiter(1);
    const a = limit(async () => {
      throw new Error("boom");
    });
    const b = limit(async () => "ok");
    await expect(a).rejects.toThrow("boom");
    await expect(b).resolves.toBe("ok");
  });
});

describe("planBatches", () => {
  it("covers every translatable cue exactly once, in order, with context windows", () => {
    const all = cues(250);
    const batches = planBatches(all, { batchSize: 80, contextSize: 10 });
    expect(batches.length).toBe(3);
    const flat = batches.flatMap((b) => b.cues.map((c) => c.id));
    expect(flat).toEqual(all.map((c) => c.id));
    const second = batches[1] as (typeof batches)[number];
    expect(second.before).toHaveLength(10);
    expect((second.before[9] as Cue).id).toBe((second.cues[0] as Cue).id - 1);
    expect(second.after).toHaveLength(10);
    expect(batches[0]?.before).toHaveLength(0);
    expect(batches[batches.length - 1]?.after).toHaveLength(0);
  });

  it("ends batches at sentence ends when it can", () => {
    const all = cues(300, { sentenceEvery: 7 });
    for (const b of planBatches(all, { batchSize: 80 }).slice(0, -1)) {
      const last = b.cues[b.cues.length - 1] as Cue;
      expect(last.text.endsWith(".")).toBe(true);
    }
  });

  it("does not leave a tiny last batch, and handles small inputs", () => {
    const b = planBatches(cues(90), { batchSize: 80 });
    expect(b).toHaveLength(1);
    expect(planBatches([], {})).toEqual([]);
    expect(planBatches(cues(3), { batchSize: 80 })).toHaveLength(1);
  });

  it("leaves cues without letters out of the batches but keeps them as context", () => {
    const all: Cue[] = [
      { id: 1, start: 0, end: 1000, text: "Hello there." },
      { id: 2, start: 1000, end: 2000, text: "♪♪" },
      { id: 3, start: 2000, end: 3000, text: "..." },
      { id: 4, start: 3000, end: 4000, text: "Goodbye." },
    ];
    expect(isTranslatable(all[1] as Cue)).toBe(false);
    expect(isTranslatable({ id: 5, start: 0, end: 1, text: "♪ La la ♪" })).toBe(true);
    const batches = planBatches(all, { contextSize: 5 });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.cues.map((c) => c.id)).toEqual([1, 4]);
    expect(batches[0]?.before).toEqual([]);
    expect(batches[0]?.after).toEqual([]);
  });
});

describe("parseBatchReply", () => {
  const want = cues(3);

  it("accepts the exact id set", () => {
    const m = parseBatchReply('{"1":"Едно","2":"Две","3":"Три"}', want);
    expect([...m.entries()]).toEqual([
      [1, "Едно"],
      [2, "Две"],
      [3, "Три"],
    ]);
  });

  it("accepts fenced JSON, a wrapper object and an id/text array", () => {
    expect(parseBatchReply('```json\n{"1":"a","2":"b","3":"c"}\n```', want).size).toBe(3);
    expect(parseBatchReply('{"translations":{"1":"a","2":"b","3":"c"}}', want).size).toBe(3);
    expect(parseBatchReply('[{"id":1,"text":"a"},{"id":2,"text":"b"},{"id":3,"text":"c"}]', want).get(2)).toBe("b");
    expect(parseBatchReply('{"1":["ред едно","ред две"],"2":"b","3":"c"}', want).get(1)).toBe("ред едно\nред две");
  });

  it("rejects missing ids, extra ids, non-strings, blanks and bad JSON with specific problems", () => {
    const err = (text: string): string[] => {
      try {
        parseBatchReply(text, want);
      } catch (e) {
        return (e as { problems: string[] }).problems;
      }
      return [];
    };
    expect(err('{"1":"a","3":"c"}').join()).toContain("missing ids: 2");
    expect(err('{"1":"a","2":"b","3":"c","4":"d"}').join()).toContain("unexpected ids: 4");
    expect(err('{"1":"a","2":5,"3":"c"}').join()).toContain("id 2: value is not a string");
    expect(err('{"1":"a","2":"  ","3":"c"}').join()).toContain("id 2: empty translation");
    expect(err("not json at all").length).toBeGreaterThan(0);
    expect(err('["x"]').length).toBeGreaterThan(0);
  });

  it("is strict about the id set: off-by-one ids fail", () => {
    expect(() => parseBatchReply('{"2":"a","3":"b","4":"c"}', want)).toThrow(/missing ids: 1/);
  });
});

describe("prompts", () => {
  const bible: Bible = parseBible(
    JSON.stringify({
      summary: "Two friends argue.",
      characters: [
        { name: "Anna", gender: "female", target: "Ана", speakerIds: ["c0:speaker_0"] },
        { name: "Peter", gender: "male", target: "Петър", speakerIds: ["c0:speaker_1"] },
      ],
      relationships: [{ from: "Anna", to: "Peter", address: "informal", mutual: true }],
      glossary: [{ source: "the Hub", target: "Хъбът" }],
    }),
  );

  it("system prompt carries the rules, target language and bible", () => {
    const sys = buildSystemPrompt({ targetLang: "bg", sourceLang: "en", bible });
    expect(sys).toContain("English into natural, spoken Bulgarian");
    expect(sys).toContain("keep each cue's content inside its own cue");
    expect(sys).toContain("42 characters");
    expect(sys).toContain("♪");
    expect(sys).toContain("ти");
    expect(sys).toContain("Anna -> Ана (female");
    expect(sys).toContain("Anna <-> Peter: informal (ти)");
    expect(sys).toContain("the Hub => Хъбът");
  });

  it("user prompt separates context from the cues to translate and names the ids", () => {
    const all = cues(10);
    const [batch] = planBatches(all.slice(3, 6).map((c, i) => ({ ...c, id: 4 + i })), {});
    const msgs = buildBatchMessages(
      { cues: all.slice(3, 6), before: all.slice(0, 3), after: all.slice(6, 8) },
      { targetLang: "bg", bible },
    );
    expect(batch).toBeDefined();
    const user = msgs[1]?.content ?? "";
    expect(user).toContain("CONTEXT BEFORE (read-only, do not translate)");
    expect(user).toContain("TRANSLATE THESE 3 CUES (ids 4..6)");
    expect(user).toContain("CONTEXT AFTER (read-only, do not translate)");
    expect(user).toContain('exactly these 3 keys: "4", "5", "6"');
    expect(msgs[0]?.role).toBe("system");
  });

  it("flattens source line breaks but keeps dash dialogue and music lines as they are", () => {
    const one: Cue = { id: 1, start: 0, end: 1000, text: "Thousands of AIs are placed in\nsolitary confinement." };
    const dash: Cue = { id: 2, start: 1000, end: 2000, text: "- Where were you?\n- At home." };
    const music: Cue = { id: 3, start: 2000, end: 3000, text: "♪ La la\nla la ♪" };
    const user = buildBatchMessages({ cues: [one, dash, music], before: [], after: [] }, { targetLang: "bg" })[1]?.content ?? "";
    expect(user).toContain('"text":"Thousands of AIs are placed in solitary confinement."');
    expect(user).toContain('"text":"- Where were you?\\n- At home."');
    expect(user).toContain('"text":"♪ La la\\nla la ♪"');
  });

  it("shows the character and gender instead of a raw speaker id", () => {
    const c: Cue = { id: 1, start: 0, end: 1000, text: "Hi", speaker: "c0:speaker_0" };
    expect(speakerLabel(c, bible)).toBe("Anna (f)");
    expect(speakerLabel({ ...c, speaker: "c9:x" }, bible)).toBe("c9:x");
    expect(speakerLabel({ ...c, speaker: undefined }, bible)).toBeUndefined();
    expect(speakerLabel({ ...c, speakers: ["c0:speaker_0", "c0:speaker_1"] }, bible)).toBe("Anna (f) / Peter (m)");
  });

  it("builds a transcript with speaker labels and samples long ones", () => {
    const list: Cue[] = [
      { id: 1, start: 0, end: 1, text: "Hello <i>there</i>", speaker: "A" },
      { id: 2, start: 1, end: 2, text: "again", speaker: "A" },
      { id: 3, start: 2, end: 3, text: "Hi", speaker: "B" },
    ];
    expect(buildTranscript(list)).toBe("[A] Hello there\nagain\n[B] Hi");
    const big = Array.from({ length: 4000 }, (_, i) => ({ id: i + 1, start: 0, end: 1, text: `sentence number ${i} of a very long film` }));
    const sampled = buildTranscript(big, { maxChars: 20_000 });
    expect(sampled.length).toBeLessThan(30_000);
    expect(sampled).toContain("[...]");
  });
});

describe("parseBible", () => {
  it("normalises a valid reply", () => {
    const b = parseBible("```json\n" + BIBLE_JSON + "\n```");
    expect(b.summary).toMatch(/AI agents/);
    expect(b.characters[0]).toMatchObject({ name: "Narrator", gender: "neutral", target: "Разказвач" });
    expect(b.speakerMap["c0:speaker_0"]).toBe("Narrator");
    expect(b.glossary).toEqual([{ source: "LLM", target: "ГЕМ" }]);
  });

  it("coerces gender and address spellings and fills speakerMap from characters", () => {
    const b = parseBible(
      JSON.stringify({
        summary: "x",
        characters: [{ name: "Maria", gender: "F", speakerIds: ["s1"] }, { name: "Group", gender: "Plural" }, { name: "Odd", gender: "robot" }],
        relationships: [{ from: "A", to: "B", address: "Formal" }, { from: "B", to: "A", address: "whatever" }],
      }),
    );
    expect(b.characters.map((c) => c.gender)).toEqual(["female", "plural", "unknown"]);
    expect(b.characters[0]?.target).toBe("Maria");
    expect(b.speakerMap).toEqual({ s1: "Maria" });
    expect(b.relationships.map((r) => r.address)).toEqual(["formal", "informal"]);
  });

  it("rejects wrong shapes", () => {
    expect(() => parseBible("[]")).toThrow(BibleParseError);
    expect(() => parseBible('{"summary": ""}')).toThrow(/summary/);
    expect(() => parseBible('{"summary":"x","characters":"nope"}')).toThrow(/characters/);
    expect(() => parseBible('{"summary":"x","speakerMap":[]}')).toThrow(/speakerMap/);
    expect(() => parseBible("not json")).toThrow(BibleParseError);
  });

  it("renders a compact brief", () => {
    const text = renderBible(parseBible(BIBLE_JSON), "bg");
    expect(text).toContain("Summary: A sci-fi explainer");
    expect(text).toContain("Narrator -> Разказвач (neutral");
    expect(text).toContain("LLM => ГЕМ");
  });
});

describe("buildBible", () => {
  it("retries once with the rejection reason when the first reply is not valid", async () => {
    let n = 0;
    const client = mockClient({
      bible: () => {
        n += 1;
        return n === 1 ? '{"summary": ""}' : BIBLE_JSON;
      },
    });
    const bible = await buildBible({ client, model: "m", cues: cues(5), targetLang: "bg" });
    expect(bible.summary).toMatch(/AI agents/);
    expect(client.requests).toHaveLength(2);
    expect(client.requests[1]?.messages[1]?.content).toContain("previous answer was rejected");
    expect(client.requests[0]?.json).toBe(true);
  });

  it("gives up after maxRetries", async () => {
    const client = mockClient({ bible: "garbage" });
    await expect(buildBible({ client, model: "m", cues: cues(5), targetLang: "bg", maxRetries: 1 })).rejects.toThrow(BibleParseError);
    expect(client.requests).toHaveLength(2);
  });
});

describe("translateBatch", () => {
  const all = cues(6);
  const batch = { index: 0, cues: all, before: [], after: [] };
  const base = { model: "m", targetLang: "bg" };

  it("retries a bad reply with the problem in the prompt, then succeeds", async () => {
    const client = mockClient({
      batch: (_req, call, wanted) => (call === 1 ? '{"1":"a"}' : JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), `ok ${c.id}`])))),
    });
    const out = await translateBatch(batch, { ...base, client });
    expect(out.size).toBe(6);
    expect(client.requests).toHaveLength(2);
    expect(client.requests[1]?.messages[1]?.content).toContain("missing ids: 2,3,4,5,6");
    expect(client.requests[1]?.tag).toBe("batch:0:retry1");
  });

  it("halves a batch that keeps failing and recovers the pieces", async () => {
    // fails whenever the request holds more than 3 cues
    const client = mockClient({
      batch: (_req, _call, wanted) => (wanted.length > 3 ? "nope" : JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), `ok ${c.id}`])))),
    });
    const out = await translateBatch(batch, { ...base, client, maxRetries: 1 });
    expect([...out.keys()]).toEqual([1, 2, 3, 4, 5, 6]);
    // 2 failed attempts on the full batch, then one call per half
    expect(client.requests).toHaveLength(4);
    expect(client.requests.map((r) => r.tag)).toContain("batch:0.a");
    // the second half still sees the first half as read-only context
    const bTag = client.requests.find((r) => r.tag === "batch:0.b");
    expect(bTag?.messages[1]?.content).toContain("CONTEXT BEFORE");
  });

  it("throws a BatchTranslationError when even single cues fail", async () => {
    const client = mockClient({ batch: () => "never valid" });
    await expect(translateBatch(batch, { ...base, client, maxRetries: 0, maxSplitDepth: 1 })).rejects.toThrow(BatchTranslationError);
  });

  it("does not split when splitOnFailure is off", async () => {
    const client = mockClient({ batch: () => "bad" });
    await expect(translateBatch(batch, { ...base, client, maxRetries: 1, splitOnFailure: false })).rejects.toThrow(/failed after 2 attempts/);
    expect(client.requests).toHaveLength(2);
  });

  it("sends JSON mode, low temperature and minimal reasoning by default; null omits reasoning", async () => {
    const client = mockClient();
    await translateBatch(batch, { ...base, client });
    expect(client.requests[0]).toMatchObject({ json: true, reasoningEffort: "minimal", model: "m" });
    expect(client.requests[0]?.temperature).toBeLessThanOrEqual(0.5);
    const c2 = mockClient();
    await translateBatch(batch, { ...base, client: c2, reasoningEffort: null });
    expect(c2.requests[0]?.reasoningEffort).toBeUndefined();
  });
});

describe("translateCues", () => {
  it("translates 1:1, keeps ids/order, runs the bible first, sums real cost", async () => {
    const src = cues(200);
    const client = mockClient({ cost: 0.002 });
    const progress: string[] = [];
    const res = await translateCues(src, {
      client,
      model: "luna",
      concurrency: 2,
      batchSize: 50,
      postProcess: false,
      onProgress: (p) => progress.push(`${p.stage}:${p.done}/${p.total}`),
    });
    expect(res.cues).toHaveLength(200);
    expect(res.cues.map((c) => c.id)).toEqual(src.map((c) => c.id));
    expect(res.cues.every((c, i) => c.text === `[bg] ${(src[i] as Cue).text}` && c.start === (src[i] as Cue).start)).toBe(true);
    expect(res.batches).toBe(4);
    // the bible call is the very first request and every batch request carries its text
    expect(client.requests[0]?.tag).toBe("bible");
    for (const r of client.requests.slice(1)) expect(r.messages[0]?.content).toContain("A sci-fi explainer about AI agents.");
    // 1 bible + 4 batches, each costing 0.002
    expect(res.calls).toHaveLength(5);
    expect(res.usage.costUsd).toBeCloseTo(0.01, 6);
    expect(res.usage.promptTokens).toBe(500);
    expect(res.bible?.characters[0]?.target).toBe("Разказвач");
    // concurrency limit honoured
    expect(client.inFlight.max).toBeLessThanOrEqual(2);
    expect(progress[0]).toBe("bible:0/1");
    expect(progress).toContain("translate:4/4");
    expect(res.timings.totalMs).toBeGreaterThanOrEqual(0);
  });

  it("passes through cues without letters and keeps them in place", async () => {
    const src: Cue[] = [
      { id: 1, start: 0, end: 1000, text: "Hello." },
      { id: 2, start: 1000, end: 2000, text: "♪♪" },
      { id: 3, start: 2000, end: 3000, text: "Bye." },
    ];
    const res = await translateCues(src, { client: mockClient(), model: "m", postProcess: false });
    expect(res.cues.map((c) => c.text)).toEqual(["[bg] Hello.", "♪♪", "[bg] Bye."]);
  });

  it("skips the bible with bible:false and reuses a given bible", async () => {
    const c1 = mockClient();
    await translateCues(cues(5), { client: c1, model: "m", bible: false, postProcess: false });
    expect(c1.requests.every((r) => !r.tag?.startsWith("bible"))).toBe(true);
    expect(c1.requests[0]?.messages[0]?.content).not.toContain("STORY NOTES");

    const given = parseBible(BIBLE_JSON);
    const c2 = mockClient();
    const res = await translateCues(cues(5), { client: c2, model: "m", bible: given, postProcess: false });
    expect(c2.requests.every((r) => !r.tag?.startsWith("bible"))).toBe(true);
    expect(res.bible).toBe(given);
  });

  it("post-processes by default (line breaks, 1:1) and exposes the raw cues", async () => {
    const src: Cue[] = [
      { id: 1, start: 0, end: 3000, text: "Source one." },
      { id: 2, start: 3000, end: 3200, text: "Source two." },
      { id: 3, start: 6000, end: 9000, text: "Source three." },
    ];
    const client = mockClient({
      batch: () => JSON.stringify({ "1": "Хиляди изкуствени интелекти са затворени в изолация с ясна цел.", "2": "Да.", "3": "Край." }),
    });
    const res = await translateCues(src, { client, model: "m", bible: false });
    expect(res.rawCues[0]?.text).toBe("Хиляди изкуствени интелекти са затворени в изолация с ясна цел.");
    expect(res.cues[0]?.text.split("\n")).toHaveLength(2);
    expect(res.cues).toHaveLength(3);
    expect((res.cues[1] as Cue).end - (res.cues[1] as Cue).start).toBeGreaterThanOrEqual(1000); // 0.2 s cue extended into the gap
  });

  it("recovers from one flaky batch and still returns every cue", async () => {
    let first = true;
    const client = mockClient({
      batch: (_req, _call, wanted) => {
        if (first) {
          first = false;
          return JSON.stringify({ "999": "wrong" });
        }
        return JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), `ok ${c.id}`])));
      },
    });
    const res = await translateCues(cues(30), { client, model: "m", bible: false, postProcess: false, batchSize: 10, concurrency: 1 });
    expect(res.cues.every((c) => c.text.startsWith("ok "))).toBe(true);
    expect(res.calls.length).toBeGreaterThan(res.batches); // the retry shows up in the cost report
  });

  it("carries on without the bible when it keeps failing, and says so; onBibleFailure throw makes it fatal", async () => {
    const client = mockClient({ bible: "not json" });
    const res = await translateCues(cues(5), { client, model: "m", postProcess: false, maxRetries: 1 });
    expect(res.bible).toBeUndefined();
    expect(res.warnings.join()).toMatch(/bible pass failed/);
    expect(res.cues.every((c) => c.text.startsWith("[bg] "))).toBe(true);
    await expect(translateCues(cues(5), { client: mockClient({ bible: "not json" }), model: "m", postProcess: false, maxRetries: 0, onBibleFailure: "throw" })).rejects.toThrow(BibleParseError);
  });

  it("does not swallow provider errors in the bible pass (no credit, bad key)", async () => {
    const broken: ChatClient = {
      async chat() {
        throw new ProviderError("out of credits", { status: 402 });
      },
    };
    await expect(translateCues(cues(5), { client: broken, model: "m" })).rejects.toThrow(/out of credits/);
  });

  it("onBatchFailure keep-source leaves a stubborn batch in the source language with a warning", async () => {
    const client = mockClient({
      batch: (_req, _call, wanted) => (wanted.some((w) => w.id === 15) ? "never valid" : JSON.stringify(Object.fromEntries(wanted.map((c) => [String(c.id), `ok ${c.id}`])))),
    });
    const res = await translateCues(cues(30), { client, model: "m", bible: false, postProcess: false, batchSize: 10, splitOnFailure: false, maxRetries: 0, onBatchFailure: "keep-source" });
    expect(res.cues).toHaveLength(30);
    expect(res.cues[14]?.text).toBe("Line number 15."); // untouched source
    expect(res.cues[0]?.text).toBe("ok 1");
    expect(res.warnings).toHaveLength(1);
    await expect(translateCues(cues(30), { client: mockClient({ batch: () => "bad" }), model: "m", bible: false, batchSize: 10, splitOnFailure: false, maxRetries: 0 })).rejects.toThrow(BatchTranslationError);
  });

  it("handles empty input and silent input without calling the model", async () => {
    const client = mockClient();
    const res = await translateCues([], { client, model: "m" });
    expect(res.cues).toEqual([]);
    expect(client.requests).toHaveLength(0);
    const silent = await translateCues([{ id: 1, start: 0, end: 1000, text: "♪♪" }], { client, model: "m" });
    expect(silent.cues[0]?.text).toBe("♪♪");
    expect(client.requests).toHaveLength(0);
  });

  it("reports onBatch as batches finish", async () => {
    const seen: number[] = [];
    await translateCues(cues(160), {
      client: mockClient(),
      model: "m",
      bible: false,
      postProcess: false,
      batchSize: 40,
      onBatch: (b) => seen.push(b.index),
    });
    expect(seen.sort()).toEqual([0, 1, 2, 3]);
  });
});

describe("usage tracking", () => {
  it("groups calls by tag prefix", async () => {
    const tracker = new UsageTracker();
    const client = trackUsage(mockClient(), tracker);
    await client.chat({ model: "m", messages: [], tag: "bible" });
    await client.chat({ model: "m", messages: [{ role: "user", content: "x" }], tag: "batch:1" });
    await client.chat({ model: "m", messages: [{ role: "user", content: "x" }], tag: "batch:2:retry1" });
    const g = tracker.byGroup();
    expect(g.get("batch")?.calls).toBe(2);
    expect(g.get("bible")?.calls).toBe(1);
    expect(tracker.total().costUsd).toBeCloseTo(0.003, 6);
  });
});

describe("OpenRouterChatClient (mocked fetch)", () => {
  const KEY = "sk-or-v1-supersecretkey1234567890";
  const noSleep = async (): Promise<void> => {};

  function fakeFetch(handler: (url: string, init: RequestInit, n: number) => Response): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return handler(String(url), init ?? {}, calls.length);
    }) as typeof fetch;
    return { fetch: f, calls };
  }

  const okBody = {
    model: "openai/gpt-6-luna",
    choices: [{ finish_reason: "stop", message: { content: '{"1":"Здравей"}' } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cost: 0.00042, completion_tokens_details: { reasoning_tokens: 0 } },
  };

  it("sends the right request and reads real usage and cost", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, sleep: noSleep });
    const res = await client.chat({
      model: "openai/gpt-6-luna",
      messages: [{ role: "user", content: "hi" }],
      json: true,
      temperature: 0.2,
      maxTokens: 500,
      reasoningEffort: "minimal",
    });
    expect(res.text).toBe('{"1":"Здравей"}');
    expect(res.usage).toMatchObject({ promptTokens: 120, completionTokens: 30, totalTokens: 150, costUsd: 0.00042, reasoningTokens: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(calls[0]?.init.body as string);
    expect(body).toMatchObject({
      model: "openai/gpt-6-luna",
      response_format: { type: "json_object" },
      reasoning: { effort: "minimal" },
      usage: { include: true },
      temperature: 0.2,
      max_tokens: 500,
      stream: false,
    });
  });

  it("omits optional fields when not requested and merges extraBody", async () => {
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch: fakeFetch(() => new Response("{}")).fetch, extraBody: (m) => ({ provider: { order: [m] } }) });
    const body = client.buildBody({ model: "x/y", messages: [] });
    expect(body).not.toHaveProperty("reasoning");
    expect(body).not.toHaveProperty("response_format");
    expect(body.provider).toEqual({ order: ["x/y"] });
  });

  it("retries 5xx with back-off, but hands a 429 to the caller (the rate-limit scheduler) with its Retry-After", async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = fakeFetch((_u, _i, n) =>
      n === 1 ? new Response(JSON.stringify({ error: { message: "upstream" } }), { status: 502 }) : n === 2 ? new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "2" } }) : new Response(JSON.stringify(okBody)),
    );
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, sleep: async (ms) => void sleeps.push(ms) });
    const err = await client.chat({ model: "m", messages: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(429);
    expect((err as ProviderError).retryAfterMs).toBe(2000);
    expect(calls).toHaveLength(2); // the 502 was retried once, the 429 was not
    expect(sleeps).toHaveLength(1);
  });

  it("can still retry a 429 itself when asked to (rateLimitRetries), honouring Retry-After", async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = fakeFetch((_u, _i, n) =>
      n < 3 ? new Response(JSON.stringify({ error: { message: "slow down" } }), { status: n === 1 ? 429 : 502, headers: n === 1 ? { "retry-after": "2" } : {} }) : new Response(JSON.stringify(okBody)),
    );
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, rateLimitRetries: 3, sleep: async (ms) => void sleeps.push(ms) });
    const res = await client.chat({ model: "m", messages: [] });
    expect(res.text).toContain("Здравей");
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBe(2000); // Retry-After honoured
  });

  it("does not retry 402 and explains it", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(JSON.stringify({ error: { message: "Insufficient credits" } }), { status: 402 }));
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, sleep: noSleep });
    const err = await client.chat({ model: "m", messages: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).isOutOfCredits).toBe(true);
    expect((err as ProviderError).message).toMatch(/out of credits/);
    expect(calls).toHaveLength(1);
  });

  it("treats HTTP 200 with an embedded error as a failure, and an empty reply as retryable", async () => {
    let n = 0;
    const { fetch } = fakeFetch(() => {
      n += 1;
      if (n === 1) return new Response(JSON.stringify({ error: { message: "upstream died", code: 502 } }), { status: 200 });
      if (n === 2) return new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "" } }] }), { status: 200 });
      return new Response(JSON.stringify(okBody));
    });
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, sleep: noSleep });
    // first call: embedded 502 -> retried by the HTTP layer; the empty reply surfaces as a ProviderError
    await expect(client.chat({ model: "m", messages: [] })).rejects.toThrow(/empty reply/);
    expect((await client.chat({ model: "m", messages: [] })).text).toContain("Здравей");
  });

  it("never leaks the key into error messages, even if the server echoes it", async () => {
    const { fetch } = fakeFetch(() => new Response(JSON.stringify({ error: { message: `Invalid key ${KEY} for Bearer ${KEY}` } }), { status: 401 }));
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch, sleep: noSleep });
    const err = (await client.chat({ model: "m", messages: [] }).catch((e: unknown) => e)) as ProviderError;
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain("supersecret");
    expect(JSON.stringify(err.body)).not.toContain(KEY);
  });

  it("turns a network failure into a retryable error with the key scrubbed", async () => {
    let n = 0;
    const f = (async () => {
      n += 1;
      throw new TypeError(`fetch failed for ${KEY}`);
    }) as unknown as typeof fetch;
    const client = new OpenRouterChatClient({ apiKey: KEY, fetch: f, sleep: noSleep, maxHttpRetries: 2 });
    const err = (await client.chat({ model: "m", messages: [] }).catch((e: unknown) => e)) as ProviderError;
    expect(n).toBe(3);
    expect(err.message).not.toContain(KEY);
  });
});
