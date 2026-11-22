import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const vlc = (file: string): string => readFileSync(join(__dirname, "..", "..", "vlc", file), "utf8");

describe("the VLC menu entry's icon and title", () => {
  it("the logo is embedded as the descriptor's icon (a PNG), and is the one the app draws", async () => {
    const src = vlc("subtitly.lua");
    // @ts-expect-error plain JavaScript module outside the package
    const { iconBlock, luaBytes } = await import("../../../tools/embed-vlc-icon.mjs");
    expect(src).toContain(iconBlock());
    expect(src).toMatch(/icon = ICON,/);
    expect(luaBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x22, 0x5c, 0x0a]))).toBe('"\\137PNG\\034\\092\\010"');
    // the title is the plain, findable one
    expect(src).toContain('["vlc.title"] = "Subtitly — make subtitles"');
  });
});

describe("the interface script and its shared helpers (Lua)", () => {
  const intf = vlc("subtitly_intf.lua");
  const shared = vlc("subtitly_shared.lua");

  it("listens for F9 through the key-pressed variable of the libvlc object", () => {
    expect(intf).toContain("local KEY_F9 = 0x002F0000");
    expect(intf).toContain('vlc.var.get(libvlc, "key-pressed")');
  });

  it("reads the token and the settings from the Subtitly home, with real backslashes in the paths", () => {
    expect(shared).toContain('M.home() .. "\\\\token"');
    expect(shared).toContain('M.home() .. "\\\\settings.json"');
    // a lost backslash turns "\token" into a tab and "\settings.json" into "settings.json": neither may appear
    for (const text of [intf, shared]) expect(text).not.toMatch(/"[^"\n]*\t[^"\n]*"/);
    expect(shared).not.toContain('"\\settings.json"');
  });

  it("the app counts as up only when it answers (VLC's connect_tcp returns a socket even when nobody listens)", () => {
    expect(shared).toMatch(/function M\.helper_up\(\)\s+return M\.http\("GET", "\/api\/ping"\) == 200\s+end/);
    expect(shared).not.toMatch(/fd < 0 then return false end\s+vlc\.net\.close\(fd\)\s+return true/);
  });

  it("the on-screen fallback names the key; labels have an English default for the new texts", () => {
    for (const k of ["vlc.hint", "vlc.starting", "vlc.started", "vlc.nothingPlaying", "vlc.notFile", "vlc.noHelper"]) expect(shared).toContain(`["${k}"]`);
  });
});
