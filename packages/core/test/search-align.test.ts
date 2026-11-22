import { describe, expect, it } from "vitest";
import { type Cue, applySync, estimateSync, transformCues } from "../src/index.js";

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cues with random gaps, like a real film: 2-5 s of talk, 1-12 s of quiet. */
function makeCues(seed: number, seconds: number): Cue[] {
  const r = rng(seed);
  const cues: Cue[] = [];
  let t = 4000;
  while (t < seconds * 1000 - 6000) {
    const len = 1200 + r() * 3200;
    cues.push({ id: cues.length + 1, start: Math.round(t), end: Math.round(t + len), text: "x".repeat(Math.round(len * 0.014)) });
    t += len + 800 + r() * 11000;
  }
  return cues;
}

/** Speech-activity signal from the true cue timing: bursts of words with short pauses inside each cue, a noisy "music" floor, some missed speech. */
function speechFor(cues: Cue[], seconds: number, seed: number, frameMs = 20): Float32Array {
  const r = rng(seed);
  const n = Math.round((seconds * 1000) / frameMs);
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = 0.12 + r() * 0.25;
  for (const c of cues) {
    // Speech begins 120 ms after the cue appears and is over 200 ms before it disappears.
    let t = c.start + 120;
    while (t < c.end - 200) {
      const word = 220 + r() * 300;
      const end = Math.min(c.end - 200, t + word);
      for (let i = Math.floor(t / frameMs); i < Math.min(n, Math.ceil(end / frameMs)); i++) if (r() > 0.08) v[i] = 0.6 + r() * 0.4;
      t = end + 50 + r() * 180;
    }
  }
  return v;
}

describe("estimateSync on synthetic speech", () => {
  const seconds = 900;
  const truth = makeCues(1, seconds);
  const speech = speechFor(truth, seconds, 2);

  const worst = (a: readonly Cue[], b: readonly Cue[]): number => a.reduce((m, c, i) => Math.max(m, Math.abs(c.start - b[i]!.start)), 0);

  it("finds a plain shift (+3.2 s) to within one frame", () => {
    const bad = transformCues(truth, 1, 3200);
    const est = estimateSync(speech, bad, { frameMs: 20 });
    expect(est.ratio).toBe(1);
    expect(est.offsetMs).toBeGreaterThan(-3350);
    expect(est.offsetMs).toBeLessThan(-3050);
    expect(est.level).toBe("high");
    expect(worst(applySync(bad, est), truth)).toBeLessThanOrEqual(150);
  });

  for (const [label, from, to] of [
    ["25 -> 23.976", 25, 23.976],
    ["23.976 -> 25", 23.976, 25],
  ] as const) {
    it(`recovers a ${label} frame-rate mismatch plus a shift`, () => {
      // Subtitles authored for `from` fps, video plays at `to` fps: times were scaled by to/from, then shifted.
      const bad = transformCues(truth, to / from, -2500);
      const est = estimateSync(speech, bad, { frameMs: 20 });
      expect(est.ratio).toBeCloseTo(from / to, 3);
      expect(worst(applySync(bad, est), truth)).toBeLessThanOrEqual(150);
      expect(est.confidence).toBeGreaterThan(0.6);
    });
  }

  it("tells 24 fps from 23.976 fps on a feature-length film (7 s of drift)", () => {
    const long = 5400;
    const cues = makeCues(7, long);
    const sp = speechFor(cues, long, 8);
    const bad = transformCues(cues, 23.976 / 24, 1500);
    const est = estimateSync(sp, bad, { frameMs: 20 });
    expect(est.ratio).toBeCloseTo(24 / 23.976, 4);
    expect(worst(applySync(bad, est), cues)).toBeLessThanOrEqual(200);
  }, 60_000);

  it("leaves correct subtitles alone", () => {
    const est = estimateSync(speech, truth, { frameMs: 20 });
    expect(est.ratio).toBe(1);
    expect(Math.abs(est.offsetMs)).toBeLessThanOrEqual(150);
  });

  it("reports low confidence for subtitles of a different film", () => {
    const other = makeCues(99, seconds);
    const est = estimateSync(speech, other, { frameMs: 20 });
    expect(est.level).not.toBe("high");
    expect(est.confidence).toBeLessThan(0.55);
  });

  it("copes with a video that has almost no speech structure", () => {
    const flat = new Float32Array(speech.length).fill(0.5);
    const est = estimateSync(flat, truth, { frameMs: 20 });
    expect(est.confidence).toBeLessThan(0.55);
  });
});

describe("applySync", () => {
  it("renumbers, clips at zero and drops cues pushed before the start", () => {
    const cues: Cue[] = [
      { id: 1, start: 0, end: 1000, text: "a" },
      { id: 2, start: 2000, end: 3000, text: "b" },
    ];
    const out = applySync(cues, { ratio: 1, offsetMs: -1500 });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 1, start: 500, end: 1500, text: "b" });
  });
});
