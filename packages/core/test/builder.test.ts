import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildCues, cps, danglingWeight, joinWords, lintCues, prepareWords, smoothSpeakers } from "../src/index.js";
import type { Cue, Word } from "../src/index.js";

interface Say {
  text: string;
  /** ms when the first word starts */
  at: number;
  /** ms per word (default 320) */
  per?: number;
  speaker?: string;
}

/** Synthetic ASR output: one word every `per` ms, no gaps inside the utterance. */
function words(...parts: Say[]): Word[] {
  const out: Word[] = [];
  for (const p of parts) {
    const per = p.per ?? 320;
    let t = p.at;
    for (const tok of p.text.split(" ")) {
      out.push({ text: tok, start: t, end: t + per - 20, ...(p.speaker ? { speaker: p.speaker } : {}) });
      t += per;
    }
  }
  return out;
}

const end = (s: Say): number => s.at + s.text.split(" ").length * (s.per ?? 320);

const lines = (c: Cue): string[] => c.text.split("\n");

describe("buildCues", () => {
  it("makes one cue per short sentence, timed from the words", () => {
    const cues = buildCues(
      words({ text: "Thousands of AIs are placed in solitary confinement.", at: 1000 }, { text: "They poke the walls and find each other.", at: 8000 }),
    );
    expect(cues).toHaveLength(2);
    expect(cues[0]?.start).toBe(1000);
    expect(cues[0]?.text.replace(/\n/g, " ")).toBe("Thousands of AIs are placed in solitary confinement.");
    expect(cues[1]?.start).toBe(8000);
    expect(cues.map((c) => c.id)).toEqual([1, 2]);
  });

  it("never exceeds 2 lines x 42 chars, 7 s, and keeps a minimum gap", () => {
    const text =
      "So large language models are massive neural networks trained on most human writing, millions of books and, ugh, reddit, and we experience them as very smart chat bots you can talk to for fun, brainstorming or cringe.";
    const cues = buildCues(words({ text, at: 0 }), { lang: "en" });
    expect(cues.length).toBeGreaterThan(2);
    for (const c of cues) {
      expect(lines(c).length).toBeLessThanOrEqual(2);
      for (const l of lines(c)) expect(l.length).toBeLessThanOrEqual(42);
      expect(c.end - c.start).toBeLessThanOrEqual(7000);
    }
    for (let i = 0; i < cues.length - 1; i++) expect((cues[i + 1] as Cue).start - (cues[i] as Cue).end).toBeGreaterThanOrEqual(79);
    // nothing lost
    expect(cues.map((c) => c.text.replace(/\n/g, " ")).join(" ")).toBe(text);
  });

  it("splits at clause punctuation and never ends a cue on an article, preposition or conjunction", () => {
    const text =
      "When the researchers finally looked at the logs of the experiment, they found that the agents had quietly started to build a shared channel and to talk about the people who ran the test.";
    const cues = buildCues(words({ text, at: 0 }), { lang: "en" });
    expect(cues.length).toBeGreaterThanOrEqual(2);
    for (const c of cues.slice(0, -1)) {
      const last = c.text.split(/\s+/).pop() as string;
      expect(danglingWeight(last, "en"), c.text).toBe(0);
    }
    // the comma is a natural break
    expect(cues[0]?.text.replace(/\n/g, " ").endsWith(",")).toBe(true);
  });

  it("starts a new cue when the speaker changes and keeps the speaker", () => {
    const a = { text: "I have been thinking about this for a long time and I do not believe it is a good idea at all.", at: 0, speaker: "c0:speaker_0" };
    const b = { text: "You always say that but you never explain why you think so in the first place.", at: end(a) + 400, speaker: "c0:speaker_1" };
    const cues = buildCues(words(a, b));
    const speakers = cues.map((c) => c.speaker);
    expect(new Set(speakers)).toEqual(new Set(["c0:speaker_0", "c0:speaker_1"]));
    // no cue mixes the two speakers' words
    for (const c of cues) {
      const t = c.text.replace(/\n/g, " ");
      expect(t.includes("thinking") && t.includes("explain")).toBe(false);
    }
  });

  it("joins two short turns into a dash cue", () => {
    const a = { text: "Where were you last night?", at: 0, speaker: "A" };
    const b = { text: "At my mother's place.", at: end(a) + 150, speaker: "B" };
    const cues = buildCues(words(a, b));
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text).toBe("- Where were you last night?\n- At my mother's place.");
    expect(cues[0]?.speakers).toEqual(["A", "B"]);
  });

  it("does not make a dash cue when a turn is long, the gap is large, or the speaker is unknown", () => {
    const long = { text: "Where were you last night when everybody was looking for you everywhere?", at: 0, speaker: "A" };
    expect(buildCues(words(long, { text: "Home.", at: end(long) + 100, speaker: "B" })).every((c) => !c.text.startsWith("- "))).toBe(true);

    const a = { text: "Where were you?", at: 0, speaker: "A" };
    expect(buildCues(words(a, { text: "At home.", at: end(a) + 3000, speaker: "B" }))).toHaveLength(2);

    const n1 = { text: "Where were you?", at: 0 };
    expect(buildCues(words(n1, { text: "At home.", at: end(n1) + 100 })).every((c) => !c.text.startsWith("- "))).toBe(true);

    const off = buildCues(words(a, { text: "At home.", at: end(a) + 100, speaker: "B" }), { dashDialogue: false });
    expect(off).toHaveLength(2);
  });

  it("starts a new cue after a long pause even without punctuation", () => {
    const a = { text: "and then we went to the old harbour", at: 0 };
    const b = { text: "where the boats were waiting", at: end(a) + 1800 };
    const cues = buildCues(words(a, b), { minDurationMs: 500 });
    expect(cues).toHaveLength(2);
    expect(cues[1]?.start).toBe(b.at);
  });

  it("merges tiny one-word sentences into a neighbour instead of flashing them", () => {
    const cues = buildCues(words({ text: "Yes.", at: 0, per: 250 }, { text: "I think so.", at: 500, per: 300 }));
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text).toBe("Yes. I think so.");
  });

  it("extends fast cues for reading speed when there is room, and respects the next cue", () => {
    const fast = { text: "This is a rather long sentence spoken extremely quickly by someone in a hurry.", at: 0, per: 110 };
    const next = { text: "Then silence.", at: 12_000 };
    const cues = buildCues(words(fast, next), { lang: "en" });
    const first = cues[0] as Cue;
    expect(cps(first)).toBeLessThanOrEqual(17.5);
    expect(first.end).toBeLessThan(12_000 - 79);
    expect(first.end).toBeGreaterThan(fast.at + 9 * 110); // longer than the speech itself

    const squeezed = buildCues(words(fast, { text: "Then silence.", at: end(fast) + 100 }), { lang: "en" });
    expect((squeezed[1] as Cue).start - (squeezed[0] as Cue).end).toBeGreaterThanOrEqual(79);
  });

  it("drops audio events, clamps stretched words and joins punctuation tokens", () => {
    const w: Word[] = [
      { text: "Hello", start: 0, end: 30_000 }, // ASR stretched the word over a long silence
      { text: "(laughs)", start: 500, end: 900, type: "audio_event" },
      { text: ",", start: 900, end: 900 },
      { text: "world", start: 1000, end: 1400 },
      { text: ".", start: 1400, end: 1400 },
    ];
    const prepared = prepareWords(w);
    expect(prepared.find((x) => x.text === "Hello")?.end).toBeLessThan(3000);
    expect(prepared.some((x) => x.type === "audio_event")).toBe(false);
    expect(prepared.map((x) => x.text)).toEqual(["Hello", ",", "world", "."]);
    expect(joinWords(["Hello", ",", "world", ".", "It", "'s", "fine"])).toBe("Hello, world. It's fine");
    expect(buildCues(w)[0]?.text).toBe("Hello, world.");
  });

  it("caps cue duration for long unpunctuated speech", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const cues = buildCues(words({ text, at: 0, per: 400 }), { lang: "en" });
    expect(cues.length).toBeGreaterThanOrEqual(4);
    for (const c of cues) expect(c.end - c.start).toBeLessThanOrEqual(7000);
  });

  it("handles empty input and unsorted words", () => {
    expect(buildCues([])).toEqual([]);
    const shuffled = words({ text: "One two three four.", at: 0 }).reverse();
    expect(buildCues(shuffled)[0]?.text).toBe("One two three four.");
  });

  it("produces output the linter accepts on a long synthetic transcript, quickly", () => {
    const sentence = "The quick brown fox jumps over the lazy dog while the others watch quietly from a distance.";
    const parts: Say[] = [];
    let t = 0;
    for (let i = 0; i < 700; i++) {
      const s = { text: sentence, at: t, speaker: i % 3 === 0 ? "c0:speaker_1" : "c0:speaker_0" };
      parts.push(s);
      t = end(s) + 600;
    }
    const t0 = Date.now();
    const cues = buildCues(words(...parts), { lang: "en" });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(cues.length).toBeGreaterThanOrEqual(700);
    const issues = lintCues(cues).filter((i) => i.kind === "lines" || i.kind === "line-length" || i.kind === "overlap" || i.kind === "long");
    expect(issues).toEqual([]);
  });
});


// ---------------------------------------------------------------------------
// fast speech: the first full-length film test (His Girl Friday) gave 3,550 cues for 92 minutes, a median of
// 1.06 s, 1,420 under 1 s and 51 of zero length. These are the rules that fix it.

/** Words of one utterance with explicit timing: `per` ms for each word, speaker label optional. */
function say(text: string, at: number, per: number, speaker?: string): Word[] {
  return text.split(" ").map((tok, i) => ({ text: tok, start: at + i * per, end: at + (i + 1) * per - 10, ...(speaker ? { speaker } : {}) }));
}

const HARD_ISSUES = ["lines", "line-length", "overlap", "long", "empty"];

describe("buildCues: fast dialogue", () => {
  it("makes two-speaker dash cues out of quick replies instead of flashing sub-second cues", () => {
    const w = [...say("Where were you?", 0, 250, "A"), ...say("Home.", 900, 300, "B"), ...say("Liar.", 1300, 300, "A"), ...say("Prove it.", 1700, 300, "B")];
    const cues = buildCues(w, { lang: "en" });
    expect(cues.length).toBeLessThanOrEqual(2);
    for (const c of cues) expect(c.end - c.start).toBeGreaterThanOrEqual(1000);
    expect(cues[0]?.text).toBe("- Where were you?\n- Home.");
    expect(cues[0]?.speakers).toEqual(["A", "B"]);
  });

  it("does not split on a speaker change when either side is under a second", () => {
    // A's sentence is 1.8 s; B's reply is 0.3 s: B's reply must not become its own flash
    const w = [...say("I will meet you at noon.", 0, 300, "A"), ...say("Yes.", 1900, 250, "B")];
    const cues = buildCues(w);
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text).toBe("- I will meet you at noon.\n- Yes.");
    expect(cues[0]?.end).toBeGreaterThanOrEqual(2150);
  });

  it("ignores a speaker label that flips for a word or two (diarization noise)", () => {
    const w = [...say("I told you the money", 0, 250, "A"), ...say("is", 1250, 250, "B"), ...say("gone and that is the end of it.", 1500, 250, "A")];
    const cues = buildCues(w);
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text.replace(/\n/g, " ")).toBe("I told you the money is gone and that is the end of it.");
    expect(cues[0]?.speakers).toBeUndefined();
    // the smoothing itself
    const smoothed = smoothSpeakers(w);
    expect(new Set(smoothed.map((x) => x.speaker))).toEqual(new Set(["A"]));
    // a real reply between two different speakers is kept
    const real = [...say("Hello there.", 0, 250, "A"), ...say("Hi.", 800, 250, "B"), ...say("Good evening.", 1200, 250, "C")];
    expect(smoothSpeakers(real).map((x) => x.speaker)).toEqual(real.map((x) => x.speaker));
  });

  it("joins neighbours that are over the reading speed when the joined text fits two lines and 7 s", () => {
    // 15 characters in 0.5 s (30 cps) next to a sentence with plenty of time
    const w = [...say("Come on, quick!", 0, 170, "A"), ...say("We have to leave now before they find us.", 700, 300, "A")];
    const cues = buildCues(w, { lang: "en" });
    expect(cues).toHaveLength(1);
    expect(cues[0]?.text.replace(/\n/g, " ")).toBe("Come on, quick! We have to leave now before they find us.");
    expect((cues[0]?.end ?? 0) - (cues[0]?.start ?? 0)).toBeLessThanOrEqual(7000);
  });

  it("does not glue comfortable sentences together", () => {
    const w = [...say("I thought you had gone home already.", 0, 300, "A"), ...say("No, I stayed to finish the report.", 3200, 300, "A")];
    expect(buildCues(w)).toHaveLength(2);
  });

  it("never makes a zero-length cue: stray punctuation and words with no duration are absorbed or kept visible", () => {
    const w: Word[] = [
      { text: "All", start: 0, end: 200, speaker: "A" },
      { text: "right,", start: 220, end: 520, speaker: "A" },
      { text: ".", start: 560, end: 560, speaker: "A" },
      { text: "Uh-uh", start: 600, end: 600, speaker: "B" },
      { text: "...", start: 600, end: 600, speaker: "B" },
      { text: "What", start: 610, end: 610, speaker: "A" },
      { text: "now?", start: 640, end: 900, speaker: "A" },
    ];
    const cues = buildCues(w);
    expect(cues.length).toBeGreaterThan(0);
    for (const c of cues) {
      expect(c.end - c.start, c.text).toBeGreaterThanOrEqual(200);
      expect(c.text.trim()).not.toBe(".");
      expect(c.text.trim()).not.toBe("...");
    }
    for (let i = 0; i < cues.length - 1; i++) expect((cues[i + 1] as Cue).start).toBeGreaterThanOrEqual((cues[i] as Cue).end);
  });

  it("handles 400 quick two-speaker replies: ordered, no overlap, almost nothing under a second, nothing at zero", () => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const w: Word[] = [];
    const pool = ["Yes, sir.", "No way.", "What did you say?", "Who told you that?", "Sit down.", "Get out of here.", "I don't know.", "Is that so?", "Come on, Hildy.", "Hello, Walter?", "All right."];
    let t = 0;
    for (let i = 0; i < 400; i++) {
      const text = pool[Math.floor(rnd() * pool.length)] as string;
      const per = 250 + Math.floor(rnd() * 120);
      w.push(...say(text, t, per, i % 2 ? "A" : "B"));
      t += text.split(" ").length * per + 30 + Math.floor(rnd() * 80);
    }
    const cues = buildCues(w, { lang: "en" });
    const dur = cues.map((c) => c.end - c.start);
    expect(dur.filter((d) => d <= 0)).toHaveLength(0);
    expect(dur.filter((d) => d < 700).length / cues.length).toBeLessThan(0.03);
    expect(dur.filter((d) => d < 1000).length / cues.length).toBeLessThan(0.1);
    for (let i = 0; i < cues.length - 1; i++) expect((cues[i + 1] as Cue).start - (cues[i] as Cue).end, `cue ${i + 1}`).toBeGreaterThanOrEqual(0);
    expect(cues.length).toBeLessThan(260); // 400 replies became fewer, readable cues
    expect(lintCues(cues, { lang: "en" }).filter((x) => HARD_ISSUES.includes(x.kind))).toEqual([]);
  });

  it("on three real fast stretches of His Girl Friday: no zero-length cues, a median above 1.8 s, few under a second, 2 x 42 and 7 s respected", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/his-girl-friday.fast-speech.words.json", import.meta.url), "utf8")) as { words: Word[] };
    const cues = buildCues(fixture.words, { lang: "en" });
    const dur = cues.map((c) => c.end - c.start).sort((a, b) => a - b);
    expect(dur.filter((d) => d <= 0)).toHaveLength(0);
    expect(dur[Math.floor(dur.length / 2)] as number).toBeGreaterThan(1800);
    expect(dur.filter((d) => d < 1000).length / cues.length).toBeLessThan(0.18); // the fastest stretches; the whole film is at about 10%
    expect(dur.filter((d) => d < 700).length / cues.length).toBeLessThan(0.08);
    expect(lintCues(cues, { lang: "en" }).filter((x) => HARD_ISSUES.includes(x.kind))).toEqual([]);
  });
});
