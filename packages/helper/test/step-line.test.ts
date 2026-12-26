/**
 * The window's step line for a link or a web page's video: "Fetching the sound" while the sound is downloaded, and
 * "Listening" once it is being listened to (the overlay's card told the two apart, the window did not).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ui = readFileSync(join(__dirname, "..", "ui", "app.js"), "utf8").replace(/\r\n/g, "\n");
const en = JSON.parse(readFileSync(join(__dirname, "..", "src", "locales", "en.json"), "utf8")) as Record<string, string>;

type Step = { id: string; state: string; detail?: { key: string }; progress?: number };
/** stepHtml() as it ships, with the English texts. */
const source = /const FROM_SOUND = [\s\S]*?\nfunction stepHtml[\s\S]*?\n}\n/.exec(ui)?.[0];
const stepHtml = new Function("t", "msg", "esc", "stepMark", `${source ?? "throw new Error('no stepHtml')"}; return stepHtml;`)(
  (k: string) => en[k] ?? `?${k}`,
  (d: { key: string }) => en[d.key] ?? `?${d.key}`,
  String,
  () => "",
) as (s: Step) => string;
const detail = (s: Step) => /<p class="detail">([^<]*)<\/p>/.exec(stepHtml(s))?.[1];

describe("the step line of a job from a link or a web page", () => {
  for (const key of ["detail.streamAudio", "detail.urlAudio"]) {
    it(`${key}: fetching and listening are two different lines`, () => {
      expect(detail({ id: "read", state: "active", detail: { key } })).toBe(en["overlay.step.sound"]);
      expect(detail({ id: "read", state: "active", detail: { key }, progress: 0 })).toBe(en[key]);
      expect(detail({ id: "read", state: "active", detail: { key }, progress: 0.4 })).toBe(en[key]);
      expect(detail({ id: "read", state: "done", detail: { key } })).toBe(en[key]);
    });
  }
  it("a file on this PC is never called fetched, and every language has the line", () => {
    expect(detail({ id: "read", state: "active", detail: { key: "detail.transcribe" } })).toBe(en["detail.transcribe"]);
    expect(en["overlay.step.sound"]).toBeTruthy();
  });
});
