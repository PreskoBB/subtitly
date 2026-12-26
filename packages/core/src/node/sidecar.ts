import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { decodeSubtitleBytes, parseSubtitles } from "../formats/index.js";
import { normalizeLangCode } from "../lang.js";
import { parseReleaseName } from "../search/filename.js";
import type { ParsedName } from "../search/types.js";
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
  /** True when the file is named after the media: it starts with its base name, or names the same episode (best match). */
  nameMatch: boolean;
}

const SUB_EXT = new Set([".srt", ".vtt", ".ass", ".ssa", ".sub", ".sbv", ".smi"]);
const VIDEO_EXT = new Set([".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".m2ts", ".webm", ".flv", ".mpg", ".mpeg"]);
const SUB_DIRS = ["Subs", "Sub", "Subtitles", "Subtitle", "subs", "subtitles"];

const nameTokens = (rest: string): string[] => rest.split(/[._\-\s()[\]]+/).filter(Boolean);
const isFlag = (tok: string): boolean => /^(forced|sdh|hi|cc)$/i.test(tok);

/** What the part of the name after the media's own name says. */
function languageFromName(rest: string): { lang?: string; forced: boolean; sdh: boolean } {
  let lang: string | undefined;
  let forced = false;
  let sdh = false;
  for (const tok of nameTokens(rest)) {
    const low = tok.toLowerCase();
    if (low === "forced") forced = true;
    else if (isFlag(low)) sdh = true;
    else if (!lang) lang = normalizeLangCode(low);
  }
  return { lang, forced, sdh };
}

/**
 * The same for a name that does not start with the media's ("2_English", "Some.Other.Release.en.sdh"): the tags stand at
 * its end, and a word further in front belongs to a title ("No Time to Die" is not Norwegian). "pt-BR" is one tag.
 */
function languageFromEnd(stem: string): { lang?: string; forced: boolean; sdh: boolean } {
  const region = /(?<![\p{L}\p{N}])([a-z]{2,3})[-_][a-z]{2}(?=(?:[._\-\s()[\]]+(?:forced|sdh|hi|cc))*[)\]]*$)/iu.exec(stem);
  const cut = region && normalizeLangCode(region[1]) ? stem.slice(0, region.index) + region[1] + stem.slice(region.index + region[0].length) : stem;
  const tokens = nameTokens(cut);
  // "HI" is a mark, never Hindi
  const at = tokens.findLastIndex((tok) => !isFlag(tok) && normalizeLangCode(tok) !== undefined);
  // the marks stand behind the language ("en.forced", "English.HI.C.orig") or right before it ("2_forced_eng");
  // further in front they are words of a title ("Hi Honey")
  let from = at < 0 ? tokens.length : at;
  while (from > 0 && isFlag(tokens[from - 1] as string)) from--;
  const marks = tokens.slice(from).filter(isFlag).map((tok) => tok.toLowerCase());
  return { lang: normalizeLangCode(tokens[at]), forced: marks.includes("forced"), sdh: marks.some((tok) => tok !== "forced") };
}

/** A name without the film's title, so that a word of the title ("No", "It") is not read as the language. */
function withoutTitle(stem: string, title: string): string {
  const parts = stem.split(/([._\-\s()[\]]+)/); // word, separator, word, ...
  const words = nameTokens(title.toLowerCase());
  const at = parts.findIndex((_, i) => i % 2 === 0 && words.every((w, j) => parts[i + 2 * j]?.toLowerCase() === w));
  // a title of one word counts only at the start: for the film "It", "2_it.srt" is still Italian
  if (at < 0 || (at > 0 && words.length === 1)) return stem;
  return [...parts.slice(0, at), ...parts.slice(at + 2 * words.length)].join("");
}

/** Do the two names say which episode they are, and is it the same one? Undefined when one of them does not say. */
function sameEpisode(a: ParsedName, b: ParsedName): boolean | undefined {
  if (a.season !== undefined && b.season !== undefined && a.season !== b.season) return false;
  if (a.episode === undefined || b.episode === undefined) return undefined;
  return a.episode <= (b.episodeEnd ?? b.episode) && b.episode <= (a.episodeEnd ?? a.episode);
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
 * `name.bg.forced.srt`, and files inside Subs/ or Subtitles/ folders
 * (never another episode's). Files next to the media come first, then the name
 * matches in the folders, then the rest; `lang` is read from the name.
 */
export async function findSidecarSubtitles(mediaPath: string): Promise<SidecarSubtitle[]> {
  const dir = dirname(mediaPath);
  const base = basename(mediaPath, extname(mediaPath));
  const baseLow = base.toLowerCase();
  const out: SidecarSubtitle[] = [];
  const media = parseReleaseName(basename(mediaPath));
  const isNamedAfter = (stemLow: string, videoLow: string): boolean => stemLow === videoLow || (stemLow.startsWith(videoLow) && /[._\- ]/.test(stemLow[videoLow.length] as string));

  const names = await safeReaddir(dir);
  // the other videos here: "Alien 3.en.srt" is named after Alien 3.mkv, not after Alien.mkv
  const longer = names.filter((n) => VIDEO_EXT.has(extname(n).toLowerCase())).map((n) => basename(n, extname(n)).toLowerCase()).filter((n) => n !== baseLow && isNamedAfter(n, baseLow));
  /** Named after this video, and not after another one whose name only begins the same. */
  const isOurs = (stem: string): boolean => {
    const low = stem.toLowerCase();
    if (!isNamedAfter(low, baseLow) || longer.some((v) => isNamedAfter(low, v))) return false;
    // after a space more title can follow ("Alien 3", "Alien Resurrection"): only tags may
    return low[baseLow.length] !== " " || nameTokens(stem.slice(base.length)).every((t) => isFlag(t) || normalizeLangCode(t) !== undefined);
  };

  for (const name of names) {
    const ext = extname(name).toLowerCase();
    if (!SUB_EXT.has(ext)) continue;
    const stem = name.slice(0, name.length - ext.length);
    if (!isOurs(stem)) continue;
    const { lang, forced, sdh } = languageFromName(stem.slice(base.length));
    out.push({ path: join(dir, name), lang, ext, forced, sdh, nameMatch: true });
  }

  const folders: string[] = [];
  for (const d of SUB_DIRS) {
    folders.push(join(dir, d));
    folders.push(join(dir, d, base));
  }
  const beside = new Set(out);
  const seen = new Set(out.map((s) => s.path.toLowerCase()));
  for (const folder of folders) {
    for (const name of await safeReaddir(folder)) {
      const ext = extname(name).toLowerCase();
      if (!SUB_EXT.has(ext)) continue;
      const full = join(folder, name);
      if (seen.has(full.toLowerCase())) continue;
      seen.add(full.toLowerCase());
      const stem = name.slice(0, name.length - ext.length);
      const ours = isOurs(stem);
      // a whole season keeps its subtitles in one folder: another episode's are never this video's
      const episode = ours ? true : sameEpisode(media, parseReleaseName(name));
      if (episode === false) continue;
      const { lang, forced, sdh } = ours ? languageFromName(stem.slice(base.length)) : languageFromEnd(withoutTitle(stem, media.title));
      out.push({ path: full, lang, ext, forced, sdh, nameMatch: episode === true });
    }
  }
  return out.sort((a, b) => Number(beside.has(b)) - Number(beside.has(a)) || Number(b.nameMatch) - Number(a.nameMatch) || Number(a.forced) - Number(b.forced) || Number(a.sdh) - Number(b.sdh) || a.path.localeCompare(b.path));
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
