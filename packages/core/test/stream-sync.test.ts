import { describe, expect, it } from "vitest";
import { type Cue, type SpeechWindow, syncToSpeechWindows, windowStarts } from "../src/index.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Forty-six minutes of dialogue: who speaks when, with the odd long silence. */
function dialogue(seed = 8, minutes = 46): Cue[] {
  const r = rng(seed);
  const out: Cue[] = [];
  let t = 4000;
  while (t < minutes * 60_000) {
    const len = 1200 + Math.floor(r() * 3200);
    out.push({ id: out.length + 1, start: t, end: t + len, text: "x".repeat(20 + Math.floor(r() * 30)) });
    t += len + 400 + Math.floor(r() * (r() < 0.2 ? 14_000 : 2500));
  }
  return out;
}

/** What the microphone hears: the dialogue as the VIDEO has it (frame rate ratio, shift), as a speech-activity window plus a little noise. */
function hear(cues: readonly Cue[], startSec: number, lenSec: number, o: { shiftMs: number; ratio?: number; seed?: number }): SpeechWindow {
  const frameMs = 20;
  const n = Math.floor((lenSec * 1000) / frameMs);
  const r = rng(o.seed ?? 3);
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) values[i] = r() * 0.12;
  for (const c of cues) {
    const a = Math.round(((c.start * (o.ratio ?? 1) + o.shiftMs) - startSec * 1000) / frameMs);
    const b = Math.round(((c.end * (o.ratio ?? 1) + o.shiftMs - 150) - startSec * 1000) / frameMs);
    for (let i = Math.max(0, a); i < Math.min(n, b); i++) values[i] = 0.8 + r() * 0.2;
  }
  return { startSec, frameMs, values };
}

describe("subtitles timed to the sound of a stream, from two short windows", () => {
  const cues = dialogue();

  it("where to listen: early and in the middle of a long film, one window for a short one, a guess when the length is unknown", () => {
    expect(windowStarts(2787, 150)).toEqual([180, 1533]);
    expect(windowStarts(300, 150)).toEqual([60]);
    expect(windowStarts(0, 150)).toEqual([120]);
    for (const d of [900, 1800, 2787, 7200]) for (const s of windowStarts(d, 150)) expect(s + 150).toBeLessThanOrEqual(d);
  });

  it("with the subtitles at hand the windows move to where they speak (a montage in the middle has nothing to line up)", () => {
    // dialogue everywhere except 1400-1700 s, where there is music: the middle window must not sit in it
    const quietMiddle = cues.filter((c) => c.start < 1400_000 || c.start >= 1700_000);
    const starts = windowStarts(2787, 100, quietMiddle);
    expect(starts).toHaveLength(2);
    const inQuiet = (s: number) => s + 100 > 1400 && s < 1700;
    expect(starts.some(inQuiet)).toBe(false);
    for (const s of starts) expect(quietMiddle.filter((c) => c.start >= s * 1000 && c.start < (s + 100) * 1000).length).toBeGreaterThan(10);
  });

  it("the StreamSite case: the stream speaks 3.3 s later than the subtitles: both windows find it, the cues move by 3.3 s", () => {
    const wins = windowStarts(2787, 150).map((s) => hear(cues, s, 150, { shiftMs: 3300, seed: s }));
    const r = syncToSpeechWindows(cues, wins);
    expect(r.applied).toBe(true);
    expect(r.ratio).toBe(1);
    expect(Math.abs(r.offsetMs - 3300)).toBeLessThan(120);
    expect(r.level).toBe("high");
    expect(r.windows.every((w) => w.trusted)).toBe(true);
    expect(r.cues[10]!.start - cues[10]!.start).toBe(r.offsetMs);
  });

  it("a negative shift, and a stream that is already in sync (nothing moves, no label of 'adjusted')", () => {
    const early = syncToSpeechWindows(cues, windowStarts(2787, 150).map((s) => hear(cues, s, 150, { shiftMs: -2100, seed: s })));
    expect(Math.abs(early.offsetMs + 2100)).toBeLessThan(120);
    const same = syncToSpeechWindows(cues, windowStarts(2787, 150).map((s) => hear(cues, s, 150, { shiftMs: 40, seed: s })));
    expect(same.alreadyInSync).toBe(true);
    expect(same.applied).toBe(false);
    expect(same.cues.map((c) => c.start)).toEqual(cues.map((c) => c.start));
  });

  it("a PAL speed-up (subtitles for 25 fps, the video at 23.976): the frame rate is found because the two windows disagree by a steady drift", () => {
    const ratio = 25 / 23.976;
    const wins = windowStarts(2787, 150).map((s) => hear(cues, s, 150, { shiftMs: 1500, ratio, seed: s }));
    // the second window sits more than 45 s from where the unstretched subtitles would put it: only the right ratio makes both agree
    const r = syncToSpeechWindows(cues, wins);
    expect(r.applied).toBe(true);
    expect(r.ratio).toBeCloseTo(ratio, 3);
    expect(r.ratioLabel).toContain("25 -> 23.976");
    expect(Math.abs(r.offsetMs - 1500)).toBeLessThan(250);
  });

  it("another episode's sound, or no speech at all: nothing is trusted, nothing is moved", () => {
    const other = dialogue(21);
    const wrong = syncToSpeechWindows(cues, windowStarts(2787, 150).map((s) => hear(other, s, 150, { shiftMs: 0, seed: s })));
    expect(wrong.applied).toBe(false);
    expect(wrong.windows.some((w) => w.trusted)).toBe(false);
    expect(wrong.cues.map((c) => c.start)).toEqual(cues.map((c) => c.start));
    const silence = syncToSpeechWindows(cues, [{ startSec: 180, frameMs: 20, values: new Float32Array(7500) }]);
    expect(silence.applied).toBe(false);
  });

  it("one trusted window is enough for a short video", () => {
    const short = dialogue(5, 6);
    const r = syncToSpeechWindows(short, windowStarts(360, 150).map((s) => hear(short, s, 150, { shiftMs: 2000, seed: s })));
    expect(r.windows).toHaveLength(1);
    expect(Math.abs(r.offsetMs - 2000)).toBeLessThan(120);
  });
});
