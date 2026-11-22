/**
 * The folder a Chromium browser (Chrome, Edge, Brave, Opera, Vivaldi) loads the unpacked extension from.
 *
 * "Load unpacked" remembers a folder by its PATH and loads it from there at every start. The app's own install folder is
 * replaced by every update, so the browser is never pointed at it: the app keeps a copy in a folder of its own data
 * (`<data folder>\browser-extension`, %APPDATA%\Subtitly\browser-extension for the installed app) that stays where it is.
 * It is made at the first start and refreshed when the extension that ships with the app is another one (another version
 * or other files). The manifest's `key` keeps the extension's id the same, whatever folder it is loaded from (the app's
 * Origin check depends on that id). A browser that is running goes on with the old files until the extension reloads; the
 * extension notices newer files on disk and reloads itself (background.js reloadIfFilesChanged).
 *
 * The copy is written next to the folder first and then swapped in, so the browser never finds half a folder; if the
 * swap is refused (a file held open), the files are written over the old ones in place.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** The file in the copy that says which build it is (the browser ignores it). */
export const STAMP_FILE = ".subtitly-folder.json";

export interface FolderStamp {
  version: string;
  /** sha256 of every file's path and bytes in the source folder. */
  hash: string;
  copiedAt: string;
}

export interface FolderResult {
  dir: string;
  version: string;
  /** "created" (first start), "refreshed" (the app brought another extension), "current" (nothing to do), "failed". */
  action: "created" | "refreshed" | "current" | "failed";
  error?: string;
}

/** The stable folder for a data folder. */
export const stableExtensionDir = (home: string): string => join(home, "browser-extension");

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else if (e.isFile() && e.name !== STAMP_FILE) out.push(relative(base, p).split("\\").join("/"));
  }
  return out.sort();
}

/** What a folder holds, as one hash (paths and bytes). */
export async function folderHash(dir: string): Promise<string> {
  const h = createHash("sha256");
  for (const f of await listFiles(dir)) {
    h.update(f);
    h.update("\0");
    h.update(await readFile(join(dir, f)));
    h.update("\0");
  }
  return h.digest("hex");
}

export function manifestVersion(dir: string): string {
  try {
    return String(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).version ?? "");
  } catch {
    return "";
  }
}

export function readStamp(dir: string): FolderStamp | undefined {
  try {
    const s = JSON.parse(readFileSync(join(dir, STAMP_FILE), "utf8")) as FolderStamp;
    return typeof s.hash === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Make `target` hold exactly what `source` holds (the extension that ships with this app). Never throws: a failure is
 * reported (the wizard then shows the folder that ships with the app instead).
 */
export async function syncExtensionFolder(source: string, target: string): Promise<FolderResult> {
  const version = manifestVersion(source);
  try {
    if (!existsSync(join(source, "manifest.json"))) throw new Error(`no extension in ${source}`);
    const hash = await folderHash(source);
    const had = existsSync(join(target, "manifest.json"));
    const stamp = had ? readStamp(target) : undefined;
    if (had && stamp?.hash === hash && manifestVersion(target) === version) return { dir: target, version, action: "current" };
    const next = `${target}.new`;
    await rm(next, { recursive: true, force: true });
    await mkdir(next, { recursive: true });
    await cp(source, next, { recursive: true, filter: (p) => !p.endsWith(STAMP_FILE) });
    await writeFile(join(next, STAMP_FILE), JSON.stringify({ version, hash, copiedAt: new Date().toISOString() } satisfies FolderStamp, null, 2), "utf8");
    if (!(await swapIn(next, target))) {
      // the swap was refused (a file held open): the same files, written over the old ones in place
      await cp(next, target, { recursive: true, force: true });
      const keep = new Set([...(await listFiles(next)), STAMP_FILE]);
      for (const f of await listFiles(target)) if (!keep.has(f)) await rm(join(target, f), { force: true });
      await writeFile(join(target, STAMP_FILE), await readFile(join(next, STAMP_FILE)));
      await rm(next, { recursive: true, force: true });
    }
    return { dir: target, version, action: had ? "refreshed" : "created" };
  } catch (e) {
    return { dir: target, version, action: "failed", error: (e as Error).message.slice(0, 300) };
  }
}

async function swapIn(next: string, target: string): Promise<boolean> {
  const old = `${target}.old`;
  try {
    await rm(old, { recursive: true, force: true });
    if (existsSync(target)) await rename(target, old);
    try {
      await rename(next, target);
    } catch (e) {
      // put the old one back: the browser must find a folder there
      if (existsSync(old) && !existsSync(target)) await rename(old, target);
      throw e;
    }
    await rm(old, { recursive: true, force: true }).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/** Is `dir` a folder with an extension in it (for the wizard: show it or fall back)? */
export async function isExtensionFolder(dir: string | undefined): Promise<boolean> {
  if (!dir) return false;
  try {
    return (await stat(join(dir, "manifest.json"))).isFile();
  } catch {
    return false;
  }
}
