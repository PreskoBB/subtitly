/**
 * What Windows will do with a click on a window, asked from Windows itself (the tests' windows are hidden, so no real
 * click can land on them): its extended style, and its answer to WM_MOUSEACTIVATE, the question Windows asks a window
 * when a click lands on it while it is not active. A Chromium window that may not be activated answers
 * MA_NOACTIVATEANDEAT: the click is dropped (the 0.2.5 card). PowerShell does the asking; it opens no window.
 */
import { execFileSync } from "node:child_process";

export const MA_ACTIVATE = 1;
export const MA_NOACTIVATEANDEAT = 4;

export interface ClickFacts {
  exStyle: number;
  /** WS_EX_NOACTIVATE: the window is never activated */
  noActivate: boolean;
  /** WS_EX_TRANSPARENT: clicks go through to the window under it */
  transparent: boolean;
  /** WS_EX_TOOLWINDOW: no taskbar button, no Alt+Tab entry */
  toolWindow: boolean;
  mouseActivate: number;
}

export function askWindow(hwnd: string): ClickFacts {
  if (!/^\d+$/.test(hwnd)) throw new Error(`not a window handle: ${hwnd}`);
  const ps = `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetWindowLongPtr(System.IntPtr h, int i); [DllImport("user32.dll")] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);'; $h = [System.IntPtr]::new([long]${hwnd}); $ex = [W.U]::GetWindowLongPtr($h, -20).ToInt64(); $ma = [W.U]::SendMessage($h, 0x21, $h, [System.IntPtr]::new(0x02010001)).ToInt64(); "$ex $ma"`;
  const [ex = 0, ma = 0] = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true }).trim().split(/\s+/).map(Number);
  return { exStyle: ex, noActivate: (ex & 0x08000000) !== 0, transparent: (ex & 0x20) !== 0, toolWindow: (ex & 0x80) !== 0, mouseActivate: ma };
}
