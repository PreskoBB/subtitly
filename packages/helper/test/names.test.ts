import { describe, expect, it } from "vitest";
import { normalizePageUrl } from "../src/jobs.js";
import { safeFileName } from "../src/ytdlp.js";

describe("file names made from a page title (Windows)", () => {
  it("the StreamSite title, Cyrillic, spaces and the characters Windows refuses", () => {
    expect(safeFileName("Mr. Robot S2:E8 - StreamSite")).toBe("Mr. Robot S2 E8 - StreamSite");
    expect(safeFileName("Мистър Робот: Сезон 2 / Епизод 8?")).toBe("Мистър Робот Сезон 2 Епизод 8");
    expect(safeFileName('a<b>c"d|e*f')).toBe("a b c d e f");
  });
  it("never a device name, a trailing dot or space, nothing at all, or a cut emoji", () => {
    for (const bad of ["CON", "nul", "Com1", "LPT9", "aux"]) expect(safeFileName(bad)).toBe(`${bad}_`);
    expect(safeFileName("Film...")).toBe("Film");
    expect(safeFileName("   ")).toBe("video");
    expect(safeFileName(undefined)).toBe("video");
    const long = safeFileName(`${"а".repeat(119)}😀😀😀`);
    expect(Array.from(long)).toHaveLength(120);
    expect(long).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // no lone half of an emoji
    expect(safeFileName("x".repeat(500))).toHaveLength(120);
  });
});

describe("the same page opened from another link is the same page", () => {
  it("drops the fragment and the tracking parameters, keeps the ones that name the video", () => {
    expect(normalizePageUrl("https://streamsite.example/watch/tv/62560/2/8?utm_source=x&fbclid=abc#t=30")).toBe("https://streamsite.example/watch/tv/62560/2/8");
    expect(normalizePageUrl("https://www.youtube.com/watch?v=abc123&utm_medium=y&si=zz")).toBe("https://www.youtube.com/watch?v=abc123");
    expect(normalizePageUrl("not a url")).toBe("not a url");
  });
});

describe("a result from the cache is laid out again with today's line-breaking rules", () => {
  it("the owner's cue, as an older version saved it, comes out right and nothing else changes", async () => {
    const { relayout } = await import("../src/jobs.js");
    const old = [{ id: 1, start: 1000, end: 4000, text: "Достатъчно. Мислил\nли си кое в плана ни те мотивира?" }];
    const out = relayout(old, "bg");
    expect(out[0]!.text).toBe("Достатъчно.\nМислил ли си кое в плана ни те мотивира?");
    expect([out[0]!.start, out[0]!.end]).toEqual([1000, 4000]);
    expect(relayout([], "bg")).toEqual([]);
  });
});

describe("BUG-007: subtitle files from outside lose the sites' advertisement cue", () => {
  it("the OpenSubtitles promo at the end of a track is dropped; a short list is never emptied", async () => {
    const { withoutAdverts } = await import("../src/jobs.js");
    const body = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2000, text: `A real line number ${i}` }));
    const promo = { id: 41, start: 2752305, end: 2812650, text: "Please rate this subtitle at www.osdb.link/5c39s\nHelp other users to choose the best subtitles" };
    const out = withoutAdverts([...body, promo]);
    expect(out).toHaveLength(40);
    expect(out.some((c) => /osdb|rate this subtitle/i.test(c.text))).toBe(false);
    // a tiny list is left alone rather than emptied
    expect(withoutAdverts([promo])).toHaveLength(1);
  });
});
