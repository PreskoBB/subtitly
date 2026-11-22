/**
 * Cancel, a time-out and quitting end the WHOLE process tree (BUG-295, F5). yt-dlp.exe on Windows is a PyInstaller
 * one-file program: the process Node starts is only a launcher, the real yt-dlp and its ffmpeg are its children. The
 * test tree here is the same shape: a parent that starts a child which keeps running (and holds the same pipes).
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ProcessTimeoutError, killAllProcesses, liveProcessCount, run, sweepOrphans, type ProcessInfo } from "../src/node/proc.js";

const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const started: number[] = [];
afterAll(async () => {
  // whatever happens in a test, nothing it started is left running
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const d of made) await rm(d, { recursive: true, force: true });
});

async function freshDir(): Promise<string> {
  await mkdir(scratch, { recursive: true });
  const d = await mkdtemp(join(scratch, "proc-"));
  made.push(d);
  return d;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const readPid = (file: string): number => Number(readFileSync(file, "utf8").trim());

/**
 * A parent that starts a child which runs until killed; both write their pid. The child inherits the parent's pipes.
 * On Windows the child is started outside the parent's job object, as PyInstaller's real yt-dlp is: a child Node starts
 * normally dies with its parent's job, the real yt-dlp did not (FINAL-QA saw it and its ffmpeg keep recording). On
 * Linux it stays in the parent's process group, as a forked program does.
 */
function treeScript(dir: string): string {
  const child = `require("fs").writeFileSync(${JSON.stringify(join(dir, "child.pid"))}, String(process.pid)); setInterval(() => {}, 1000);`;
  return [
    `const { spawn } = require("child_process");`,
    `require("fs").writeFileSync(${JSON.stringify(join(dir, "parent.pid"))}, String(process.pid));`,
    `spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit", windowsHide: true, detached: ${process.platform === "win32"} });`,
    `setInterval(() => {}, 1000);`,
  ].join("\n");
}

describe("run() ends the whole process tree", () => {
  it("on abort: the parent and the child it started are both gone when the promise settles", async () => {
    const dir = await freshDir();
    const ac = new AbortController();
    const p = run(process.execPath, ["-e", treeScript(dir)], { signal: ac.signal });
    await until(() => existsSync(join(dir, "child.pid")) && existsSync(join(dir, "parent.pid")));
    const parent = readPid(join(dir, "parent.pid"));
    const child = readPid(join(dir, "child.pid"));
    started.push(parent, child);
    expect(alive(parent) && alive(child)).toBe(true);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    await until(() => !alive(parent) && !alive(child), 10_000);
    expect(alive(child)).toBe(false);
    expect(liveProcessCount()).toBe(0);
  }, 40_000);

  it("on a time-out: the same, with a ProcessTimeoutError", async () => {
    const dir = await freshDir();
    const p = run(process.execPath, ["-e", treeScript(dir)], { timeoutMs: 1500 });
    await until(() => existsSync(join(dir, "child.pid")));
    const child = readPid(join(dir, "child.pid"));
    started.push(child);
    await expect(p).rejects.toBeInstanceOf(ProcessTimeoutError);
    await until(() => !alive(child), 10_000);
  }, 40_000);

  it("on quit (killAllProcesses): every tree still running is ended", async () => {
    const dir = await freshDir();
    const p = run(process.execPath, ["-e", treeScript(dir)]);
    await until(() => existsSync(join(dir, "child.pid")));
    const child = readPid(join(dir, "child.pid"));
    started.push(child);
    await killAllProcesses();
    const r = await p.catch((e: unknown) => e);
    expect(r).toBeTruthy();
    await until(() => !alive(child), 10_000);
  }, 40_000);

  it("an already aborted signal starts nothing", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(liveProcessCount()).toBe(0);
  });

  it("a normal run still resolves with its output and exit code", async () => {
    const r = await run(process.execPath, ["-e", "process.stdout.write('hi'); process.exit(3)"], { binaryStdout: true });
    expect(r.code).toBe(3);
    expect(r.stdout.toString()).toBe("hi");
  });
});

describe("leftovers of an earlier run are swept at start, and only those", () => {
  const P = (pid: number, ppid: number, name: string, commandLine?: string): ProcessInfo => ({ pid, ppid, name, ...(commandLine !== undefined ? { commandLine } : {}) });
  const WORK = process.platform === "win32" ? "C:\\Users\\x\\AppData\\Local\\Subtitly\\work" : "/home/x/.local/share/subtitly/work";
  const IN = process.platform === "win32" ? `"C:\\Users\\x\\AppData\\Local\\Subtitly\\work\\yt-abc\\audio.%(ext)s"` : "/home/x/.local/share/subtitly/work/yt-abc/audio.%(ext)s";

  it("a yt-dlp whose parent is gone and whose command line points into the work folder is ended (its whole tree); nothing else", async () => {
    const list = [
      P(10, 1, "explorer.exe"),
      P(20, 999, "yt-dlp.exe", `yt-dlp.exe -f bestaudio -o ${IN} https://x.test/v`), // the launcher, its app crashed
      P(21, 20, "yt-dlp.exe", `yt-dlp.exe -f bestaudio -o ${IN} https://x.test/v`), // the real yt-dlp
      P(22, 21, "ffmpeg.exe", `ffmpeg -i https://x.test/a -y ${IN}`),
      P(30, 999, "yt-dlp.exe", "yt-dlp.exe -o C:\\elsewhere\\x.%(ext)s https://x.test/v"), // somebody else's
      P(40, 50, "ffmpeg.exe", `ffmpeg -i x ${IN}`), // a running copy of the app owns it
      P(50, 10, "Subtitly.exe"),
      P(60, 10, "notepad.exe", `notepad ${IN}`), // not a program on the list
    ];
    const killed: number[] = [];
    const roots = await sweepOrphans({ names: /^(yt-dlp|ffmpeg|ffprobe)(\.exe)?$/i, under: [WORK], appNames: /subtitly|electron|^node/i, list: async () => list, kill: async (pid) => void killed.push(pid) });
    expect(killed).toEqual([20]);
    expect(roots.map((r) => r.pid)).toEqual([20]);
  });

  it("no work folder, nothing swept", async () => {
    const killed: number[] = [];
    await sweepOrphans({ names: /yt-dlp/i, under: [""], appNames: /subtitly/i, list: async () => [P(1, 0, "yt-dlp", "yt-dlp")], kill: async (pid) => void killed.push(pid) });
    expect(killed).toEqual([]);
  });

  it("for real: an orphan whose parent exited and whose command line points into the folder is found and ended", async () => {
    const dir = await freshDir();
    const marker = join(dir, "orphan-marker");
    const pidFile = join(dir, "orphan.pid");
    const orphanCode = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    // the parent starts the orphan (its command line names the folder) and exits at once, as a crashed app would
    const parentCode = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(orphanCode)}, ${JSON.stringify(marker)}], { stdio: "ignore", windowsHide: true, detached: true }).unref();`;
    await new Promise<void>((done, fail) => {
      const p = spawn(process.execPath, ["-e", parentCode], { stdio: "ignore", windowsHide: true });
      p.on("error", fail);
      p.on("exit", () => done());
    });
    await until(() => existsSync(pidFile));
    const orphan = readPid(pidFile);
    started.push(orphan);
    expect(alive(orphan)).toBe(true);
    const roots = await sweepOrphans({ names: /^node(\.exe)?$/i, under: [dir], appNames: /subtitly|electron/i });
    expect(roots.map((r) => r.pid)).toContain(orphan);
    await until(() => !alive(orphan), 10_000);
  }, 60_000);
});
