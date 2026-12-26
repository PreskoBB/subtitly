import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 47123;

/**
 * Automated tests and QA runs happen on a PC that somebody uses, where Subtitly itself may be installed and running.
 * A test process (SUBTITLY_TEST=1, or anything the test runner started) that names no port and no home of its own must
 * never end up on the person's: its defaults are a port nothing of theirs listens on and a folder of its own.
 */
export const isTestRun = (env: NodeJS.ProcessEnv = process.env): boolean => env.SUBTITLY_TEST === "1" || !!env.VITEST;
export const TEST_DEFAULT_PORT = 47199;
/**
 * A throwaway machine (a GitHub runner, a VM): nobody's data is on it. The upgrade and update tests run the app there
 * as a person would, in the ordinary data folder and registry keys, because those are what they check.
 */
export const isDisposableMachine = (env: NodeJS.ProcessEnv = process.env): boolean => env.SUBTITLY_DISPOSABLE_MACHINE === "1";

export interface Dirs {
  /** Small state: token, port, settings.json, jobs.json, key (DPAPI). %APPDATA%\Subtitly unless SUBTITLY_HOME. */
  home: string;
  /** Text-only cache of finished subtitles and ASR words. */
  cache: string;
  /** Files shared with the VLC scripts (status, labels). */
  vlc: string;
}

export function resolveDirs(env: NodeJS.ProcessEnv = process.env): Dirs {
  // Windows: %APPDATA%\Subtitly. Linux: $XDG_CONFIG_HOME/Subtitly (~/.config/Subtitly), where Electron keeps the app's files too
  const base = env.APPDATA || (process.platform === "win32" ? join(homedir(), "AppData", "Roaming") : env.XDG_CONFIG_HOME || join(homedir(), ".config"));
  const home = env.SUBTITLY_HOME || (isTestRun(env) && !isDisposableMachine(env) ? join(tmpdir(), "subtitly-test-home") : join(base, "Subtitly"));
  return { home, cache: join(home, "cache"), vlc: join(home, "vlc") };
}

export function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SUBTITLY_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : isTestRun(env) ? TEST_DEFAULT_PORT : DEFAULT_PORT;
}

/** Temporary audio and downloads (tens of MB, emptied after each job). SUBTITLY_WORK_DIR, then the setting, then %LOCALAPPDATA%. */
export function resolveWorkDir(settingsWorkDir: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (env.SUBTITLY_WORK_DIR) return env.SUBTITLY_WORK_DIR;
  if (settingsWorkDir) return settingsWorkDir;
  return join(env.LOCALAPPDATA || tmpdir(), "Subtitly", "work");
}

/** Where subtitles go when they cannot be saved next to the video (URLs, read-only folders). */
export function resolveOutputDir(settingsOutputDir: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (env.SUBTITLY_OUTPUT_DIR) return env.SUBTITLY_OUTPUT_DIR;
  if (settingsOutputDir) return settingsOutputDir;
  const videos = join(homedir(), "Videos");
  return join(existsSync(videos) ? videos : homedir(), "Subtitly");
}
