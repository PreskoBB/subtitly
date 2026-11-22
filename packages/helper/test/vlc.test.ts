import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Job, freshSteps } from "../src/jobs.js";
import { matchesVideo, vlcStatusLine } from "../src/vlc-bridge.js";
import { EXTENSION_LABELS, patchExtensionText } from "../src/vlc-extension.js";

describe("VLC menu extension is filled in by the helper (VLC 3 extensions cannot read files)", () => {
  const src = readFileSync(join(__dirname, "..", "..", "vlc", "subtitly.lua"), "utf8");
  const token = "ab".repeat(32);

  it("writes the token, the port and the labels into the extension source, in either language, idempotently", () => {
    const en = patchExtensionText(src, { token, port: 47123, locale: "en" });
    expect(en).toContain(`local TOKEN = "${token}" -- @token`);
    expect(en).toContain('["vlc.title"] = "Subtitly — make subtitles",');
    const bg = patchExtensionText(en, { token, port: 50000, locale: "bg" });
    expect(bg).toContain("local PORT = 50000 -- @port");
    expect(bg).toContain('["vlc.title"] = "Subtitly — направи субтитри",');
    expect(bg).not.toContain('["vlc.title"] = "Subtitly — make subtitles"');
    expect(patchExtensionText(bg, { token, port: 50000, locale: "bg" })).toBe(bg);
    // the Lua structure around the markers survives
    expect(bg).toMatch(/-- @labels begin\nlocal L = \{\n[\s\S]*\n\}\n-- @labels end/);
  });

  it("the extension needs no os/io (VLC 3 gives extensions neither) and every label key it uses is filled", () => {
    const code = src.replace(/--.*$/gm, "");
    expect(code).not.toMatch(/\bos\.|\bio\.|\bdofile\b/);
    const used = [...code.matchAll(/label\("(vlc\.[A-Za-z]+)"\)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(3);
    for (const k of new Set(used)) expect(EXTENSION_LABELS as readonly string[]).toContain(k);
  });
});

describe("VLC status matching", () => {
  const job = (path: string, uri?: string): Job => ({
    id: "j9",
    state: "done",
    createdAt: 0,
    finishedAt: 1000,
    source: "vlc",
    input: { kind: "file", path, title: "t" },
    lang: "bg",
    force: false,
    steps: freshSteps(),
    costUsd: 0,
    costKnown: true,
    output: { path: path.replace(/\.mp4$/, ".bg.srt"), cues: 1, besideVideo: true },
    ...(uri ? { videoUri: uri } : {}),
  });

  it("matches the same film however VLC or Windows spells it (percent escapes, slashes, case)", () => {
    const j = job("F:\\My Films\\Филм.mp4");
    expect(matchesVideo(j, "file:///F:/My%20Films/%D0%A4%D0%B8%D0%BB%D0%BC.mp4")).toBe(true);
    expect(matchesVideo(j, "file:///f:/my%20films/%D0%A4%D0%B8%D0%BB%D0%BC.MP4")).toBe(true);
    expect(matchesVideo(j, "file:///F:/My%20Films/Other.mp4")).toBe(false);
    expect(matchesVideo(j, "")).toBe(false);
  });

  it("the one-line answer for the extension has six tab-separated fields", () => {
    const f = vlcStatusLine(job("F:\\a.mp4"), "en", true).split("\t");
    expect(f).toHaveLength(6);
    expect(f[0]).toBe("j9");
    expect(f[1]).toBe("done");
    expect(f[3]).toBe("Subtitles loaded");
    expect(f[4]).toBe("file:///F:/a.bg.srt");
    expect(f[5]).toBe("1");
  });
});
