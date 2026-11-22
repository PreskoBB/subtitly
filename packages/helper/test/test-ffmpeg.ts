/**
 * Which ffmpeg the tests run: the one the app ships (packages/app/bin/ffmpeg/<platform>/bin, the pinned LGPL build that
 * `node packages/app/scripts/fetch-ffmpeg.mjs` or `npm run build` puts there), SUBTITLY_TEST_FFMPEG when it names
 * another, else the one on the PATH.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");
const exe = (name: string): string => join(repo, "packages", "app", "bin", "ffmpeg", process.platform, "bin", process.platform === "win32" ? `${name}.exe` : name);

/** The app's own ffmpeg, or undefined when it has not been fetched on this machine. */
export const BUNDLED_FFMPEG: string | undefined = existsSync(exe("ffmpeg")) ? exe("ffmpeg") : undefined;

/** The ffmpeg the app would run: SUBTITLY_TEST_FFMPEG, else the bundled one, else "ffmpeg" (PATH). */
export const APP_FFMPEG: string = process.env.SUBTITLY_TEST_FFMPEG || BUNDLED_FFMPEG || "ffmpeg";

/** That ffmpeg starts at all (a suite that needs it says "SKIPPED" without it, and fails on CI: tools.ts). */
export const FFMPEG_OK: boolean = spawnSync(APP_FFMPEG, ["-hide_banner", "-version"], { windowsHide: true, stdio: "ignore" }).status === 0;

/** A label for test names. */
export const APP_FFMPEG_LABEL = process.env.SUBTITLY_TEST_FFMPEG ? "the ffmpeg of SUBTITLY_TEST_FFMPEG" : BUNDLED_FFMPEG ? "the app's own ffmpeg (bundled)" : "ffmpeg on PATH (the app's own is not fetched here)";
