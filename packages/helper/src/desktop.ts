/** Things that touch the desktop: folders, file picker, VLC, external pages. Kept apart so tests and the Electron shell can swap them. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isTestRun } from "./paths.js";

/**
 * In an automated test or a QA run (paths.ts isTestRun) nothing here opens anything on the desktop of the person who
 * uses this PC: no Explorer, no browser, no VLC, no file dialog, and their video folders are not searched. What would
 * have been started is noted instead (testLaunches), whoever called it and whatever they forgot to replace.
 */
const noted: string[] = [];
export const testLaunches = (): readonly string[] => noted;
/** True (and noted) when this launch must not happen. */
export function heldBack(what: string): boolean {
  if (!isTestRun()) return false;
  noted.push(what);
  return true;
}

export interface Desktop {
  openExternal(url: string): void;
  openFolder(file: string): void;
  pickVideoFile(title: string): Promise<string | undefined>;
  playInVlc(video: string, subtitle?: string): boolean;
  resolveDropped(name: string, size: number): Promise<string | undefined>;
  /**
   * Show the "Need subtitles?" bubble for a film that opened in VLC. Only the Electron app can (a frameless, always-on-top
   * window shown without taking the focus); everywhere else this is left out and no bubble is offered.
   */
  showOffer?(offer: { id: string; title: string; hint?: { x: number; y: number; w: number; h: number } }): void;
  /** Close the bubble of this offer (answered, dismissed or expired). */
  hideOffer?(id: string): void;
}

const firstExisting = (paths: (string | undefined)[]): string | undefined => paths.find((p) => !!p && existsSync(p));

export function findVlc(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return firstExisting([
    join(env.ProgramFiles ?? "C:\\Program Files", "VideoLAN", "VLC", "vlc.exe"),
    join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "VideoLAN", "VLC", "vlc.exe"),
  ]);
}

function detached(exe: string, args: string[], verbatim = false): void {
  if (heldBack(`${basename(exe)} ${args.join(" ")}`)) return;
  const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false, windowsVerbatimArguments: verbatim });
  child.on("error", () => undefined);
  child.unref();
}

function openExternal(url: string): void {
  // rundll32 copes with '&' in URLs, unlike `cmd /c start`
  detached("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
}

function openFolder(file: string): void {
  if (existsSync(file)) detached("explorer.exe", [`/select,"${file}"`], true);
  else detached("explorer.exe", [`"${file.replace(/[\\/][^\\/]*$/, "")}"`], true);
}

function pickVideoFile(title: string): Promise<string | undefined> {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$f=New-Object System.Windows.Forms.Form; $f.TopMost=$true; $f.ShowInTaskbar=$false; $f.Opacity=0; $f.StartPosition='CenterScreen'; $f.Show()",
    "$d=New-Object System.Windows.Forms.OpenFileDialog",
    "$d.Title=$env:SUBTITLY_PICKER_TITLE",
    "$d.Filter='Video|*.mp4;*.mkv;*.avi;*.mov;*.m4v;*.webm;*.wmv;*.ts;*.mpg;*.mpeg;*.flv|All files|*.*'",
    "if($d.ShowDialog($f) -eq 'OK'){ [Console]::Out.Write($d.FileName) }",
    "$f.Close()",
  ].join("; ");
  if (heldBack("the file picker")) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-STA", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, SUBTITLY_PICKER_TITLE: title },
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", () => resolve(undefined));
    child.on("close", () => resolve(Buffer.concat(out).toString("utf8").trim() || undefined));
  });
}

function playInVlc(video: string, subtitle?: string): boolean {
  const vlc = findVlc();
  if (!vlc) return false;
  detached(vlc, [video, ...(subtitle ? [`--sub-file=${subtitle}`] : [])]);
  return true;
}

/**
 * A browser drop gives the name and size of a file, never its folder. Look for the same name and size in the
 * places people keep videos. Returns undefined when nothing matches (the window then asks for the picker).
 */
export async function findFileByNameAndSize(name: string, size: number, roots: string[], budgetMs = 4000): Promise<string | undefined> {
  const lower = name.toLowerCase();
  const deadline = Date.now() + budgetMs;
  const queue: { dir: string; depth: number }[] = roots.filter((r) => existsSync(r)).map((dir) => ({ dir, depth: 0 }));
  while (queue.length > 0 && Date.now() < deadline) {
    const { dir, depth } = queue.shift() as { dir: string; depth: number };
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === lower) {
        try {
          if ((await stat(full)).size === size) return full;
        } catch {
          /* gone */
        }
      } else if (e.isDirectory() && depth < 4 && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "$RECYCLE.BIN") {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return undefined;
}

export const realDesktop: Desktop = {
  openExternal,
  openFolder,
  pickVideoFile,
  playInVlc,
  resolveDropped: (name, size) => {
    // (a test never looks through the folders of the person who uses this PC; it names its own with SUBTITLY_TEST_DROP_DIR)
    if (isTestRun()) return process.env.SUBTITLY_TEST_DROP_DIR ? findFileByNameAndSize(name, size, [process.env.SUBTITLY_TEST_DROP_DIR]) : Promise.resolve(undefined);
    const home = homedir();
    return findFileByNameAndSize(name, size, [join(home, "Desktop"), join(home, "Downloads"), join(home, "Videos"), join(home, "Documents"), join(home, "OneDrive", "Desktop"), join(home, "OneDrive", "Videos")]);
  },
};
