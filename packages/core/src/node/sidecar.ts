import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { decodeSubtitleBytes, parseSubtitles } from "../formats/index.js";
import { normalizeLangCode } from "../lang.js";
import type { Cue } from "../types.js";
import { convertSubtitleFile } from "./probe.js";

export interface SidecarSubtitle {
  path: string;
  /** ISO 639-1 when recognised in the file name. */
  lang?: string;
  ext: string;
  forced: boolean;
  /** Hearing-impaired / SDH / CC variants. */
  sdh: boolean;
  /** True when the file name starts with the media's base name (best match). */
  nameMatch: boolean;
}

const SUB_EXT = new Set([".srt", ".vtt", ".ass", ".ssa", ".sub", ".sbv", ".smi"]);
const SUB_DIRS = ["Subs", "Sub", "Subtitles", "Subtitle", "subs", "subtitles"];

function languageFromName(rest: string): { lang?: string; forced: boolean; sdh: boolean } {
  const tokens = rest.split(/[._\-\s()[\]]+/).filter(Boolean);
  let lang: string | undefined;
  let forced = false;
  let sdh = false;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "forced") forced = true;
    else if (low === "sdh" || low === "hi" || low === "cc") sdh = true;
    else if (!lang) lang = normalizeLangCode(low);
  }
  return { lang, forced, sdh };
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Subtitle files next to a media file: `name.srt`, `name.en.srt`,
 * `name.bg.forced.srt`, and files inside Subs/ or Subtitles/ folders.
 * Name matches come first, then folder files; `lang` is read from the name.
 */
export async function findSidecarSubtitles(mediaPath: string): Promise<SidecarSubtitle[]> {
  const dir = dirname(mediaPath);
  const base = basename(mediaPath, extname(mediaPath));
  const baseLow = base.toLowerCase();
  const out: SidecarSubtitle[] = [];

  for (const name of await safeReaddir(dir)) {
    const ext = extname(name).toLowerCase();
    if (!SUB_EXT.has(ext)) continue;
    const stem = name.slice(0, name.length - ext.length);
    const stemLow = stem.toLowerCase();
    if (stemLow !== baseLow && !stemLow.startsWith(baseLow + ".") && !stemLow.startsWith(baseLow + "_") && !stemLow.startsWith(baseLow + "-") && !stemLow.startsWith(baseLow + " ")) continue;
    const { lang, forced, sdh } = languageFromName(stem.slice(base.length));
    out.push({ path: join(dir, name), lang, ext, forced, sdh, nameMatch: true });
  }

  const folders: string[] = [];
  for (const d of SUB_DIRS) {
    folders.push(join(dir, d));
    folders.push(join(dir, d, base));
  }
  const seen = new Set(out.map((s) => s.path.toLowerCase()));
  for (const folder of folders) {
    for (const name of await safeReaddir(folder)) {
      const ext = extname(name).toLowerCase();
      if (!SUB_EXT.has(ext)) continue;
      const full = join(folder, name);
      if (seen.has(full.toLowerCase())) continue;
      seen.add(full.toLowerCase());
      const stem = name.slice(0, name.length - ext.length);
      const { lang, forced, sdh } = languageFromName(stem);
      out.push({ path: full, lang, ext, forced, sdh, nameMatch: false });
    }
  }
  return out.sort((a, b) => Number(b.nameMatch) - Number(a.nameMatch) || Number(a.forced) - Number(b.forced) || Number(a.sdh) - Number(b.sdh) || a.path.localeCompare(b.path));
}

/** Pick the best sidecar for a language: exact language, not forced, plain before SDH. */
export function pickSidecar(list: readonly SidecarSubtitle[], lang: string): SidecarSubtitle | undefined {
  return list.find((s) => s.lang === lang && !s.forced && !s.sdh) ?? list.find((s) => s.lang === lang && !s.forced) ?? list.find((s) => s.lang === lang);
}

/** Read a subtitle file (SRT/VTT natively with encoding detection; ASS/SSA/SUB/SBV/SMI through ffmpeg). */
export async function readSubtitleFile(path: string, env: NodeJS.ProcessEnv = process.env): Promise<Cue[]> {
  const ext = extname(path).toLowerCase();
  if (ext === ".srt" || ext === ".vtt" || ext === ".txt") {
    const bytes = await readFile(path);
    return parseSubtitles(decodeSubtitleBytes(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)), path);
  }
  return convertSubtitleFile(path, env);
}
