import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The random token every API call must carry (X-Subtitly-Token). A new one on every start of the app, written to
 * <home>\token (the current user's data folder) for the app's local companions that read it from there (VLC's
 * interface script reads it on every call; the VLC menu script gets it written into its own source at start). The app's
 * own windows get it from the app itself (a request header added by the main process), never from a web page:
 * no GET response contains it.
 */
export async function newToken(home: string): Promise<string> {
  await mkdir(home, { recursive: true });
  const token = randomBytes(32).toString("hex");
  const file = join(home, "token");
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, token, { encoding: "utf8", mode: 0o600 });
  // Windows: VLC's script or a scanner may hold the old file for a moment: try again shortly
  for (let n = 0; ; n++) {
    try {
      await rename(tmp, file);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (n >= 8 || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw e;
      await new Promise((r) => setTimeout(r, 50 * (n + 1)));
    }
  }
  if (process.platform !== "win32") await chmod(file, 0o600).catch(() => undefined);
  return token;
}

export function tokenMatches(expected: string, given: string | string[] | undefined): boolean {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
