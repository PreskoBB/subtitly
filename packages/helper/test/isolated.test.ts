import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isolatedIntegrations } from "../src/app.js";
import { vlcExtensionPath } from "../src/vlc-extension.js";

const APPDATA = String.raw`C:\Users\x\AppData\Roaming`;

describe("a run with its own data folder never touches the real registry or the real VLC folder", () => {
  it("the installed app (no SUBTITLY_HOME) keeps the person's own keys and %APPDATA%\\vlc", () => {
    expect(isolatedIntegrations({ APPDATA }, join(APPDATA, "Subtitly"))).toBeUndefined();
  });

  it("SUBTITLY_HOME alone moves the right-click / startup keys and the VLC scripts into a sandbox", () => {
    const home = String.raw`F:\scratch\qa\home`;
    const iso = isolatedIntegrations({ SUBTITLY_HOME: home, APPDATA }, home);
    expect(iso).toBeDefined();
    expect(iso?.regRoot).toMatch(/^HKCU\\Software\\SubtitlyIsolated\\[0-9a-f]{12}$/);
    expect(iso?.regRoot).not.toBe(String.raw`HKCU\Software\Classes`);
    expect(iso?.runKey).toBe(`${iso?.regRoot}\\Run`);
    expect(iso?.runKey).not.toContain("CurrentVersion");
    expect(iso?.vlcUserDir).toBe(join(home, "vlc-user"));
    expect(iso?.vlcUserDir.toLowerCase()).not.toContain("appdata");
    // two homes never share a key
    expect(isolatedIntegrations({ SUBTITLY_HOME: String.raw`F:\other` }, String.raw`F:\other`)?.regRoot).not.toBe(iso?.regRoot);
  });

  it("the explicit test variables win, each on its own", () => {
    const a = isolatedIntegrations({ SUBTITLY_HOME: String.raw`F:\h`, SUBTITLY_TEST_VLC_DIR: String.raw`F:\vlcdata` }, String.raw`F:\h`);
    expect(a?.vlcUserDir).toBe(String.raw`F:\vlcdata`);
    expect(a?.regRoot).toContain("SubtitlyIsolated");
    const b = isolatedIntegrations({ SUBTITLY_TEST_REG_ROOT: String.raw`HKCU\Software\T\Classes`, APPDATA }, join(APPDATA, "Subtitly"));
    expect(b?.regRoot).toBe(String.raw`HKCU\Software\T\Classes`);
    expect(b?.runKey).toBe(String.raw`HKCU\Software\T\Classes\Run`);
  });

  it("the VLC extension that follows a language change is the sandbox copy, never %APPDATA%\\vlc", () => {
    const sandbox = String.raw`F:\scratch\home\vlc-user`;
    expect(vlcExtensionPath({ APPDATA }, sandbox)).toBe(join(sandbox, "lua", "extensions", "subtitly.lua"));
    expect(vlcExtensionPath({ APPDATA })).toBe(join(APPDATA, "vlc", "lua", "extensions", "subtitly.lua"));
  });
});
