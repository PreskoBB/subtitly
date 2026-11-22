import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 47123;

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
  const home = env.SUBTITLY_HOME || join(base, "Subtitly");
  return { home, cache: join(home, "cache"), vlc: join(home, "vlc") };
}

export function resolvePort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SUBTITLY_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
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
