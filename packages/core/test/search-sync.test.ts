import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { applySync, estimateSync, parseSrt, transformCues } from "../src/index.js";
import { type SpeechActivity, extractSpeechActivity } from "../src/node/index.js";

/**
 * Real audio: the bake-off clips (film scenes with human-made English captions).
 * The captions are shifted by +3.2 s and stretched by 25/23.976 (and back), and
 * the correction must land within 150 ms of the original timing.
 */
const BAKEOFF = fileURLToPath(new URL("../../../bakeoff/", import.meta.url));
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const scenes = ["01-pulp-fiction-royale", "02-reservoir-dogs-argument", "04-training-day-rant", "06-kurzgesagt-ai"].filter(
  (s) => existsSync(`${BAKEOFF}media/${s}/clip.mp4`) && existsSync(`${BAKEOFF}scenes/${s}/source.srt`),
);

describe.skipIf(!hasFfmpeg || scenes.length === 0)("sync against the audio of real clips", () => {
  const speech = new Map<string, SpeechActivity>();
  beforeAll(async () => {
    for (const s of scenes) speech.set(s, await extractSpeechActivity(`${BAKEOFF}media/${s}/clip.mp4`));
  }, 120_000);

  for (const s of scenes) {
    it(`${s}: recovers +3.2 s and the 25/23.976 stretch within 150 ms`, () => {
      const sp = speech.get(s)!;
      const cues = parseSrt(readFileSync(`${BAKEOFF}scenes/${s}/source.srt`, "utf8"));
      // The captions' own offset from the audio (human captions are never frame-exact).
      const base = estimateSync(sp.values, cues, { frameMs: sp.frameMs }).offsetMs;
      const cases: Array<[string, number, number]> = [
        ["+3.2 s", 1, 3200],
        ["-2.7 s", 1, -2700],
        ["x25/23.976", 25 / 23.976, 0],
        ["x23.976/25", 23.976 / 25, 0],
        ["x25/23.976 and +3.2 s", 25 / 23.976, 3200],
      ];
      for (const [label, ratio, off] of cases) {
        const bad = transformCues(cues, ratio, off);
        const est = estimateSync(sp.values, bad, { frameMs: sp.frameMs });
        const fixed = applySync(bad, est);
        const worst = fixed.reduce((m, c, i) => Math.max(m, Math.abs(c.start - (cues[i]!.start + base))), 0);
        expect(worst, `${s} ${label}: worst cue off by ${worst} ms`).toBeLessThanOrEqual(150);
        expect(est.level, `${s} ${label}`).not.toBe("low");
      }
    });
  }

  it("flags subtitles of another scene as not confidently timed", () => {
    const a = speech.get(scenes[0]!)!;
    const wrong = parseSrt(readFileSync(`${BAKEOFF}scenes/${scenes[2]!}/source.srt`, "utf8"));
    const est = estimateSync(a.values, wrong, { frameMs: a.frameMs });
    expect(est.confidence).toBeLessThan(0.55);
  });
});
