import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface RunOptions {
  /** Called for every stderr line as it arrives (ffmpeg filter logs, errors). */
  onStderrLine?: (line: string) => void;
  /** Called for every stdout line (use with `-progress pipe:1`). Ignored when `binaryStdout` is set. */
  onStdoutLine?: (line: string) => void;
  /** Collect stdout as bytes (audio, subtitles piped out of ffmpeg). */
  binaryStdout?: boolean;
  /** Aborting ends the WHOLE process tree (yt-dlp.exe is a launcher whose real program and ffmpeg are its children). */
  signal?: AbortSignal;
  /** Ends the whole process tree after this long and rejects with a ProcessTimeoutError. */
  timeoutMs?: number;
  cwd?: string;
  /** Environment for the child process. Default: inherit. */
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  /** Last ~64 KB of stderr, for error messages. */
  stderrTail: string;
}

export class ProcessError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderrTail: string,
  ) {
    super(message);
    this.name = "ProcessError";
  }
}

/** The run took longer than its `timeoutMs`: the process tree was ended. */
export class ProcessTimeoutError extends Error {
  constructor(
    readonly command: string,
    readonly timeoutMs: number,
  ) {
    super(`${command} did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped`);
    this.name = "ProcessTimeoutError";
  }
}

function lineSplitter(cb: (line: string) => void): { push(chunk: Buffer): void; end(): void } {
  let pending = "";
  return {
    push(chunk: Buffer) {
      pending += chunk.toString("utf8");
      const parts = pending.split(/\r\n|\n|\r/);
      pending = parts.pop() ?? "";
      for (const p of parts) if (p !== "") cb(p);
    },
    end() {
      if (pending !== "") cb(pending);
      pending = "";
    },
  };
}

const WINDOWS = process.platform === "win32";
/** taskkill by its full path: a job's environment may have a PATH without System32. */
const TASKKILL = join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "taskkill.exe");

/** Every process run() started that has not ended yet: their trees are ended on abort, on a time-out and on quit. */
const live = new Set<ChildProcess>();

/** How many processes run() started are still running (tests, diagnostics). */
export const liveProcessCount = (): number => live.size;

/**
 * End a process and everything it started. Windows: `taskkill /T /F` (a PyInstaller one-file program such as
 * yt-dlp.exe is a launcher; the real program and its ffmpeg are its children and outlive a plain kill). Linux: run()
 * starts each program as the leader of its own process group, and the group is killed.
 */
export function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  if (WINDOWS) {
    return new Promise<void>((resolve) => {
      try {
        const k = spawn(TASKKILL, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        k.on("error", () => resolve());
        k.on("close", () => resolve());
      } catch {
        resolve();
      }
    });
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
      break;
    } catch {
      /* no such group (the program was not started by run()), try the process itself */
    }
  }
  return Promise.resolve();
}

/** The same, synchronously: for the moment the app exits, when nothing asynchronous runs any more. */
function killTreeSync(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (WINDOWS) spawnSync(TASKKILL, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
    else process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** End every process tree run() started that still runs (the app is quitting). */
export async function killAllProcesses(): Promise<void> {
  await Promise.all([...live].map((c) => killTree(c.pid)));
}

let exitHook = false;
function hookExit(): void {
  if (exitHook) return;
  exitHook = true;
  // the app quits (or crashes out of its event loop) while a download runs: nothing it started is left behind
  process.once("exit", () => {
    for (const c of live) killTreeSync(c.pid);
  });
}

function abortError(signal: AbortSignal | undefined): Error {
  const e = new Error("The operation was aborted", { cause: signal?.reason });
  e.name = "AbortError";
  (e as NodeJS.ErrnoException).code = "ABORT_ERR";
  return e;
}

/**
 * Run a command; resolves with the exit code instead of throwing on non-zero. Rejects when the binary cannot start,
 * when `signal` aborts (AbortError) and when `timeoutMs` passes (ProcessTimeoutError); in both of those cases the
 * whole process tree is ended first, so nothing keeps downloading or writing after the promise settles.
 */
export function run(command: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    if (opts.signal?.aborted) return reject(abortError(opts.signal));
    hookExit();
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // Linux: its own process group, so the whole tree can be ended at once (Windows uses taskkill /T instead)
      detached: !WINDOWS,
    });
    live.add(child);
    const out: Buffer[] = [];
    let tail = "";
    let stopped: Error | undefined;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const errLines = opts.onStderrLine ? lineSplitter(opts.onStderrLine) : undefined;
    const outLines = opts.onStdoutLine && !opts.binaryStdout ? lineSplitter(opts.onStdoutLine) : undefined;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      live.delete(child);
      opts.signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      fn();
    };
    const stop = (why: Error): void => {
      if (stopped || settled) return;
      stopped = why;
      void killTree(child.pid);
    };
    const onAbort = (): void => stop(abortError(opts.signal));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs && opts.timeoutMs > 0 ? setTimeout(() => stop(new ProcessTimeoutError(command, opts.timeoutMs as number)), opts.timeoutMs) : undefined;
    timer?.unref?.();

    child.stdout.on("data", (d: Buffer) => {
      if (opts.binaryStdout) out.push(d);
      else outLines?.push(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      tail = (tail + d.toString("utf8")).slice(-65536);
      errLines?.push(d);
    });
    child.on("error", (err) => finish(() => reject(stopped ?? err)));
    child.on("exit", () => {
      // a stopped tree: "close" waits for every holder of the pipes; should one survive the kill, do not wait for ever
      if (stopped && !settled) {
        grace = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(() => reject(stopped));
        }, 5000);
        grace.unref?.();
      }
    });
    child.on("close", (code) => {
      errLines?.end();
      outLines?.end();
      finish(() => (stopped ? reject(stopped) : resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderrTail: tail })));
    });
  });
}

/** Like run(), but throws ProcessError on a non-zero exit. */
export async function runChecked(command: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  const res = await run(command, args, opts);
  if (res.code !== 0) {
    const lastLines = res.stderrTail.trim().split(/\r?\n/).slice(-6).join(" | ");
    throw new ProcessError(`${command} exited with code ${res.code}: ${lastLines}`, res.code, res.stderrTail);
  }
  return res;
}

// ------------------------------------------------------------------ leftovers of an earlier run

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  /** Only filled in for the processes whose name the caller asked about. */
  commandLine?: string;
}

/** The running processes; the command line only for names matching `withCommandLine`. Empty when the list cannot be read. */
export async function listProcesses(withCommandLine: RegExp): Promise<ProcessInfo[]> {
  return WINDOWS ? listWindows(withCommandLine) : listProc(withCommandLine);
}

async function listWindows(withCommandLine: RegExp): Promise<ProcessInfo[]> {
  const pattern = withCommandLine.source.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    `Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p=[int]$_.ProcessId; q=[int]$_.ParentProcessId; n=[string]$_.Name; c=$(if ($_.Name -match '${pattern}') { [string]$_.CommandLine } else { $null }) } } | ConvertTo-Json -Compress`,
  ].join("; ");
  const ps = join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const r = await run(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { binaryStdout: true, timeoutMs: 30_000 });
    const parsed = JSON.parse(r.stdout.toString("utf8").trim() || "[]") as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as { p?: number; q?: number; n?: string; c?: string | null }[];
    return rows
      .filter((x) => x && typeof x.p === "number")
      .map((x) => ({ pid: x.p as number, ppid: x.q ?? 0, name: x.n ?? "", ...(typeof x.c === "string" ? { commandLine: x.c } : {}) }));
  } catch {
    return [];
  }
}

async function listProc(withCommandLine: RegExp): Promise<ProcessInfo[]> {
  const out: ProcessInfo[] = [];
  let ids: string[];
  try {
    ids = (await readdir("/proc")).filter((d) => /^\d+$/.test(d));
  } catch {
    return out;
  }
  for (const id of ids) {
    try {
      const stat = await readFile(`/proc/${id}/stat`, "utf8");
      // "pid (comm) state ppid ...": the name may hold spaces and brackets, so read around the last ")"
      const close = stat.lastIndexOf(")");
      const name = stat.slice(stat.indexOf("(") + 1, close);
      const ppid = Number(stat.slice(close + 2).split(" ")[1]);
      const info: ProcessInfo = { pid: Number(id), ppid, name };
      if (withCommandLine.test(name)) {
        info.commandLine = (await readFile(`/proc/${id}/cmdline`, "utf8")).split("\0").filter(Boolean).join(" ");
        // the name in stat is cut to 15 characters: the program's own file name is in the command line
      }
      out.push(info);
    } catch {
      /* the process ended while we looked */
    }
  }
  return out;
}

export interface SweepOptions {
  /** Program names that may be left behind (yt-dlp, ffmpeg). */
  names: RegExp;
  /** Only processes whose command line points into one of these folders (the app's own work folder). */
  under: readonly string[];
  /** A parent with such a name may be a running copy of the app that owns the process: never touched. */
  appNames: RegExp;
  /** Tests: the process list. */
  list?: (names: RegExp) => Promise<ProcessInfo[]>;
  kill?: (pid: number) => Promise<void>;
}

/**
 * Programs an earlier run of the app left running (a crash, a forced quit): only those whose name is on the list,
 * whose command line points into the app's own work folder, and whose parent is gone (or is not the app). Each such
 * tree is ended. Returns what was ended.
 */
export async function sweepOrphans(o: SweepOptions): Promise<ProcessInfo[]> {
  const norm = (s: string): string => (WINDOWS ? s.replace(/\//g, "\\").toLowerCase() : s);
  const dirs = o.under.filter(Boolean).map((d) => norm(d).replace(/[\\/]+$/, ""));
  if (dirs.length === 0) return [];
  const all = await (o.list ?? listProcesses)(o.names);
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const ours = all.filter((p) => o.names.test(p.name) && p.commandLine !== undefined && dirs.some((d) => norm(p.commandLine as string).includes(d)));
  const oursSet = new Set(ours.map((p) => p.pid));
  const roots = ours.filter((p) => {
    if (oursSet.has(p.ppid) || p.pid === process.pid) return false;
    const parent = byPid.get(p.ppid);
    return !parent || !o.appNames.test(parent.name);
  });
  for (const p of roots) await (o.kill ?? killTree)(p.pid);
  return roots;
}
