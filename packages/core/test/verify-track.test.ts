import { describe, expect, it } from "vitest";
import { type Cue, verifyTrack } from "../src/index.js";

/** A small deterministic generator, so "episodes" are the same on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const WORDS_A = ["камера", "сървър", "огледало", "компания", "приятел", "сигурност", "програма", "телефон", "терапия", "хакерите", "паролата", "корпорация", "мониторът", "разговор", "миналото", "свобода", "кошмари", "системата"];
const WORDS_B = ["градина", "кораб", "музика", "сватба", "планина", "пътуване", "лекарство", "наследство", "ресторант", "училище", "картина", "писмо", "самолет", "дъждът", "куфарът", "стълбите", "оркестър", "библиотека"];
const ENGLISH = ["camera", "server", "mirror", "company", "friend", "security", "program", "phone", "therapy", "hackers", "password", "corporation", "monitor", "conversation", "past", "freedom", "nightmares", "system"];

interface Turn {
  start: number;
  end: number;
  words: number[];
}

/** One episode's dialogue: when people speak and which words they use (indexes into a vocabulary). */
function episode(seed: number, minutes = 40): Turn[] {
  const r = rng(seed);
  const turns: Turn[] = [];
  let t = 4000 + Math.floor(r() * 3000);
  while (t < minutes * 60_000) {
    const len = 1200 + Math.floor(r() * 3200);
    const n = 3 + Math.floor(r() * 5);
    turns.push({ start: t, end: t + len, words: Array.from({ length: n }, () => Math.floor(r() * 18)) });
    t += len + 400 + Math.floor(r() * (r() < 0.2 ? 14_000 : 2500));
  }
  return turns;
}

const track = (turns: Turn[], vocab: string[], o: { shiftMs?: number; jitter?: number; seed?: number; swap?: number } = {}): Cue[] => {
  const r = rng(o.seed ?? 99);
  return turns.map((t, i) => ({
    id: i + 1,
    start: Math.max(0, t.start + (o.shiftMs ?? 0) + Math.round((r() - 0.5) * (o.jitter ?? 0))),
    end: t.end + (o.shiftMs ?? 0) + Math.round((r() - 0.5) * (o.jitter ?? 0)),
    // `swap`: the share of words another translator would have chosen differently
    text: t.words.map((w) => (r() < (o.swap ?? 0) ? vocab[(w + 7) % vocab.length] : vocab[w])).join(" "),
  }));
};

const ep8 = episode(8);
const ep7 = episode(7);
const ep9 = episode(9);

describe("is the page's own subtitle track for this video?", () => {
  it("another language of the same episode, from another release (shifted, jittered): a match by timing alone", () => {
    const page = track(ep8, WORDS_A);
    const found = [
      { key: "sites:en1", lang: "en", cues: track(ep8, ENGLISH, { shiftMs: 3300, jitter: 300, seed: 5 }), exact: true },
      { key: "sites:en2", lang: "en", cues: track(ep8, ENGLISH, { shiftMs: -1200, jitter: 300, seed: 6 }), exact: true },
    ];
    const v = verifyTrack(page, "bg", found);
    expect(v.verdict).toBe("match");
    expect(v.reason).toBe("aligned");
    expect(v.best?.confidence).toBeGreaterThan(0.65);
    expect(v.best?.textOverlap).toBeUndefined(); // different languages: nothing to compare word for word
  });

  it("the same language, translated a bit differently: timing AND wording agree", () => {
    const v = verifyTrack(track(ep8, WORDS_A), "bg", [{ key: "sites:bg1", lang: "bg", cues: track(ep8, WORDS_A, { shiftMs: 900, jitter: 200, seed: 3, swap: 0.3 }), exact: true }]);
    expect(v.verdict).toBe("match");
    expect(v.best?.textOverlap).toBeGreaterThan(0.4);
  });

  it("another episode: a mismatch, once two files (or one whole exact episode) disagree", () => {
    const wrong = track(ep7, WORDS_B, { seed: 1 });
    const found = [
      { key: "sites:bg1", lang: "bg", cues: track(ep8, WORDS_A, { seed: 2, swap: 0.2 }), exact: true },
      { key: "sites:bg2", lang: "bg", cues: track(ep8, WORDS_A, { shiftMs: 600, seed: 3, swap: 0.3 }), exact: true },
    ];
    const v = verifyTrack(wrong, "bg", found);
    expect(v.verdict).toBe("mismatch");
    expect(v.reason).toBe("no-agreement");
    expect(v.results.every((r) => r.confidence < 0.45)).toBe(true);
    // an episode of its own length is enough evidence on its own, a short or loose file is not
    expect(verifyTrack(wrong, "bg", [found[0]!]).verdict).toBe("mismatch");
    expect(verifyTrack(wrong, "bg", [{ ...found[0]!, exact: false }]).verdict).toBe("unchecked");
  });

  it("the same timing but other words is not the same dialogue", () => {
    const v = verifyTrack(track(ep8, WORDS_B), "bg", [{ key: "sites:bg1", lang: "bg", cues: track(ep8, WORDS_A, { seed: 4 }), exact: true }]);
    expect(v.verdict).toBe("mismatch");
    expect(v.reason).toBe("text-differs");
  });

  it("cannot tell: a track that is too short, nothing to compare with", () => {
    expect(verifyTrack(track(ep8, WORDS_A).slice(0, 10), "bg", [{ key: "k", lang: "bg", cues: track(ep8, WORDS_A), exact: true }])).toMatchObject({ verdict: "unchecked", reason: "track-too-short" });
    expect(verifyTrack(track(ep8, WORDS_A), "bg", [])).toMatchObject({ verdict: "unchecked", reason: "no-candidates" });
    expect(verifyTrack(track(ep8, WORDS_A), "bg", [{ key: "k", lang: "bg", cues: track(ep9, WORDS_A).slice(0, 12), exact: true }])).toMatchObject({ verdict: "unchecked", reason: "no-candidates" });
  });

  it("one file that agrees is enough even when another is the wrong one (a pack that gave the wrong episode)", () => {
    const v = verifyTrack(track(ep8, WORDS_A), "bg", [
      { key: "sites:pack", lang: "bg", cues: track(ep9, WORDS_A, { seed: 8 }), exact: false },
      { key: "sites:bg1", lang: "bg", cues: track(ep8, WORDS_A, { shiftMs: 400, seed: 9, swap: 0.25 }), exact: true },
    ]);
    expect(v.verdict).toBe("match");
    expect(v.best?.key).toBe("sites:bg1");
  });
});
