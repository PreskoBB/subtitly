import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { STRINGS, UI_LANGUAGES } from "../src/strings.js";

const here = dirname(fileURLToPath(import.meta.url));
const background = readFileSync(join(here, "..", "src", "background.js"), "utf8");
/** The app's job error codes the background passes on to the popup as they are (any other becomes "generic"). */
const passed = JSON.parse(`[${/code: \[([^\]]+)\]\.includes\(code\) \? code : "generic"/.exec(background)?.[1] ?? ""}]`) as string[];
const helper = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(here, "..", "..", "helper", "src", "locales", `${lang}.json`), "utf8"));

describe("the app's job errors in the popup", () => {
  it("the two new ones (an address that cannot be reached, a video over 6 hours) are passed on, not turned into 'generic'", () => {
    expect(passed).toEqual(expect.arrayContaining(["unreachable", "tooLong", "localAddress", "liveStream", "streamFetch"]));
  });

  it("every code passed on has a plain line in all 16 tables", () => {
    for (const lang of UI_LANGUAGES as string[]) for (const code of passed) expect(STRINGS[lang][`popup.err.${code}`], `${lang} popup.err.${code}`).toBeTruthy();
  });

  it("and says what the app's window says, in each language", () => {
    for (const lang of UI_LANGUAGES as string[]) {
      const h = helper(lang);
      for (const code of ["unreachable", "tooLong"]) {
        const line: string = STRINGS[lang][`popup.err.${code}`];
        expect(line, `${lang} ${code}`).toContain(h[`error.${code}.title`]);
        expect(line, `${lang} ${code}`).toContain(h[`error.${code}.body`]);
      }
    }
  });
});
