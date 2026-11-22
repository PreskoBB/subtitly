/**
 * The right-click entry while the app is already running: Windows starts a second copy, Chromium forwards its command line
 * to the first and the second exits. Chromium inserts switches of its own into the forwarded arguments; the first copy used to
 * take one of them ("--allow-file-access-from-files") for the file and made a job named after it. Here two REAL Electron
 * processes do exactly that, hidden (SUBTITLY_TEST: no tray, windows offscreen), and the job must name the right file.
 */
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { type ElectronApplication, _electron } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const repo = join(appDir, "..", "..");

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

// Electron is never launched on a folder whose entry or imports are missing: its launcher would show a visible error box
// (WRAPUP.md, "Launching Electron"); the suite skips with a log line instead (and tools/test-all.mjs fails that on CI)
const notLaunchable = process.platform === "win32" ? launchProblem(appDir) : undefined;
if (notLaunchable) console.warn(`second-instance.test: skipped, Electron not launched: ${notLaunchable}`);

describe.runIf(process.platform === "win32" && !notLaunchable)("a second start of the app (the right-click entry while it runs)", () => {
  let dir: string;
  let home: string;
  let port: number;
  let first: ElectronApplication;
  let env: NodeJS.ProcessEnv;
  const token = async (): Promise<string> => (await readFile(join(home, "token"), "utf8")).trim();
  const jobs = async (): Promise<any[]> => (await (await fetch(`http://127.0.0.1:${port}/api/jobs`, { headers: { "X-Subtitly-Token": await token() } })).json()).jobs;

  /** What the right-click entry runs: the program with --make-subtitles and the file. Resolves with the exit code. */
  const secondStart = (...args: string[]): Promise<number | null> =>
    new Promise((resolve) => {
      const child = spawn(electronPath as unknown as string, [appDir, ...args], { env, windowsHide: true, stdio: "ignore" });
      child.on("exit", (code) => resolve(code));
      setTimeout(() => child.kill(), 60_000).unref();
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-second-"));
    home = join(dir, "home");
    port = await freePort();
    env = {
      ...process.env,
      SUBTITLY_TEST: "1",
      SUBTITLY_TEST_LOCK: "1",
      SUBTITLY_HOME: home,
      SUBTITLY_PORT: String(port),
      SUBTITLY_WORK_DIR: join(dir, "work"),
      SUBTITLY_OUTPUT_DIR: join(dir, "out"),
      SUBTITLY_TEST_REG_ROOT: "HKCU\\Software\\SubtitlyTest2\\Classes",
      SUBTITLY_TEST_VLC_DIR: join(dir, "vlc"),
      SUBTITLY_TEST_NO_KEY: "1",
      SUBTITLY_NO_ONLINE_SEARCH: "1",
    };
    await mkdir(join(dir, "vlc"), { recursive: true });
    first = await _electron.launch({ executablePath: electronPath as unknown as string, args: [appDir], env: env as Record<string, string> });
    await first.firstWindow();
  }, 120_000);

  afterAll(async () => {
    await first?.close().catch(() => undefined);
    const { run } = await import("@subtitly/core/node");
    await run("reg.exe", ["delete", "HKCU\\Software\\SubtitlyTest2", "/f"]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it("a film with spaces and Cyrillic in its name, passed as --make-subtitles <file>, becomes a job for exactly that file", async () => {
    const clip = join(repo, "bakeoff", "media", "03-fawlty-towers-wordplay", "clip.mp4");
    const film = join(dir, "Филми и сериали");
    await mkdir(film, { recursive: true });
    const file = join(film, "Мистър Робот S02E08 - eps2.6_succ3ss0r.mp4");
    if (existsSync(clip)) await copyFile(clip, file);
    else await (await import("node:fs/promises")).writeFile(file, "x");

    const code = await secondStart("--make-subtitles", file);
    expect(code).toBe(0); // the second copy handed over its command line and left
    await expect.poll(async () => (await jobs()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const job = (await jobs())[0];
    expect(job.input.path).toBe(file);
    expect(job.input.title).toBe("Мистър Робот S02E08 - eps2.6_succ3ss0r");
    expect(job.source).toBe("shell");

    // what the first copy really received, and what it made of it (kept in the helper's log)
    const log = await readFile(join(home, "helper.log"), "utf8");
    const line = log.split("\n").filter((l) => l.includes("command line:")).pop() ?? "";
    console.log("REAL FORWARDED COMMAND LINE: " + line.replace(/^.*command line: /, ""));
    expect(line).toContain("--make-subtitles");
    expect(line).not.toMatch(/"file":"--/);
    expect(line).toContain("allow-file-access-from-files"); // Chromium did insert its switch ...
    expect(line).toContain('"file":'); // ... and the file was still found
  });

  it("the same with an older registry entry (--job) and a second film", async () => {
    const before = (await jobs()).length;
    const file = join(dir, "Second Film.mp4");
    await (await import("node:fs/promises")).writeFile(file, "x");
    expect(await secondStart("--job", file)).toBe(0);
    await expect.poll(async () => (await jobs()).length, { timeout: 30_000 }).toBe(before + 1);
    expect((await jobs()).some((j) => j.input.path === file)).toBe(true);
  });

  it("the FIRST start of the app with a file (Windows starts it for the right-click entry when it is not running yet)", async () => {
    const home2 = join(dir, "home-first");
    const port2 = await freePort();
    const file = join(dir, "Първи старт със спейс.mp4");
    await (await import("node:fs/promises")).writeFile(file, "x");
    const env2 = { ...env, SUBTITLY_HOME: home2, SUBTITLY_PORT: String(port2), SUBTITLY_TEST_LOCK: "0" } as Record<string, string>;
    const second = await _electron.launch({ executablePath: electronPath as unknown as string, args: [appDir, "--make-subtitles", file], env: env2 });
    try {
      await second.firstWindow();
      const tok = (await readFile(join(home2, "token"), "utf8")).trim();
      const list = async (): Promise<any[]> => (await (await fetch(`http://127.0.0.1:${port2}/api/jobs`, { headers: { "X-Subtitly-Token": tok } })).json()).jobs;
      await expect.poll(async () => (await list()).length, { timeout: 30_000 }).toBeGreaterThan(0);
      expect((await list())[0].input.path).toBe(file);
    } finally {
      await second.close().catch(() => undefined);
    }
  });

  it("a start with no file only brings the window forward: no job", async () => {
    const before = (await jobs()).length;
    expect(await secondStart()).toBe(0);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await jobs()).length).toBe(before);
  });
});
