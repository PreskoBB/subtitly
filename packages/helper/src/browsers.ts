/**
 * Which web browsers this PC has, which one is the default, and how to open a browser's extensions page: for the
 * wizard's browser step and Settings > Browser extension.
 *
 * Windows: every browser registers itself under Clients\StartMenuInternet (HKCU, HKLM and the 32-bit view) with the
 * command that starts it; the default one is the program behind https (UrlAssociations\https\UserChoiceLatest, or
 * UserChoice on older Windows). Linux: the usual program names on the PATH and `xdg-settings get default-web-browser`.
 *
 * Opening a browser is something the person asks for with a click (the "Open the extensions page" and "Add to
 * Firefox" buttons): it starts that browser with one address, like a shortcut would. Tests never do it outside a
 * throwaway profile.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { heldBack } from "./desktop.js";

export type BrowserId = "chrome" | "edge" | "brave" | "opera" | "operagx" | "vivaldi" | "chromium" | "firefox";

export interface BrowserInfo {
  id: BrowserId;
  name: string;
  /** "chromium": the unpacked install; "firefox": the add-on. */
  family: "chromium" | "firefox";
  /** The program, when known. */
  exe?: string;
  isDefault: boolean;
  /** The page where extensions are loaded (Chromium) or added (Firefox's add-on page is given by the caller). */
  extensionsUrl?: string;
}

const NAMES: Record<BrowserId, string> = {
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
  brave: "Brave",
  opera: "Opera",
  operagx: "Opera GX",
  vivaldi: "Vivaldi",
  chromium: "Chromium",
  firefox: "Firefox",
};

export const EXTENSIONS_URL: Record<Exclude<BrowserId, "firefox">, string> = {
  chrome: "chrome://extensions",
  edge: "edge://extensions",
  brave: "brave://extensions",
  opera: "opera://extensions",
  operagx: "opera://extensions",
  vivaldi: "vivaldi://extensions",
  chromium: "chrome://extensions",
};

/** Order of the list after the default browser. */
const ORDER: BrowserId[] = ["chrome", "edge", "firefox", "brave", "opera", "operagx", "vivaldi", "chromium"];

/** Which browser a registry key name or a program path is. */
export function browserIdOf(keyName: string, exe: string): BrowserId | undefined {
  const k = keyName.toLowerCase();
  const p = exe.toLowerCase().replace(/\//g, "\\");
  const file = basename(p);
  if (file === "firefox.exe" || k.startsWith("firefox")) return "firefox";
  if (file === "msedge.exe" || k === "microsoft edge") return "edge";
  if (file === "brave.exe" || k.includes("brave")) return "brave";
  if (file === "vivaldi.exe" || k.startsWith("vivaldi")) return "vivaldi";
  if (k.includes("opera gx") || p.includes("\\opera gx\\")) return "operagx";
  if (file === "opera.exe" || file === "launcher.exe" ? p.includes("\\opera") : k.startsWith("opera")) return "opera";
  if (file === "chrome.exe" && (k === "google chrome" || p.includes("\\google\\chrome"))) return "chrome";
  if (file === "chrome.exe" || k.includes("chromium")) return "chromium";
  return undefined;
}

/** The default browser from the ProgId behind https (ChromeHTML, MSEdgeHTM, FirefoxURL-..., BraveHTML, OperaStable, ...). */
export function browserIdOfProgId(progId: string): BrowserId | undefined {
  const p = progId.toLowerCase();
  if (p.startsWith("chromehtml")) return "chrome";
  if (p.startsWith("msedgehtm")) return "edge";
  if (p.startsWith("firefoxurl") || p.startsWith("firefoxhtml")) return "firefox";
  if (p.startsWith("bravehtml") || p.startsWith("brave")) return "brave";
  if (p.startsWith("opera gx")) return "operagx";
  if (p.startsWith("opera")) return "opera";
  if (p.startsWith("vivaldi")) return "vivaldi";
  if (p.startsWith("chromium")) return "chromium";
  return undefined;
}

/** The program out of a registry command line ("C:\...\chrome.exe" --single-argument %1 -> C:\...\chrome.exe). */
export function exeOfCommand(command: string): string {
  const c = command.trim();
  if (c.startsWith('"')) return c.slice(1, c.indexOf('"', 1) > 0 ? c.indexOf('"', 1) : undefined);
  const m = /^(.+?\.exe)\b/i.exec(c);
  return m ? m[1]! : c.split(/\s+/)[0] ?? "";
}

/** `reg query <key> /s` output -> [{ key name under StartMenuInternet, program }]. */
export function parseStartMenuInternet(text: string): { keyName: string; exe: string }[] {
  const out: { keyName: string; exe: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /\\StartMenuInternet\\([^\\]+)\\shell\\open\\command\s*$/i.exec(lines[i]!.trim());
    if (!m) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const v = /^\s*\(Default\)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(lines[j]!);
      if (v) {
        out.push({ keyName: m[1]!, exe: exeOfCommand(v[1]!) });
        break;
      }
    }
  }
  return out;
}

const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 8000, encoding: "utf8" }, (_e, stdout) => resolve(String(stdout || "")));
  });

/** Ask the system. `query` is replaceable for tests. */
export interface BrowserProbe {
  platform: NodeJS.Platform;
  query(file: string, args: string[]): Promise<string>;
  exists(path: string): boolean;
}

export const realProbe: BrowserProbe = { platform: process.platform, query: run, exists: existsSync };

export async function detectBrowsers(probe: BrowserProbe = realProbe): Promise<BrowserInfo[]> {
  const found = new Map<BrowserId, BrowserInfo>();
  let def: BrowserId | undefined;
  if (probe.platform === "win32") {
    const roots = ["HKCU\\SOFTWARE\\Clients\\StartMenuInternet", "HKLM\\SOFTWARE\\Clients\\StartMenuInternet", "HKLM\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet"];
    for (const root of roots) {
      for (const { keyName, exe } of parseStartMenuInternet(await probe.query("reg", ["query", root, "/s"]))) {
        const id = browserIdOf(keyName, exe);
        if (!id || found.has(id) || !exe || !probe.exists(exe)) continue;
        found.set(id, { id, name: NAMES[id], family: id === "firefox" ? "firefox" : "chromium", exe, isDefault: false, ...(id !== "firefox" ? { extensionsUrl: EXTENSIONS_URL[id] } : {}) });
      }
    }
    for (const key of ["UserChoiceLatest", "UserChoice"]) {
      const text = await probe.query("reg", ["query", `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\${key}`, "/v", "ProgId"]);
      const m = /ProgId\s+REG_SZ\s+(.+)$/im.exec(text);
      if (m) {
        def = browserIdOfProgId(m[1]!.trim());
        if (def) break;
      }
    }
  } else if (probe.platform === "linux") {
    const programs: [BrowserId, string[]][] = [
      ["chrome", ["google-chrome", "google-chrome-stable"]],
      ["edge", ["microsoft-edge", "microsoft-edge-stable"]],
      ["brave", ["brave-browser", "brave"]],
      ["opera", ["opera"]],
      ["vivaldi", ["vivaldi", "vivaldi-stable"]],
      ["chromium", ["chromium", "chromium-browser"]],
      ["firefox", ["firefox"]],
    ];
    for (const [id, names] of programs) {
      for (const n of names) {
        const path = (await probe.query("sh", ["-c", `command -v ${n}`])).trim();
        if (path && probe.exists(path)) {
          found.set(id, { id, name: NAMES[id], family: id === "firefox" ? "firefox" : "chromium", exe: path, isDefault: false, ...(id !== "firefox" ? { extensionsUrl: EXTENSIONS_URL[id] } : {}) });
          break;
        }
      }
    }
    const d = (await probe.query("xdg-settings", ["get", "default-web-browser"])).trim().toLowerCase();
    def = d.includes("firefox") ? "firefox" : d.includes("edge") ? "edge" : d.includes("brave") ? "brave" : d.includes("vivaldi") ? "vivaldi" : d.includes("opera") ? "opera" : d.includes("chromium") ? "chromium" : d.includes("chrome") ? "chrome" : undefined;
  }
  const list = [...found.values()];
  for (const b of list) b.isDefault = b.id === def;
  return list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
}

/**
 * Start a browser with one address (its extensions page, or the add-on's page for Firefox). Only on the person's click.
 * Opera is started through its launcher when the registered program is opera.exe next to one (that is what its
 * shortcuts do); every browser takes an address as its argument.
 */
export function openInBrowser(b: Pick<BrowserInfo, "exe" | "id">, url: string, spawnImpl: typeof spawn = spawn): boolean {
  if (!b.exe || !existsSync(b.exe)) return false;
  // (a test that hands in its own spawn is testing this function; the real spawn never runs in a test: desktop.ts)
  if (spawnImpl === spawn && heldBack(`${basename(b.exe)} ${url}`)) return true;
  let exe = b.exe;
  if ((b.id === "opera" || b.id === "operagx") && basename(exe).toLowerCase() === "opera.exe" && existsSync(join(dirname(exe), "launcher.exe"))) exe = join(dirname(exe), "launcher.exe");
  try {
    const child = spawnImpl(exe, [url], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
