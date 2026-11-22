/**
 * History written by older builds keeps the internal site names they stored ("OpenSubtitles (legacy REST)"): the window
 * shows them as the plain names at display time (BUG-281); the history file is never rewritten.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ui = readFileSync(join(__dirname, "..", "ui", "app.js"), "utf8");
const popup = readFileSync(join(__dirname, "..", "..", "extension", "src", "popup.js"), "utf8");

/** The window's own plainSite(), taken out of ui/app.js as it ships. */
const plainSite = new Function(`${/const OLD_SITE_NAMES[\s\S]*?\n}\n/.exec(ui)?.[0] ?? "throw new Error('no plainSite')"}; return plainSite;`)() as (n: unknown) => string;

describe("site names older builds stored", () => {
  it("are shown plainly; today's names and nothing at all stay as they are", () => {
    expect(plainSite("OpenSubtitles (legacy REST)")).toBe("OpenSubtitles");
    expect(plainSite("OpenSubtitles (via Stremio add-on)")).toBe("OpenSubtitles");
    expect(plainSite("OpenSubtitles (legacy REST) [file hash]")).toBe("OpenSubtitles");
    for (const n of ["OpenSubtitles", "Subs.Sab.bz", "Subsunacs", "YIFY Subtitles"]) expect(plainSite(n)).toBe(n);
    expect(plainSite(undefined)).toBe("");
  });
  it("every place the window and the popup print a stored site name goes through it", () => {
    // the engine's messages ({source}), the "Using:" line and the version list
    expect(ui).toMatch(/for \(const k of \["source", "site"\]\) if \(typeof p\[k\] === "string"\) p\[k\] = plainSite\(p\[k\]\);/);
    expect(ui).toContain("parts.push(plainSite(v.site || out.onlineSource?.name");
    expect(ui).toContain("parts.push(plainSite(out.onlineSource.name))");
    expect(ui).toContain('plainSite(v.site || "")');
    expect(popup).toContain("plainSite(s.titleInfo.site)");
    expect(popup).toContain('v.kind === "title" ? plainSite(v.site)');
  });
});
