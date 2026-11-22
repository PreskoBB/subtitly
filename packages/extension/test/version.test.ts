import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { BUILD } from "../src/buildinfo.js";
// @ts-expect-error plain JavaScript modules
import { buildLabel, compareVersions, STRINGS, UI_LANGUAGES, versionNote } from "../src/strings.js";
import { PRODUCT_BUILT_AT, PRODUCT_VERSION } from "./product-version.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const json = (...p: string[]): any => JSON.parse(readFileSync(join(repo, ...p), "utf8"));

describe("one version for the whole product", () => {
  it("version.json is major.minor.N and the build date is a real time", () => {
    expect(PRODUCT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Number.isNaN(new Date(PRODUCT_BUILT_AT).getTime())).toBe(false);
  });

  it("the extension, the helper and every package.json carry exactly that number", () => {
    expect(BUILD).toEqual({ version: PRODUCT_VERSION, builtAt: PRODUCT_BUILT_AT });
    const helper = readFileSync(join(repo, "packages", "helper", "src", "version.ts"), "utf8");
    expect(helper).toContain(`VERSION = "${PRODUCT_VERSION}"`);
    expect(helper).toContain(`BUILT_AT = "${PRODUCT_BUILT_AT}"`);
    for (const p of ["app", "extension", "helper", "core"]) expect(json("packages", p, "package.json").version, p).toBe(PRODUCT_VERSION);
    const lock = json("package-lock.json");
    for (const p of ["app", "extension", "helper", "core"]) if (lock.packages[`packages/${p}`]) expect(lock.packages[`packages/${p}`].version, `lock ${p}`).toBe(PRODUCT_VERSION);
  });

  it("the extension build has it in the manifest, when it has been built", () => {
    for (const dir of ["dist"]) {
      const f = join(here, "..", dir, "manifest.json");
      if (existsSync(f)) expect(JSON.parse(readFileSync(f, "utf8")).version, dir).toBe(PRODUCT_VERSION);
    }
    // a version a browser accepts: up to four dot-separated whole numbers, each under 65536
    expect(PRODUCT_VERSION.split(".").every((n) => /^\d+$/.test(n) && Number(n) < 65536)).toBe(true);
  });
});

describe("how the version is shown", () => {
  const build = { version: "0.1.12", builtAt: "2026-10-17T19:40:00.000Z" };

  it("'v0.1.12 · 17 Oct 22:40' style: the number first, then the day and time", () => {
    const label = buildLabel("en", build) as string;
    expect(label).toMatch(/^v0\.1\.12 · \d{1,2} [A-Z][a-z]{2} \d{2}:\d{2}$/);
    expect(buildLabel("bg", build)).toMatch(/^v0\.1\.12 · \d{1,2} .+ \d{2}:\d{2}$/);
    expect(buildLabel("en", { version: "0.1.12", builtAt: "garbage" })).toBe("v0.1.12");
    expect(buildLabel("en", undefined)).toBe("");
  });

  it("compares versions as numbers (0.1.9 is older than 0.1.12)", () => {
    expect(compareVersions("0.1.9", "0.1.12")).toBe(-1);
    expect(compareVersions("0.1.12", "0.1.9")).toBe(1);
    expect(compareVersions("0.1.12", "0.1.12")).toBe(0);
    expect(compareVersions("0.1", "0.1.0")).toBe(0);
    expect(compareVersions("x", "0.1.0")).toBeUndefined();
  });

  it("a gentle note only when the app and the extension differ, in the right direction, in every language", () => {
    expect(versionNote("en", "0.1.12", "0.1.12")).toBe("");
    expect(versionNote("en", "0.1.12", undefined)).toBe(""); // the app is not known (not running, or an older app)
    expect(versionNote("en", "0.1.12", "0.1.11")).toBe("App v0.1.11: update the app");
    expect(versionNote("en", "0.1.11", "0.1.12")).toBe("App v0.1.12: update the extension");
    for (const code of UI_LANGUAGES as string[]) {
      const table = STRINGS[code] as Record<string, string>;
      expect(table["popup.version.updateExt"], code).toContain("{v}");
      expect(table["popup.version.updateApp"], code).toContain("{v}");
      expect(versionNote(code, "0.1.11", "0.1.12"), code).toContain("0.1.12");
    }
  });
});
