/**
 * Where the foreground window is (VLC's, when a film has just opened in it): used only to put the "Need subtitles?"
 * bubble in that window's corner. Windows only; it asks a hidden PowerShell and gives up quickly, because the bubble
 * works without it (it then goes to the corner of the screen the mouse is on).
 */
import { spawn } from "node:child_process";

export interface ForegroundWindow {
  /** Physical screen pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The program that owns it, lower case without ".exe" ("vlc"). */
  process: string;
}

const SCRIPT = [
  "Add-Type -TypeDefinition @'",
  "using System; using System.Runtime.InteropServices;",
  "public class SubtitlyFg {",
  "  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }",
  '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  "}",
  "'@",
  "[void][SubtitlyFg]::SetProcessDPIAware()",
  "$h = [SubtitlyFg]::GetForegroundWindow()",
  "$r = New-Object SubtitlyFg+R",
  "[void][SubtitlyFg]::GetWindowRect($h, [ref]$r)",
  "$p = [uint32]0",
  "[void][SubtitlyFg]::GetWindowThreadProcessId($h, [ref]$p)",
  "$n = (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName",
  '[Console]::Out.Write("$($r.L) $($r.T) $($r.Rt) $($r.B) $n")',
].join("\n");

/** "100 200 1100 800 vlc" -> a window, or undefined when the text is not that. */
export function parseForeground(text: string): ForegroundWindow | undefined {
  const m = /^\s*(-?\d+) (-?\d+) (-?\d+) (-?\d+) ([\w.-]*)\s*$/.exec(text);
  if (!m) return undefined;
  const [l, t, r, b] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (r - l < 50 || b - t < 50) return undefined;
  return { x: l, y: t, w: r - l, h: b - t, process: (m[5] ?? "").toLowerCase() };
}

export function foregroundWindow(timeoutMs = 4000): Promise<ForegroundWindow | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: ForegroundWindow | undefined): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const out: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      finish(undefined);
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(parseForeground(Buffer.concat(out).toString("utf8"))));
  });
}
