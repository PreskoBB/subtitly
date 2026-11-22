// Shared pieces of the installer tests that change the real per-user state of Windows (install, upgrade, update,
// uninstall): upgrade-test.mjs and update-e2e.mjs. They run on a disposable machine only, the GitHub Actions Windows
// runner, and refuse to run anywhere else (they write HKCU, %APPDATA% and %LOCALAPPDATA%\Programs).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join, relative } from "node:path";

export const problems = [];
export function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) problems.push(what);
  return ok;
}
export function finish(title) {
  console.log(problems.length ? `\n${problems.length} FAILED:\n- ${problems.join("\n- ")}` : `\nALL ${title} CHECKS PASSED`);
  process.exit(problems.length ? 1 : 0);
}

/** Only on a throwaway machine: GitHub Actions, or an explicit SUBTITLY_DISPOSABLE_MACHINE=1 on a VM. */
export function requireDisposableMachine(what) {
  if (process.platform !== "win32") throw new Error(`${what}: Windows only`);
  const ci = process.env.GITHUB_ACTIONS === "true" && process.env.CI === "true";
  if (!ci && process.env.SUBTITLY_DISPOSABLE_MACHINE !== "1") {
    throw new Error(`${what} installs, upgrades and uninstalls Subtitly for the CURRENT Windows user and rewrites its registry keys: it only runs on GitHub Actions (or with SUBTITLY_DISPOSABLE_MACHINE=1 on a throwaway VM)`);
  }
}

export function run(file, args, opts = {}) {
  return new Promise((done) => {
    const p = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "";
    p.stdout?.on("data", (b) => (out += b));
    p.stderr?.on("data", (b) => (out += b));
    p.on("error", (e) => done({ code: -1, out: String(e) }));
    p.on("exit", (code) => done({ code, out }));
  });
}

/** A program that keeps running (the app): hidden, its output to the console with a prefix. */
export function start(file, args, env, tag) {
  const p = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env, detached: false });
  const pre = (b) => String(b).split(/\r?\n/).filter(Boolean).forEach((l) => console.log(`  [${tag}] ${l.slice(0, 300)}`));
  p.stdout.on("data", pre);
  p.stderr.on("data", pre);
  return p;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(what, fn, timeoutMs = 60_000, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

export const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

export const reg = async (...a) => (await run("reg.exe", a)).out;

/** A registry value's data, or undefined. `name` undefined = the default value. */
export async function regValue(key, name) {
  const r = await run("reg.exe", name === undefined ? ["query", key, "/ve"] : ["query", key, "/v", name]);
  if (r.code !== 0) return undefined;
  const line = r.out.split(/\r?\n/).find((l) => /\sREG_\w+\s/.test(l));
  return line ? line.replace(/^\s*\S.*?\s+REG_\w+\s+/, "").trim() : undefined;
}

/** Every uninstall entry of this user whose display name is Subtitly: [{ key, DisplayName, DisplayVersion, InstallLocation, UninstallString }]. */
export async function uninstallEntries() {
  const root = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
  const out = await reg("query", root);
  const keys = out.split(/\r?\n/).filter((l) => l.startsWith("HKEY_"));
  const found = [];
  for (const key of keys) {
    const name = await regValue(key, "DisplayName");
    if (name && /subtitly/i.test(name)) {
      found.push({ key, DisplayName: name, DisplayVersion: await regValue(key, "DisplayVersion"), UninstallString: await regValue(key, "UninstallString"), QuietUninstallString: await regValue(key, "QuietUninstallString") });
    }
  }
  return found;
}

export const VIDEO_EXTENSIONS = [".mp4", ".mkv", ".avi", ".mov", ".m4v", ".webm", ".wmv", ".ts"];
export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const verbKey = (ext) => `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\Subtitly`;

/** What points at the program: the start-with-Windows value and the right-click command and icon of every video type. */
export async function entriesPointingAtApp() {
  const verbs = {};
  for (const ext of VIDEO_EXTENSIONS) verbs[ext] = { command: await regValue(`${verbKey(ext)}\\command`), icon: await regValue(verbKey(ext), "Icon") };
  return { run: await regValue(RUN_KEY, "Subtitly"), verbs };
}

export async function shortcutTarget(lnk) {
  if (!existsSync(lnk)) return undefined;
  const ps = `(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}').TargetPath`;
  return (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps])).out.trim();
}
export const startMenuLink = () => join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Subtitly.lnk");

/** Files of a folder with their sha1 (relative paths), skipping what changes by itself (logs, Electron's caches). */
export function treeHashes(dir, skip = /^(electron|cache|work)([\\/]|$)|\.log$|^port$|\.tmp$/i) {
  const rows = {};
  if (!existsSync(dir)) return rows;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const rel = relative(dir, p);
      if (skip.test(rel)) continue;
      if (e.isDirectory()) walk(p);
      else rows[rel] = createHash("sha1").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return rows;
}

export const fileSize = (p) => (existsSync(p) ? statSync(p).size : 0);

/** The app's local API with its token (the token file lives in the data folder). */
export function api(port, home) {
  const token = () => readFileSync(join(home, "token"), "utf8").trim();
  return async (path, method = "GET", body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "X-Subtitly-Token": token(), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  };
}

export async function ping(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(3000) });
    return r.ok ? await r.json() : undefined;
  } catch {
    return undefined;
  }
}

export async function processesUnder(folder) {
  const ps = `Get-CimInstance Win32_Process | ? { $_.Path -and $_.Path.StartsWith('${folder.replace(/'/g, "''")}', 'CurrentCultureIgnoreCase') } | % { $_.ProcessId }`;
  return (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps])).out.split(/\s+/).filter(Boolean);
}
