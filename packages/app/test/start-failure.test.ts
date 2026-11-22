/**
 * A start that fails ends the process (no raw "JavaScript error in the main process" box, no process left behind with
 * no window and no tray that holds the one-instance lock): the helper's port is taken, the app writes "start failed" to
 * crash.log in its data folder and exits with 1. Hidden: a test run (SUBTITLY_TEST=1) never shows a window or a box.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Electron is never launched on a folder whose entry or imports are missing: its launcher would show a visible error box
// (WRAPUP.md, "Launching Electron"); the suite skips with a log line instead (and tools/test-all.mjs fails that on CI)
const notLaunchable = process.platform === "win32" ? launchProblem(appDir) : undefined;
if (notLaunchable) console.warn(`start-failure.test: skipped, Electron not launched: ${notLaunchable}`);

describe.runIf(process.platform === "win32" && !notLaunchable)("a start that fails", () => {
  it("logs it to crash.log and exits with 1 when the helper's port is taken", async () => {
    const home = await mkdtemp(join(tmpdir(), "subtitly-startfail-"));
    const busy: Server = createServer();
    await new Promise<void>((r) => busy.listen(0, "127.0.0.1", () => r()));
    const port = (busy.address() as { port: number }).port;
    try {
      const child = spawn(electronPath as unknown as string, [appDir], {
        env: { ...process.env, SUBTITLY_TEST: "1", SUBTITLY_HOME: home, SUBTITLY_PORT: String(port), SUBTITLY_TEST_NO_KEY: "1", SUBTITLY_NO_ONLINE_SEARCH: "1", SUBTITLY_MEDIA_SESSION_EXE: "none", ELECTRON_ENABLE_LOGGING: "0" },
        windowsHide: true,
        stdio: "ignore",
      });
      const code = await new Promise<number | null>((resolve) => {
        const t = setTimeout(() => {
          child.kill();
          resolve(null);
        }, 60_000);
        child.once("exit", (c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
      expect(code).toBe(1);
      const log = readFileSync(join(home, "crash.log"), "utf8");
      expect(log).toMatch(/start failed: .*EADDRINUSE/);
    } finally {
      busy.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 90_000);
});
