/**
 * Where the browser tests find their tools and media, the same on every machine (and in CI): the repository's own
 * git-ignored .tmp/ folder unless an environment variable names another place. A test whose tool is missing is skipped.
 *   SUBTITLY_TEST_MEDIA     the test videos below are made here once; default .tmp/test-media
 * The videos are drawn by ffmpeg (a test picture and a tone): no film, nothing anyone owns.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Cue } from "@subtitly/core";

const here = fileURLToPath(new URL(".", import.meta.url));
export const REPO = join(here, "..", "..", "..");
export const MEDIA = process.env.SUBTITLY_TEST_MEDIA ?? join(REPO, ".tmp", "test-media");

/**
 * The app's own ffmpeg (packages/app/bin/ffmpeg/<platform>/bin, the pinned LGPL build that `npm run build` fetches), or the
 * one SUBTITLY_TEST_FFMPEG names, else the one on the PATH.
 */
export function ffmpegBin(): string {
  if (process.env.SUBTITLY_TEST_FFMPEG) return process.env.SUBTITLY_TEST_FFMPEG;
  const own = join(REPO, "packages", "app", "bin", "ffmpeg", process.platform, "bin", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  return existsSync(own) ? own : "ffmpeg";
}

let encoders: string | undefined;
/** Does this ffmpeg have the encoder? (an LGPL build has no libx264; it has OpenH264 and libvpx) */
export function hasEncoder(name: string): boolean {
  encoders ??= execFileSync(ffmpegBin(), ["-hide_banner", "-encoders"], { windowsHide: true, encoding: "utf8" });
  return encoders.split("\n").some((line) => line.trim().split(/\s+/)[1] === name);
}

/**
 * Make a media file once, safely when several test files ask for it at the same time: ffmpeg writes a private part file
 * that is renamed into place when it is complete (a half-written clip is never read).
 */
export function makeOnce(file: string, args: string[], format: string): string {
  if (existsSync(file)) return file;
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.${Date.now()}.part`;
  execFileSync(ffmpegBin(), ["-hide_banner", "-v", "error", ...args, "-f", format, "-y", part], { windowsHide: true });
  try {
    if (existsSync(file)) rmSync(part, { force: true });
    else renameSync(part, file);
  } catch {
    rmSync(part, { force: true });
  }
  return file;
}

/** A 60-second test clip in MP4 (a moving test picture and a quiet tone; H.264 + AAC, or VP9 + AAC where no H.264 encoder is built in), made once. */
export function testClip(): string {
  const video = hasEncoder("libopenh264") ? ["-c:v", "libopenh264", "-b:v", "700k"] : hasEncoder("libx264") ? ["-c:v", "libx264", "-preset", "ultrafast"] : ["-c:v", "libvpx-vp9", "-b:v", "400k", "-deadline", "realtime", "-cpu-used", "8"];
  return makeOnce(
    join(MEDIA, "test-clip-60s-b.mp4"),
    ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "60", ...video, "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k", "-af", "volume=0.05", "-movflags", "+faststart"],
    "mp4",
  );
}

/** Made-up English dialogue for that clip: one line a second, every second covered (so any time a test picks shows one). */
export function syntheticCues(n = 60): Cue[] {
  return Array.from({ length: n }, (_, i) => ({ id: i + 1, start: i * 1000, end: i * 1000 + 990, text: i % 4 === 3 ? `Line ${i + 1}: where were you all night?\nI waited for hours.` : `Line ${i + 1}: this is a test sentence.` }));
}
