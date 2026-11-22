import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SetupManager, commandLine, editVlcrc, revertVlcrc, shellKey, vlcPrefsOf } from "../src/setup.js";

const VLCRC = ["###", "# vlc 3.0.21", "###", "", "[lua]", "", "# Lua interface (string)", "#lua-intf=dummy", "", "[core]", "", "# Extra interface modules (string)", "#extraintf=", "", "# other", "#sub-autodetect-fuzzy=3", ""].join("\n");

describe("vlcrc editing", () => {
  it("turns on the Lua interface script and remembers the lines it replaced", () => {
    const e = editVlcrc(VLCRC);
    expect(e.text).toContain("\nlua-intf=subtitly\n");
    expect(e.text).toContain("\nextraintf=luaintf\n");
    expect(e.text).not.toContain("#extraintf=");
    expect(e.originalExtraintf).toBe("#extraintf=");
    expect(e.originalLuaIntf).toBe("#lua-intf=dummy");
    // everything else is untouched
    expect(e.text.replace("lua-intf=subtitly", "#lua-intf=dummy").replace("extraintf=luaintf", "#extraintf=")).toBe(VLCRC);
  });

  it("appends luaintf to an interface list the user already has, once", () => {
    const e = editVlcrc("extraintf=http:cli\nlua-intf=dummy\n");
    expect(e.text).toBe("extraintf=http:cli:luaintf\nlua-intf=subtitly\n");
    expect(editVlcrc(e.text, e).text).toBe(e.text);
    expect(editVlcrc("extraintf=luaintf:http\n").text).toBe("extraintf=luaintf:http\n");
  });

  it("running it again keeps the true originals, not its own lines", () => {
    const first = editVlcrc(VLCRC);
    const second = editVlcrc(first.text, first);
    expect(second.originalExtraintf).toBe("#extraintf=");
    expect(second.originalLuaIntf).toBe("#lua-intf=dummy");
    expect(second.text).toBe(first.text);
  });

  it("reverting puts back only our two lines and keeps other changes VLC made", () => {
    const e = editVlcrc(VLCRC);
    const touched = `${e.text}# touched by vlc\n`;
    expect(revertVlcrc(touched, e)).toBe(`${VLCRC}# touched by vlc\n`);
  });

  it("keeps CRLF files CRLF", () => {
    const crlf = VLCRC.replace(/\n/g, "\r\n");
    const e = editVlcrc(crlf);
    expect(e.text).toContain("lua-intf=subtitly\r\n");
    expect(e.text).not.toMatch(/[^\r]\n/);
  });
});

describe("vlcrc preferences: subtitle language and bigger text", () => {
  const RC = ["[core]", "", "# Subtitle language (string)", "#sub-language=", "", "[freetype]", "", "# Relative font size (integer)", "#freetype-rel-fontsize=16", "", "[lua]", "#lua-intf=dummy", "#extraintf=", ""].join("\n");

  it("sets VLC's preferred subtitle language from the app's setting, whatever it is", () => {
    for (const lang of ["bg", "de", "fr"]) {
      const e = editVlcrc(RC, undefined, { subLanguage: lang });
      expect(e.text).toContain(`\nsub-language=${lang}\n`);
      expect(e.originalSubLanguage).toBe("#sub-language=");
    }
  });

  it("changing the language later replaces our line and still remembers VLC's own original", () => {
    const first = editVlcrc(RC, undefined, { subLanguage: "bg" });
    const second = editVlcrc(first.text, first, { subLanguage: "de" });
    expect(second.text).toContain("\nsub-language=de\n");
    expect(second.text).not.toContain("sub-language=bg");
    expect(second.originalSubLanguage).toBe("#sub-language=");
  });

  it("bigger text is off by default and changes only freetype-rel-fontsize when on", () => {
    expect(editVlcrc(RC, undefined, { subLanguage: "bg" }).text).toContain("#freetype-rel-fontsize=16");
    const big = editVlcrc(RC, undefined, { subLanguage: "bg", bigText: true });
    expect(big.text).toContain("\nfreetype-rel-fontsize=12\n");
    expect(big.originalFontSize).toBe("#freetype-rel-fontsize=16");
    // switched off again: VLC's line comes back
    const off = editVlcrc(big.text, big, { subLanguage: "bg", bigText: false });
    expect(off.text).toContain("#freetype-rel-fontsize=16");
    expect(off.text).not.toContain("\nfreetype-rel-fontsize=12");
  });

  it("an unusable language code is never written", () => {
    expect(editVlcrc(RC, undefined, { subLanguage: "../x" }).text).toContain("#sub-language=");
  });

  it("'VLC uses your subtitle language' off writes no language and gives VLC's own line back; on follows the setting", () => {
    const on = editVlcrc(RC, undefined, vlcPrefsOf({ subtitleLang: "fr", vlcUseLang: true, vlcBigText: false }));
    expect(on.text).toMatch(/^sub-language=fr$/m);
    const off = editVlcrc(on.text, on, vlcPrefsOf({ subtitleLang: "fr", vlcUseLang: false, vlcBigText: true }));
    expect(off.text).toMatch(/^#sub-language=$/m);
    expect(off.text).toMatch(/^freetype-rel-fontsize=12$/m);
    expect(vlcPrefsOf({ subtitleLang: "de", vlcUseLang: false, vlcBigText: false })).toEqual({ bigText: false });
  });

  it("reverting puts every changed line back", () => {
    const e = editVlcrc(RC, undefined, { subLanguage: "bg", bigText: true });
    expect(revertVlcrc(e.text, e)).toBe(RC);
  });
});

describe("command lines", () => {
  it("quotes the exe and its arguments, and the film placeholder", () => {
    expect(commandLine({ file: "C:\\Program Files\\Subtitly\\Subtitly.exe", args: [] }, ["--make-subtitles", '"%1"'])).toBe('"C:\\Program Files\\Subtitly\\Subtitly.exe" --make-subtitles "%1"');
    expect(commandLine({ file: "C:\\e\\electron.exe", args: ["F:\\app dir"] }, ["--background"])).toBe('"C:\\e\\electron.exe" "F:\\app dir" --background');
  });
});

/** The real thing against a sandbox registry key and a copy of VLC's folder, on Windows only. */
describe.runIf(process.platform === "win32")("setup against a sandbox registry", () => {
  const ROOT = "HKCU\\Software\\SubtitlyTest\\Classes";
  const RUN = "HKCU\\Software\\SubtitlyTest\\Run";

  async function sandbox(): Promise<{ dir: string; mgr: SetupManager; rc: string; vlcDir: string; home: string }> {
    const dir = await mkdtemp(join(tmpdir(), "subtitly-setup-"));
    const src = join(dir, "src");
    await mkdir(src);
    for (const f of ["subtitly.lua", "subtitly_intf.lua", "subtitly_shared.lua"]) await copyFile(join(__dirname, "..", "..", "vlc", f), join(src, f));
    const vlcDir = join(dir, "vlc");
    await mkdir(vlcDir);
    const rc = join(vlcDir, "vlcrc");
    await writeFile(rc, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(VLCRC, "utf8")]));
    const home = join(dir, "home");
    const mgr = new SetupManager({
      home,
      launch: { file: "C:\\Program Files\\Subtitly\\Subtitly.exe", args: [] },
      vlcUserDir: vlcDir,
      vlcSourceDir: src,
      regRoot: ROOT,
      runKey: RUN,
      token: "ab".repeat(32),
      port: 47123,
      locale: () => "en",
      isProcessRunning: async () => false,
    });
    return { dir, mgr, rc, vlcDir, home };
  }
  const cleanReg = async (): Promise<void> => {
    const { run } = await import("@subtitly/core/node");
    await run("reg.exe", ["delete", "HKCU\\Software\\SubtitlyTest", "/f"]);
  };

  it("right-click and start-with-Windows are written to the registry and removed again", async () => {
    const { dir, mgr } = await sandbox();
    try {
      expect(await mgr.status()).toEqual({ rightClick: false, vlc: false, startup: false });
      await mgr.apply("rightClick");
      await mgr.apply("startup");
      expect(await mgr.status()).toMatchObject({ rightClick: true, startup: true });
      const { run } = await import("@subtitly/core/node");
      const q = await run("reg.exe", ["query", `${shellKey(ROOT, ".mkv")}\\command`, "/ve"], { binaryStdout: true });
      expect(q.stdout.toString("utf8")).toContain('"C:\\Program Files\\Subtitly\\Subtitly.exe" --make-subtitles "%1"');
      const label = await run("reg.exe", ["query", shellKey(ROOT, ".mp4"), "/ve"], { binaryStdout: true });
      expect(label.stdout.toString("utf8")).toContain("Make subtitles with Subtitly");
      await mgr.relabel("bg");
      const bg = await run("reg.exe", ["query", shellKey(ROOT, ".mp4"), "/ve"], { binaryStdout: true });
      // reg.exe prints in the console code page, so Cyrillic shows as '?': check the shape of "Направи субтитри със Subtitly"
      expect(bg.stdout.toString("utf8")).toMatch(/REG_SZ\s+[?Ѐ-ӿ]{7} [?Ѐ-ӿ]{8} [?Ѐ-ӿ]{3} Subtitly/);
      expect(bg.stdout.toString("utf8")).not.toContain("Make subtitles");
      await mgr.undo("rightClick");
      await mgr.undo("startup");
      expect(await mgr.status()).toMatchObject({ rightClick: false, startup: false });
    } finally {
      await cleanReg();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("VLC: files copied, token written, vlcrc edited with a backup, and restored byte for byte on undo", async () => {
    const { dir, mgr, rc, vlcDir, home } = await sandbox();
    try {
      const before = await readFile(rc);
      const r = await mgr.apply("vlc");
      expect(r.warnings).toEqual([]);
      expect(await mgr.status()).toMatchObject({ vlc: true });
      expect(await readFile(join(vlcDir, "lua", "extensions", "subtitly.lua"), "utf8")).toContain(`local TOKEN = "${"ab".repeat(32)}" -- @token`);
      expect(await readFile(join(home, "launch.txt"), "utf8")).toBe('"C:\\Program Files\\Subtitly\\Subtitly.exe" --background');
      const edited = await readFile(rc);
      expect(edited.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf])); // the BOM survived
      expect(edited.toString("utf8")).toContain("lua-intf=subtitly");
      expect(await readFile(`${rc}.subtitly-backup`)).toEqual(before);
      // applying twice must not turn the backup or the recorded originals into our own edit
      await mgr.apply("vlc");
      expect(await readFile(`${rc}.subtitly-backup`)).toEqual(before);
      await mgr.undo("vlc");
      expect(await readFile(rc)).toEqual(before);
      expect(await mgr.status()).toMatchObject({ vlc: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("VLC: when VLC rewrote vlcrc in the meantime, undo puts back only our two lines", async () => {
    const { dir, mgr, rc } = await sandbox();
    try {
      await mgr.apply("vlc");
      const cur = await readFile(rc);
      await writeFile(rc, Buffer.concat([cur, Buffer.from("# VLC added this\n")]));
      await mgr.undo("vlc");
      const after = (await readFile(rc)).subarray(3).toString("utf8");
      expect(after).toBe(`${VLCRC}# VLC added this\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns when VLC is running, and when it was never started (no folder yet)", async () => {
    const { dir, mgr } = await sandbox();
    try {
      const running = new SetupManager({ ...(mgr as unknown as { c: ConstructorParameters<typeof SetupManager>[0] }).c, isProcessRunning: async () => true });
      expect((await running.apply("vlc")).warnings).toContain("vlc-running");
      await running.undo("vlc");
      const none = new SetupManager({ ...(mgr as unknown as { c: ConstructorParameters<typeof SetupManager>[0] }).c, vlcUserDir: join(dir, "no-vlc-yet") });
      expect((await none.apply("vlc")).warnings).toContain("vlc-not-found");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("knows whether VLC is on the PC (its settings folder exists), so the setup can start with the VLC item off", async () => {
    const { dir, mgr } = await sandbox();
    try {
      const c = (mgr as unknown as { c: ConstructorParameters<typeof SetupManager>[0] }).c;
      expect(new SetupManager(c).vlcFound()).toBe(true);
      // (platform linux: only the folder counts, whatever VLC this test machine has installed)
      expect(new SetupManager({ ...c, vlcUserDir: join(dir, "no-vlc-here"), platform: "linux" }).vlcFound()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
