/**
 * Safety net, imported first by main.ts so it is in place before any other module of the bundle runs: never Electron's
 * raw "A JavaScript error occurred in the main process" box on the person's screen.
 *
 *  - An error nobody caught goes to crash.log in the data folder and the app keeps running (the log stays under 1 MB:
 *    the one before is crash.old.log). A test run (SUBTITLY_TEST=1) quits instead, so a test sees the failure.
 *  - A start that fails (the helper does not come up) does not leave a process behind with no window and no tray that
 *    still holds the one-instance lock (every later start would talk to it and nothing would appear): it says so once in
 *    plain words, with where the details are, and quits.
 */
import { app, dialog } from "electron";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const testRun = process.env.SUBTITLY_TEST === "1";

/** The same data folder main.ts uses (SUBTITLY_HOME, else Subtitly in %APPDATA% / ~/.config). */
export const crashLogPath = (): string => join(process.env.SUBTITLY_HOME || join(process.env.APPDATA || app.getPath("appData"), "Subtitly"), "crash.log");

export function noteCrash(what: string, e: unknown): void {
  try {
    const file = crashLogPath();
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > 1_000_000) renameSync(file, file.replace(/\.log$/, ".old.log"));
    } catch {
      /* no log yet */
    }
    appendFileSync(file, `${new Date().toISOString()} ${what}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  } catch {
    /* nowhere to write: still no dialog */
  }
}

process.on("uncaughtException", (e) => {
  noteCrash("uncaught exception", e);
  if (testRun) app.exit(1);
});
process.on("unhandledRejection", (e) => {
  noteCrash("unhandled rejection", e);
  if (testRun) app.exit(1);
});
if (testRun) dialog.showErrorBox = (title, content) => noteCrash(`error box: ${title}`, content);

/** The start failed: one plain message (none in a test run), the details in crash.log, and the process ends. */
export function startFailed(e: unknown): void {
  noteCrash("start failed", e);
  const err = e as { code?: string; port?: number; message?: string } | undefined;
  const why =
    err?.code === "EADDRINUSE"
      ? `Another program is using the port Subtitly needs (${err.port ?? "127.0.0.1"}). Close it, or restart the PC, and start Subtitly again.`
      : (err?.message ?? String(e));
  if (!testRun) dialog.showErrorBox("Subtitly could not start", `${why}\n\nDetails: ${crashLogPath()}`);
  app.exit(1);
}
