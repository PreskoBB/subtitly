import { describe, expect, it } from "vitest";
import {
  buildBatchMessages,
  buildBibleMessages,
  buildReviewMessages,
  buildSystemPrompt,
  normalizeTiming,
  parseReviewReply,
  reasoningAllowance,
  renderBible,
  reviewBatch,
  stripSpeakerLabels,
  translateCues as translateCuesFor,
} from "../src/index.js";
import type { Bible, ChatClient, ChatRequest, ChatResponse, Cue, Usage } from "../src/index.js";

/** These tests translate into Bulgarian: the library itself has no default target language. */
const translateCues = (cues: Parameters<typeof translateCuesFor>[0], o: Omit<Parameters<typeof translateCuesFor>[1], "targetLang"> & { targetLang?: string }) => translateCuesFor(cues, { targetLang: "bg", ...o });

const mk = (id: number, text: string, start = id * 2000, end = id * 2000 + 1500): Cue => ({ id, start, end, text });
const texts = (cues: readonly Cue[]): string[] => cues.map((c) => c.text);
const usage = (cost = 0.001): Usage => ({ promptTokens: 100, completionTokens: 50, totalTokens: 150, costUsd: cost });

describe("stripSpeakerLabels", () => {
  it("removes an honorific label and turns two labelled speakers (two lines) into dash lines", () => {
    const { cues, changed } = stripSpeakerLabels([mk(1, "Mr. Pink: Hey, Nice Guy, we got a cop.\nMr. White: Where the fuck is Joe?")]);
    expect(cues[0]?.text).toBe("- Hey, Nice Guy, we got a cop.\n- Where the fuck is Joe?");
    expect(changed).toBe(1);
  });

  it("splits two labelled speakers that sit on one line", () => {
    const { cues } = stripSpeakerLabels([mk(1, "Mr. Pink: Hey, Nice Guy, we got a cop. Mr. White: Where the fuck is Joe?")]);
    expect(cues[0]?.text).toBe("- Hey, Nice Guy, we got a cop.\n- Where the fuck is Joe?");
  });

  it("removes a single label without adding a dash, in capitals or with an honorific", () => {
    const { cues } = stripSpeakerLabels([mk(1, "MR. PINK: Hey, Nice Guy."), mk(2, "NARRATOR: It was late."), mk(3, "Dr. Emma Stone: Sit down.")]);
    expect(texts(cues)).toEqual(["Hey, Nice Guy.", "It was late.", "Sit down."]);
  });

  it("keeps a continuation line inside the same turn", () => {
    const { cues } = stripSpeakerLabels([mk(1, "Mr. Pink: Hey, Nice Guy,\nwe got a cop.")]);
    expect(cues[0]?.text).toBe("Hey, Nice Guy,\nwe got a cop.");
  });

  it("keeps existing dash dialogue and strips the labels inside it", () => {
    const { cues } = stripSpeakerLabels([mk(1, "- PINK: Where is he?\n- WHITE: Gone.")]);
    expect(cues[0]?.text).toBe("- Where is he?\n- Gone.");
  });

  it("accepts a Title Case name only when it is used as a label at least twice in the file", () => {
    const once = stripSpeakerLabels([mk(1, "Joe: Hello there."), mk(2, "Nobody answers.")]);
    expect(texts(once.cues)).toEqual(["Joe: Hello there.", "Nobody answers."]);
    const twice = stripSpeakerLabels([mk(1, "Joe: Hello there."), mk(2, "Anna: Hi."), mk(3, "Joe: Sit.")]);
    expect(texts(twice.cues)).toEqual(["Hello there.", "Anna: Hi.", "Sit."]);
  });

  it("has no false positives on notes, warnings, times, urls and ordinary sentences", () => {
    const input = [
      "Note: bring water.",
      "Warning: wet floor",
      "WARNING: WET FLOOR",
      "Meet me at 10:30",
      "It starts at 10:30: be there.",
      "See http://example.com/page",
      "Listen: it is over.",
      "Hello, Mr. White: nice to see you.",
      "Remember: Remember: remember.",
      "The ratio is 3:2 today",
      "mr. pink: lower case is not a label",
    ];
    const { cues, changed } = stripSpeakerLabels(input.map((t, i) => mk(i + 1, t)));
    expect(texts(cues)).toEqual(input);
    expect(changed).toBe(0);
  });

  it("keeps ids, order, timing and count, does not mutate the input, and keeps a cue that is only a label", () => {
    const input = [mk(1, "MR. PINK:"), mk(2, "MR. PINK: Go."), mk(3, "No label")];
    const copy = JSON.parse(JSON.stringify(input)) as Cue[];
    const { cues } = stripSpeakerLabels(input);
    expect(input).toEqual(copy);
    expect(cues.map((c) => [c.id, c.start, c.end])).toEqual(input.map((c) => [c.id, c.start, c.end]));
    expect(texts(cues)).toEqual(["MR. PINK:", "Go.", "No label"]);
  });
});

describe("prompt version 2", () => {
  it("leaves version 1 untouched (default = 1) and adds the nine rules in version 2", () => {
    const v1 = buildSystemPrompt({ targetLang: "bg", sourceLang: "en" });
    expect(buildSystemPrompt({ targetLang: "bg", sourceLang: "en", promptVersion: 1 })).toBe(v1);
    expect(v1).toContain("7. Answer with ONE JSON object only");
    expect(v1).not.toContain("break a leg");
    const v2 = buildSystemPrompt({ targetLang: "bg", sourceLang: "en", promptVersion: 2 });
    expect(v2).toContain("16. Answer with ONE JSON object only");
    for (const needle of ["break a leg", "братле", "Spanish usted and French vous", "scramble the translated word", "racehorses", "MR. PINK:", "Never transliterate an English slur", "До, Ре, Ми, Фа, Сол, Ла, Си", "Cyrillic only", "„…“"]) {
      expect(v2).toContain(needle);
    }
  });

  it("uses generic wording, with no Bulgarian, for other target languages", () => {
    const v2 = buildSystemPrompt({ targetLang: "fr", sourceLang: "en", promptVersion: 2 });
    expect(v2).toContain("French");
    expect(/[Ѐ-ӿ]/.test(v2)).toBe(false);
    expect(v2).not.toContain("Cyrillic");
  });

  it("puts the formal-address pairs under an explicit heading in the story notes and sharpens the bible brief", () => {
    const bible: Bible = {
      summary: "A boss and an assistant.",
      characters: [],
      speakerMap: {},
      relationships: [{ from: "Andy", to: "Miranda", address: "formal", note: "assistant to boss" }],
      glossary: [],
    };
    expect(renderBible(bible, "bg")).toContain("How people address each other:");
    const v2 = renderBible(bible, "bg", { promptVersion: 2 });
    expect(v2).toContain("ти / Вие");
    expect(v2).toContain("Andy -> Miranda: formal (Вие)");
    const brief = (n: 1 | 2): string => buildBibleMessages({ transcript: "x", targetLang: "bg", promptVersion: n })[0]?.content ?? "";
    expect(brief(1)).not.toContain("direction by direction");
    expect(brief(2)).toContain("direction by direction");
    expect(brief(2)).toContain("racehorses");
  });

  it("passes the version to the batch messages", () => {
    const batch = { cues: [mk(1, "Hello.")], before: [], after: [] };
    expect(buildBatchMessages(batch, { targetLang: "bg", promptVersion: 2 })[0]?.content).toContain("break a leg");
    expect(buildBatchMessages(batch, { targetLang: "bg" })[0]?.content).not.toContain("break a leg");
  });
});

describe("prompt version 3", () => {
  const FORBIDDEN = ["shoe program", "Pink", "White", "racehorse", "Nitwit", "nitwit", "witnit", "break a leg", "governor", "Manila", "Fawlty", "Royale", "solfege", "solfège", "До, Ре", "King Kong", "Joe"];

  it("carries none of the examples taken from the round-1 test clips (system prompt, bible brief, review prompt)", () => {
    const bible: Bible = { summary: "x", characters: [], speakerMap: {}, relationships: [], glossary: [] };
    const texts = [
      buildSystemPrompt({ targetLang: "bg", sourceLang: "en", promptVersion: 3 }),
      buildSystemPrompt({ targetLang: "fr", sourceLang: "es", promptVersion: 3 }),
      buildBibleMessages({ transcript: "x", targetLang: "bg", promptVersion: 3 })[0]?.content ?? "",
      buildReviewMessages({ cues: [mk(1, "Hi.")], before: [], after: [] }, new Map([[1, "Здравей."]]), { targetLang: "bg", bible, promptVersion: 3 })[0]?.content ?? "",
    ];
    for (const t of texts) for (const f of FORBIDDEN) expect(t, f).not.toContain(f);
  });

  it("states the swear-strength rule and keeps the general address rule; version 2 is unchanged", () => {
    const v3 = buildSystemPrompt({ targetLang: "bg", sourceLang: "en", promptVersion: 3 });
    expect(v3).toContain("match the strength of every swear");
    expect(v3).toContain("never soften it to a mild one like \"по дяволите\"");
    expect(v3).toContain("\"baby\", \"honey\", \"man\", \"dude\", \"pal\"");
    expect(v3).toContain("16. Answer with ONE JSON object only");
    const v2 = buildSystemPrompt({ targetLang: "bg", sourceLang: "en", promptVersion: 2 });
    expect(v2).toContain("16. Answer with ONE JSON object only");
    expect(v2).toContain("shoe program");
  });

  it("uses generic wording, with no Bulgarian, for other target languages", () => {
    const v3 = buildSystemPrompt({ targetLang: "de", sourceLang: "en", promptVersion: 3 });
    expect(/[Ѐ-ӿ]/.test(v3)).toBe(false);
    expect(v3).toContain("German");
  });

  it("gives the bible the version-2 brief without the animal example", () => {
    const brief = (n: 1 | 2 | 3): string => buildBibleMessages({ transcript: "x", targetLang: "bg", promptVersion: n })[0]?.content ?? "";
    expect(brief(2)).toContain("racehorses");
    expect(brief(3)).not.toContain("racehorses");
    expect(brief(3)).toContain("direction by direction");
  });
});

describe("review pass", () => {
  const batch = { index: 0, cues: [mk(1, "Break a leg."), mk(2, "Thanks.")], before: [], after: [] };
  const drafts = new Map([[1, "Счупи си крак."], [2, "Благодаря."]]);

  it("parses only the changed ids, drops no-op fixes and rejects unknown ids or blanks", () => {
    expect(parseReviewReply("{}", batch.cues, drafts).size).toBe(0);
    expect([...parseReviewReply('{"1":"Успех!"}', batch.cues, drafts)]).toEqual([[1, "Успех!"]]);
    expect(parseReviewReply('{"2":"Благодаря."}', batch.cues, drafts).size).toBe(0);
    expect([...parseReviewReply('{"changes":{"1":"Успех!"}}', batch.cues, drafts)]).toEqual([[1, "Успех!"]]);
    expect(() => parseReviewReply('{"9":"x"}', batch.cues, drafts)).toThrow(/unexpected id 9/);
    expect(() => parseReviewReply('{"1":""}', batch.cues, drafts)).toThrow(/non-empty/);
    expect(() => parseReviewReply("not json", batch.cues, drafts)).toThrow();
  });

  it("shows the reviewer source and draft side by side with the story notes", () => {
    const bible: Bible = { summary: "A play.", characters: [], speakerMap: {}, relationships: [], glossary: [{ source: "Nitwit", target: "Глупчо" }] };
    const msgs = buildReviewMessages(batch, drafts, { targetLang: "bg", bible, promptVersion: 2 });
    expect(msgs[0]?.content).toContain("ONLY the cue ids you changed");
    expect(msgs[0]?.content).toContain("Nitwit => Глупчо");
    expect(msgs[0]?.content).toContain("House rules");
    expect(msgs[1]?.content).toContain('{"id":1,"src":"Break a leg.","draft":"Счупи си крак."}');
  });

  function client(script: (req: ChatRequest) => string): ChatClient & { requests: ChatRequest[] } {
    const requests: ChatRequest[] = [];
    return {
      requests,
      async chat(req: ChatRequest): Promise<ChatResponse> {
        requests.push(req);
        return { text: script(req), usage: usage(req.tag?.startsWith("review") ? 0.0005 : 0.001), model: req.model };
      },
    };
  }

  it("retries once on an unusable reply and then throws", async () => {
    const c = client(() => "I think it is fine");
    await expect(reviewBatch(batch, drafts, { client: c, model: "m", targetLang: "bg" })).rejects.toThrow(/not valid JSON/);
    expect(c.requests.map((r) => r.tag)).toEqual(["review:0", "review:0:retry1"]);
  });

  it("translateCues merges the fixes, records them, and costs the review separately", async () => {
    const c = client((req) => {
      if (req.tag === "bible") return JSON.stringify({ summary: "x", characters: [], speakerMap: {}, relationships: [], glossary: [] });
      if (req.tag?.startsWith("review")) return JSON.stringify({ 1: "Успех!" });
      return JSON.stringify({ 1: "Счупи си крак.", 2: "Благодаря." });
    });
    const batches: string[][] = [];
    const res = await translateCues([mk(1, "Break a leg."), mk(2, "Thanks.")], {
      client: c,
      model: "m",
      reviewModel: "reviewer",
      review: true,
      promptVersion: 2,
      postProcess: false,
      onBatch: (b) => batches.push(b.cues.map((x) => x.text)),
    });
    expect(res.cues.map((x) => x.text)).toEqual(["Успех!", "Благодаря."]);
    expect(batches).toEqual([["Успех!", "Благодаря."]]);
    expect(res.review).toEqual({ model: "reviewer", changed: [{ id: 1, before: "Счупи си крак.", after: "Успех!" }] });
    const reviewCalls = res.calls.filter((x) => x.tag.startsWith("review"));
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0]?.usage.costUsd).toBe(0.0005);
    expect(c.requests.find((r) => r.tag === "review:0")?.model).toBe("reviewer");
  });

  it("keeps the draft and warns when the review is unusable; makes no review call when off", async () => {
    const script = (req: ChatRequest): string =>
      req.tag === "bible" ? JSON.stringify({ summary: "x", characters: [], speakerMap: {}, relationships: [], glossary: [] }) : req.tag?.startsWith("review") ? "nonsense" : JSON.stringify({ 1: "Счупи си крак.", 2: "Благодаря." });
    const bad = client(script);
    const res = await translateCues([mk(1, "Break a leg."), mk(2, "Thanks.")], { client: bad, model: "m", review: true, postProcess: false });
    expect(res.cues.map((x) => x.text)).toEqual(["Счупи си крак.", "Благодаря."]);
    expect(res.warnings.some((w) => w.includes("review of batch 0 failed"))).toBe(true);
    const off = client(script);
    const res2 = await translateCues([mk(1, "Break a leg."), mk(2, "Thanks.")], { client: off, model: "m", postProcess: false });
    expect(off.requests.some((r) => r.tag?.startsWith("review"))).toBe(false);
    expect(res2.review).toBeUndefined();
  });
});

describe("effort and source clean-up in the pipeline", () => {
  it("leaves room for reasoning tokens above minimal and records nothing extra at minimal", async () => {
    expect(reasoningAllowance(undefined)).toBe(0);
    expect(reasoningAllowance("minimal")).toBe(0);
    expect(reasoningAllowance("medium")).toBeGreaterThan(reasoningAllowance("low"));
    const seen: Record<string, number> = {};
    for (const effort of ["minimal", "medium"] as const) {
      const c: ChatClient = {
        async chat(req) {
          if (req.tag?.startsWith("batch")) seen[effort] = req.maxTokens ?? 0;
          const text = req.tag === "bible" ? JSON.stringify({ summary: "x" }) : JSON.stringify({ 1: "Здравей." });
          return { text, usage: usage(), model: req.model };
        },
      };
      await translateCues([mk(1, "Hello.")], { client: c, model: "m", reasoningEffort: effort, postProcess: false });
    }
    expect(seen.minimal).toBe(4096);
    expect(seen.medium).toBe(4096 + reasoningAllowance("medium"));
  });

  it("removes speaker labels before the model sees them, unless cleanSource is off", async () => {
    const prompts: string[] = [];
    const c: ChatClient = {
      async chat(req) {
        prompts.push(req.messages.map((m) => m.content).join("\n"));
        const text = req.tag === "bible" ? JSON.stringify({ summary: "x" }) : JSON.stringify({ 1: "- Хей.\n- Къде е Джо?" });
        return { text, usage: usage(), model: req.model };
      },
    };
    const src = [mk(1, "Mr. Pink: Hey.\nMr. White: Where is Joe?")];
    const res = await translateCues(src, { client: c, model: "m", postProcess: false });
    expect(res.sourceCleaned).toBe(1);
    expect(prompts.join("\n")).not.toContain("Mr. Pink");
    expect(prompts.join("\n")).toContain("- Hey.\\n- Where is Joe?");
    prompts.length = 0;
    const raw = await translateCues(src, { client: c, model: "m", postProcess: false, cleanSource: false });
    expect(raw.sourceCleaned).toBe(0);
    expect(prompts.join("\n")).toContain("Mr. Pink");
  });
});

describe("normalizeTiming: borrowing for short back-to-back cues", () => {
  const cue = (id: number, start: number, end: number, text = "Hi there"): Cue => ({ id, start, end, text });

  it("borrows from a next cue with spare time, by at most 500 ms, without overlapping", () => {
    const out = normalizeTiming([cue(1, 0, 300), cue(2, 300, 4000)]);
    expect(out[1]?.start).toBe(800); // moved by the 500 ms cap
    expect(out[0]?.end).toBe(720); // 800 - 80 ms gap
    expect(out[0]?.end).toBeLessThan(out[1]?.start ?? 0);
  });

  it("borrows only what is needed", () => {
    const out = normalizeTiming([cue(1, 0, 700), cue(2, 700, 4000)]);
    // wants 1000 ms, limit was 620: needs 380 ms
    expect(out[1]?.start).toBe(1080);
    expect(out[0]?.end).toBe(1000);
  });

  it("does not borrow when the next cue has no spare time above its own minimum", () => {
    const out = normalizeTiming([cue(1, 0, 300), cue(2, 300, 1200)]);
    expect(out[1]?.start).toBe(300);
    expect(out[0]?.end).toBe(220);
  });

  it("borrows only the spare time the next cue has", () => {
    const out = normalizeTiming([cue(1, 0, 300), cue(2, 300, 1300)]); // next lasts 1000 ms = exactly its minimum
    expect(out[1]?.start).toBe(300);
    const out2 = normalizeTiming([cue(1, 0, 300), cue(2, 300, 1400)]); // 100 ms spare
    expect(out2[1]?.start).toBe(400);
  });

  it("can be turned off, and a cue that is long enough never borrows", () => {
    expect(normalizeTiming([cue(1, 0, 300), cue(2, 300, 4000)], { borrowMaxMs: 0 })[1]?.start).toBe(300);
    const out = normalizeTiming([cue(1, 0, 3000), cue(2, 3000, 5000)]);
    expect(out[1]?.start).toBe(3000);
    expect(out[0]?.end).toBe(2920);
  });

  it("chains through a run of short cues, keeps ids and order, and never overlaps", () => {
    const input = [cue(1, 0, 300), cue(2, 300, 700), cue(3, 700, 5000)];
    const out = normalizeTiming(input);
    expect(out.map((c) => c.id)).toEqual([1, 2, 3]);
    for (let i = 0; i < out.length - 1; i++) expect((out[i] as Cue).end).toBeLessThanOrEqual((out[i + 1] as Cue).start - 80 + 1);
    for (let i = 0; i < out.length; i++) expect(Math.abs((out[i] as Cue).start - (input[i] as Cue).start)).toBeLessThanOrEqual(1000);
  });
});
