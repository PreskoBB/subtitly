/**
 * First-run setup, done by the app itself (no separate installer script). Three things touch the system, each
 * one switchable on and off again from Settings, and each reversible:
 *   rightClick  Explorer's right-click entry "Make subtitles with Subtitly" on video files
 *               (HKCU\Software\Classes\SystemFileAssociations\<ext>\shell\Subtitly; Windows 11 shows it under
 *               "Show more options")
 *   vlc         VLC's View menu entry + the interface script that loads finished subtitles into the running film;
 *               vlcrc is backed up before it is edited and put back on undo
 *   startup     start with Windows, hidden in the tray (HKCU\...\Run)
 * Everything is per user: no administrator rights. Registry and folders are injectable so tests use a sandbox.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "@subtitly/core/node";
import { ht, type Locale } from "./i18n.js";
import { syncVlcExtension } from "./vlc-extension.js";
import { findVlc } from "./desktop.js";

export type SetupItem = "rightClick" | "vlc" | "startup";
export const SETUP_ITEMS: readonly SetupItem[] = ["rightClick", "vlc", "startup"];
export const isSetupItem = (v: unknown): v is SetupItem => v === "rightClick" || v === "vlc" || v === "startup";

export const VIDEO_EXTENSIONS = [".mp4", ".mkv", ".avi", ".mov", ".m4v", ".webm", ".wmv", ".ts"] as const;
export const SHELL_VERB = "Subtitly";

/** How to start this app: the packaged exe, or electron.exe plus the app folder in development. */
export interface LaunchCommand {
  file: string;
  args: string[];
}

export interface RegResult {
  code: number;
  out: string;
}

export interface SetupContext {
  /** %APPDATA%\Subtitly */
  home: string;
  launch: LaunchCommand;
  /** %APPDATA%\vlc */
  vlcUserDir: string;
  /** Folder holding subtitly.lua, subtitly_intf.lua, subtitly_shared.lua. */
  vlcSourceDir: string;
  regRoot: string;
  runKey: string;
  token: string;
  port: number;
  locale: () => Locale;
  /** What the person chose: VLC prefers this subtitle language (from Settings, never fixed in code); larger text is optional. */
  vlcPrefs?: () => VlcPrefs;
  platform?: NodeJS.Platform;
  reg?: (args: string[]) => Promise<RegResult>;
  isProcessRunning?: (exeName: string) => Promise<boolean>;
}

export interface VlcPrefs {
  /** ISO 639-1 code: the app's "subtitle language" setting. */
  subLanguage?: string;
  /** "Bigger subtitles in VLC": a readability option. */
  bigText?: boolean;
}

/** What VLC is asked to do, from the person's settings: the subtitle language only when "VLC uses your subtitle language" is on. */
export function vlcPrefsOf(s: { subtitleLang: string; vlcUseLang: boolean; vlcBigText: boolean }): VlcPrefs {
  return { ...(s.vlcUseLang ? { subLanguage: s.subtitleLang } : {}), bigText: s.vlcBigText };
}

/** VLC's relative font size: the number is a divisor of the video height, so a smaller number means bigger text (16 = normal). */
export const VLC_BIG_TEXT_SIZE = 12;

export const DEFAULT_REG_ROOT = "HKCU\\Software\\Classes";
export const DEFAULT_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

const q = (s: string): string => `"${s}"`;

export function commandLine(launch: LaunchCommand, extra: string[] = []): string {
  return [q(launch.file), ...launch.args.map(q), ...extra].join(" ");
}

export const shellKey = (root: string, ext: string): string => `${root}\\SystemFileAssociations\\${ext}\\shell\\${SHELL_VERB}`;

async function defaultReg(args: string[]): Promise<RegResult> {
  const r = await run("reg.exe", args, { binaryStdout: true });
  return { code: r.code, out: r.stdout.toString("utf8") };
}

async function defaultIsRunning(exeName: string): Promise<boolean> {
  const r = await run("tasklist.exe", ["/FI", `IMAGENAME eq ${exeName}`, "/NH"], { binaryStdout: true });
  return r.stdout.toString("utf8").toLowerCase().includes(exeName.toLowerCase());
}

// ------------------------------------------------------------------ vlcrc (pure, tested)

export interface VlcOriginals {
  originalExtraintf: string;
  originalLuaIntf: string;
  originalSubLanguage: string;
  originalFontSize: string;
}

export interface VlcrcEdit extends VlcOriginals {
  text: string;
}

const lineRe = (key: string): RegExp => new RegExp(`^#?[ \\t]*${key.replace(/[-]/g, "\\-")}=[^\\r\\n]*`, "m");

/**
 * Turn on the Lua interface script (extraintf=luaintf, appended to an existing list; lua-intf=subtitly) and apply the
 * person's VLC preferences: the preferred subtitle language and, when asked for, bigger subtitles. An option that is
 * not wanted any more goes back to the line VLC had. The lines replaced are returned so an undo can restore them.
 */
export function editVlcrc(text: string, previous?: Partial<VlcOriginals>, prefs: VlcPrefs = {}): VlcrcEdit {
  const keep = (key: string, given: string | undefined): string => given ?? lineRe(key).exec(text)?.[0] ?? "";
  const originals: VlcOriginals = {
    originalExtraintf: keep("extraintf", previous?.originalExtraintf),
    originalLuaIntf: keep("lua-intf", previous?.originalLuaIntf),
    originalSubLanguage: keep("sub-language", previous?.originalSubLanguage),
    originalFontSize: keep("freetype-rel-fontsize", previous?.originalFontSize),
  };
  let out = text;
  const set = (key: string, value: string | undefined, original: string): void => {
    const re = lineRe(key);
    if (!re.test(out)) return;
    if (value !== undefined) out = out.replace(re, () => `${key}=${value}`);
    else if (original) out = out.replace(re, () => original);
  };
  let extraValue = "luaintf";
  const cur = /^extraintf=([^\r\n]*)/m.exec(text);
  if (cur && (cur[1] ?? "").trim() !== "") {
    const parts = (cur[1] as string).trim().split(":").filter(Boolean);
    extraValue = (parts.includes("luaintf") ? parts : [...parts, "luaintf"]).join(":");
  }
  set("extraintf", extraValue, originals.originalExtraintf);
  set("lua-intf", "subtitly", originals.originalLuaIntf);
  set("sub-language", prefs.subLanguage && /^[a-z]{2,3}$/i.test(prefs.subLanguage) ? prefs.subLanguage.toLowerCase() : undefined, originals.originalSubLanguage);
  set("freetype-rel-fontsize", prefs.bigText ? String(VLC_BIG_TEXT_SIZE) : undefined, originals.originalFontSize);
  return { text: out, ...originals };
}

/** Put back only the lines we changed (used when VLC rewrote the file after the setup). */
export function revertVlcrc(text: string, original: Partial<VlcOriginals>): string {
  return text
    .replace(/^lua-intf=subtitly(?=[ \t]*\r?$)/m, () => original.originalLuaIntf || "#lua-intf=dummy")
    .replace(/^extraintf=[^\r\n]*/m, () => original.originalExtraintf || "#extraintf=")
    .replace(/^sub-language=[^\r\n]*/m, () => original.originalSubLanguage || "#sub-language=")
    .replace(/^freetype-rel-fontsize=[^\r\n]*/m, () => original.originalFontSize || "#freetype-rel-fontsize=16");
}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

async function readText(path: string): Promise<{ text: string; bom: boolean; bytes: Buffer }> {
  const bytes = await readFile(path);
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { text: bytes.subarray(bom ? 3 : 0).toString("utf8"), bom, bytes };
}

const writeText = (path: string, text: string, bom: boolean): Promise<void> => writeFile(path, Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(text, "utf8")]));

// ------------------------------------------------------------------ manager

interface Manifest {
  vlcrc?: ({ path: string; backup: string; hashAfter: string } & Partial<VlcOriginals>) | undefined;
}

export interface ApplyResult {
  /** Things worth telling the person (e.g. "close VLC and start it again"). */
  warnings: ("vlc-running" | "vlc-not-found")[];
}

export class SetupManager {
  private readonly platform: NodeJS.Platform;
  private readonly reg: (args: string[]) => Promise<RegResult>;

  constructor(private readonly c: SetupContext) {
    this.platform = c.platform ?? process.platform;
    this.reg = c.reg ?? defaultReg;
  }

  /** The system pieces only exist on Windows; on Linux the items are not offered. */
  get supported(): boolean {
    return this.platform === "win32" || !!this.c.reg;
  }

  private get manifestFile(): string {
    return join(this.c.home, "setup.json");
  }
  private get extFile(): string {
    return join(this.c.vlcUserDir, "lua", "extensions", "subtitly.lua");
  }
  private get intfFile(): string {
    return join(this.c.vlcUserDir, "lua", "intf", "subtitly.lua");
  }
  private get sharedFile(): string {
    return join(this.c.home, "vlc", "subtitly_shared.lua");
  }
  private get startupCommand(): string {
    return commandLine(this.c.launch, ["--background"]);
  }

  private async manifest(): Promise<Manifest> {
    try {
      return JSON.parse(await readFile(this.manifestFile, "utf8")) as Manifest;
    } catch {
      return {};
    }
  }
  private async saveManifest(m: Manifest): Promise<void> {
    await mkdir(this.c.home, { recursive: true });
    await writeFile(this.manifestFile, JSON.stringify(m, null, 2), "utf8");
  }

  async status(): Promise<Record<SetupItem, boolean>> {
    if (!this.supported) return { rightClick: false, vlc: false, startup: false };
    const rc = await this.reg(["query", `${shellKey(this.c.regRoot, ".mp4")}\\command`, "/ve"]).catch(() => ({ code: 1, out: "" }));
    const st = await this.reg(["query", this.c.runKey, "/v", SHELL_VERB]).catch(() => ({ code: 1, out: "" }));
    return { rightClick: rc.code === 0, vlc: existsSync(this.extFile) && existsSync(this.intfFile), startup: st.code === 0 };
  }

  async apply(item: SetupItem): Promise<ApplyResult> {
    if (!this.supported) return { warnings: [] };
    if (item === "rightClick") await this.applyRightClick();
    else if (item === "startup") await this.reg(["add", this.c.runKey, "/v", SHELL_VERB, "/t", "REG_SZ", "/d", this.startupCommand, "/f"]);
    else return this.applyVlc();
    return { warnings: [] };
  }

  async undo(item: SetupItem): Promise<void> {
    if (!this.supported) return;
    if (item === "rightClick") for (const ext of VIDEO_EXTENSIONS) await this.reg(["delete", shellKey(this.c.regRoot, ext), "/f"]).catch(() => undefined);
    else if (item === "startup") await this.reg(["delete", this.c.runKey, "/v", SHELL_VERB, "/f"]).catch(() => undefined);
    else await this.undoVlc();
  }

  /** After an update or a move the exe path changes: rewrite the commands of the pieces that are on. */
  async refresh(): Promise<void> {
    const s = await this.status();
    if (s.rightClick) await this.applyRightClick();
    if (s.startup) await this.apply("startup");
    if (s.vlc) await this.applyVlc();
  }

  /** VLC is on this computer: installed in Program Files, or its settings folder exists (it ran once; a portable VLC too). */
  vlcFound(): boolean {
    return existsSync(this.c.vlcUserDir) || (this.platform === "win32" && !this.c.reg && !!findVlc());
  }

  /** The subtitle language or the text size changed: write the new preferences into VLC's settings (when the VLC part is on). */
  async reapplyVlc(): Promise<ApplyResult> {
    if (!this.supported || !existsSync(this.extFile)) return { warnings: [] };
    return this.applyVlc();
  }

  /** Re-label the right-click entry for the interface language (only when it is on). */
  async relabel(locale: Locale): Promise<void> {
    if (!this.supported) return;
    const label = ht("shell.entry", undefined, locale);
    for (const ext of VIDEO_EXTENSIONS) {
      const key = shellKey(this.c.regRoot, ext);
      if ((await this.reg(["query", key]).catch(() => ({ code: 1, out: "" }))).code === 0) await this.reg(["add", key, "/ve", "/d", label, "/f"]).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- pieces

  private async applyRightClick(): Promise<void> {
    const label = ht("shell.entry", undefined, this.c.locale());
    const command = commandLine(this.c.launch, ["--make-subtitles", '"%1"']);
    for (const ext of VIDEO_EXTENSIONS) {
      const key = shellKey(this.c.regRoot, ext);
      await this.reg(["add", key, "/ve", "/d", label, "/f"]);
      await this.reg(["add", key, "/v", "Icon", "/t", "REG_SZ", "/d", this.c.launch.file, "/f"]);
      await this.reg(["add", `${key}\\command`, "/ve", "/d", command, "/f"]);
    }
  }

  private async applyVlc(): Promise<ApplyResult> {
    const warnings: ApplyResult["warnings"] = [];
    if (!existsSync(this.c.vlcUserDir)) warnings.push("vlc-not-found");
    await mkdir(join(this.c.vlcUserDir, "lua", "extensions"), { recursive: true });
    await mkdir(join(this.c.vlcUserDir, "lua", "intf"), { recursive: true });
    await mkdir(join(this.c.home, "vlc"), { recursive: true });
    await copyFile(join(this.c.vlcSourceDir, "subtitly.lua"), this.extFile);
    await copyFile(join(this.c.vlcSourceDir, "subtitly_intf.lua"), this.intfFile);
    await copyFile(join(this.c.vlcSourceDir, "subtitly_shared.lua"), this.sharedFile);
    await syncVlcExtension(this.extFile, { token: this.c.token, port: this.c.port, locale: this.c.locale() });
    // how the interface script starts the app when VLC is opened first (one line: the full command)
    await writeFile(join(this.c.home, "launch.txt"), commandLine(this.c.launch, ["--background"]), "utf8");

    const rc = join(this.c.vlcUserDir, "vlcrc");
    if (existsSync(rc)) {
      if (await (this.c.isProcessRunning ?? defaultIsRunning)("vlc.exe").catch(() => false)) warnings.push("vlc-running");
      const manifest = await this.manifest();
      const { text, bom, bytes } = await readText(rc);
      const backup = `${rc}.subtitly-backup`;
      if (!existsSync(backup)) await writeFile(backup, bytes);
      const prev = manifest.vlcrc?.path === rc ? manifest.vlcrc : undefined;
      const edit = editVlcrc(text, prev, this.c.vlcPrefs?.() ?? {});
      if (edit.text !== text) await writeText(rc, edit.text, bom);
      manifest.vlcrc = {
        path: rc,
        backup,
        hashAfter: sha256(await readFile(rc)),
        originalExtraintf: edit.originalExtraintf,
        originalLuaIntf: edit.originalLuaIntf,
        originalSubLanguage: edit.originalSubLanguage,
        originalFontSize: edit.originalFontSize,
      };
      await this.saveManifest(manifest);
    }
    return { warnings };
  }

  private async undoVlc(): Promise<void> {
    const manifest = await this.manifest();
    const v = manifest.vlcrc;
    if (v && existsSync(v.path)) {
      const current = await readFile(v.path);
      if (sha256(current) === v.hashAfter && existsSync(v.backup)) {
        await copyFile(v.backup, v.path);
      } else {
        // VLC rewrote the file meanwhile: put back only our two lines
        const { text, bom } = await readText(v.path);
        await writeText(v.path, revertVlcrc(text, v), bom);
      }
      await rm(v.backup, { force: true });
    }
    delete manifest.vlcrc;
    await this.saveManifest(manifest);
    for (const f of [this.extFile, this.intfFile, this.sharedFile, join(this.c.home, "launch.txt")]) await rm(f, { force: true });
  }
}

