import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { type ArchiveEntry, type ExternalExtractor, isSubtitleName } from "../search/archive.js";
import { parseReleaseName } from "../search/filename.js";
import { type RankedCandidate, SAME_RELEASE_SCORE } from "../search/rank.js";
import {
  type FetchedSubtitle,
  type SearchOptions,
  type SearchResult,
  defaultProviders,
  fetchCandidate,
  searchSubtitles,
} from "../search/search.js";
import type { CleanStats } from "../search/clean.js";
import type { ParsedName, SearchQuery, SubtitleProvider } from "../search/types.js";
import { writeSrt } from "../formats/index.js";
import type { Cue } from "../types.js";
import { openSubtitlesHash } from "./hash.js";
import { ffprobePath, probeMedia } from "./probe.js";
import { run } from "./proc.js";
import { type SyncOptions, type SyncResult, syncSubtitleToMedia } from "./sync.js";

/**
 * findSubtitles(): the first rung of the Subtitly ladder after "next to the
 * video / inside the video". Fingerprints the video, searches the free sources
 * by hash and by name, picks the best file, cleans it, checks its language from
 * the text and syncs it to the audio. No AI, no account.
 */

let counter = 0;

/** RAR / 7z extraction through whatever the machine has: Windows' own bsdtar (tar.exe), 7-Zip, unrar. */
export function archiveExtractor(workDir: string, env: NodeJS.ProcessEnv = process.env): ExternalExtractor {
  return async (bytes, kind) => {
    const dir = join(workDir, `arch-${process.pid}-${Date.now()}-${++counter}`);
    const out = join(dir, "x");
    const file = join(dir, kind === "rar" ? "a.rar" : "a.7z");
    await mkdir(out, { recursive: true });
    await writeFile(file, bytes);
    const win = process.platform === "win32";
    const tools: Array<[string, string[]]> = [
      [win ? join(env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "bsdtar", ["-xf", file, "-C", out]],
      ["7z", ["x", "-y", `-o${out}`, file]],
      ["7za", ["x", "-y", `-o${out}`, file]],
      ["7zz", ["x", "-y", `-o${out}`, file]],
      ["unrar", ["x", "-y", file, `${out}${win ? "\\" : "/"}`]],
    ];
    try {
      for (const [cmd, args] of tools) {
        try {
          const res = await run(cmd, args, { env });
          if (res.code !== 0) continue;
        } catch {
          continue; // not installed
        }
        const entries: ArchiveEntry[] = [];
        for (const rel of (await readdir(out, { recursive: true })) as string[]) {
          const full = join(out, rel);
          if (!isSubtitleName(rel) || !(await stat(full)).isFile()) continue;
          const buf = await readFile(full);
          entries.push({ name: rel.replace(/\\/g, "/"), data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
        }
        if (entries.length) return entries;
      }
      throw new Error(`could not open the ${kind.toUpperCase()} archive: no extractor worked (tried Windows tar, 7-Zip, unrar)`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** Frame rate of the first video stream, when ffprobe can tell. */
export async function probeFps(path: string, env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> {
  try {
    const res = await run(ffprobePath(env), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", path], { env });
    const m = /^(\d+)\/(\d+)/.exec(res.stdout.toString("utf8").trim());
    if (!m || Number(m[2]) === 0) return undefined;
    const fps = Number(m[1]) / Number(m[2]);
    return fps > 5 && fps < 121 ? Math.round(fps * 1000) / 1000 : undefined;
  } catch {
    return undefined;
  }
}

export interface VideoFacts {
  path: string;
  name: string;
  sizeBytes: number;
  /** OpenSubtitles hash; undefined for files under 128 KiB. */
  hash?: string;
  durationSec?: number;
  fps?: number;
  /** False when ffprobe could not read the file as media (so the audio cannot be used for syncing). */
  readable: boolean;
  parsed: ParsedName;
}

/** Fingerprint and describe a video file: size, OpenSubtitles hash, name parse, duration, frame rate. */
export async function describeVideo(path: string, env: NodeJS.ProcessEnv = process.env): Promise<VideoFacts> {
  const st = await stat(path);
  const name = basename(path);
  const facts: VideoFacts = { path, name, sizeBytes: st.size, readable: false, parsed: parseReleaseName(name) };
  const hash = await openSubtitlesHash(path).catch(() => undefined);
  if (hash) facts.hash = hash;
  try {
    const info = await probeMedia(path, env);
    facts.readable = info.audio.length > 0;
    if (info.durationSec > 0) facts.durationSec = info.durationSec;
    const fps = await probeFps(path, env);
    if (fps) facts.fps = fps;
  } catch {
    /* not a readable media file */
  }
  return facts;
}

export interface FindOptions extends Omit<SearchOptions, "providers"> {
  providers?: SubtitleProvider[];
  /** Where temporary files (archive extraction) go. Default $SUBTITLY_WORK_DIR or ./.subtitly-work. */
  workDir?: string;
  /** Sync to the audio. true (default), false, or options. */
  sync?: boolean | SyncOptions;
  /** How many candidates may be downloaded while looking for one that works. Default 4. */
  maxDownloads?: number;
  stripHearingImpaired?: boolean;
  /** Override or add what is known about the video (e.g. an IMDb id from the page). */
  hints?: Partial<Pick<SearchQuery, "imdbId" | "title" | "year" | "season" | "episode">>;
  env?: NodeJS.ProcessEnv;
}

export interface FoundSubtitle {
  candidate: RankedCandidate;
  /** What to show the user: where the file came from. */
  source: { provider: string; providerName: string; pageUrl?: string; downloadUrl: string; name: string; uploader?: string };
  /** The language of the file: measured from the text when possible, else the source's label. */
  lang: string;
  languageMeasured: boolean;
  /** The file's language is not the target language: the existing pipeline should translate it. */
  needsTranslation: boolean;
  cues: Cue[];
  srt: string;
  clean: CleanStats;
  sync?: SyncResult;
  /** Why syncing was skipped, when it was. */
  syncSkipped?: string;
  /** The timing could not be confirmed against the audio: tell the user. */
  timingUncertain: boolean;
  /** Coverage of the video by the subtitle's last cue, 0..~1 (undefined when the duration is unknown). */
  coverage?: number;
}

export interface TriedCandidate {
  provider: string;
  name: string;
  lang?: string;
  ok: boolean;
  /** Why it was passed over. */
  reason?: string;
}

export type FindOutcome = SearchResult["outcome"] | "no-usable-file";

export interface FindResult {
  /** When the search ran (ISO). Keep it with the video to know when to look again. */
  searchedAt: string;
  outcome: FindOutcome;
  video: VideoFacts;
  search: SearchResult;
  best?: FoundSubtitle;
  tried: TriedCandidate[];
}

/** The sync step found the subtitles in sync, or found a shift/stretch it trusts enough to apply. */
function timingAccepted(f: FoundSubtitle): boolean {
  return Boolean(f.sync && (f.sync.applied || f.sync.alreadyInSync));
}

/**
 * Which downloaded file to use. A file made for exactly this video (file hash match) always wins, then one of the
 * same release, then one whose timing was confirmed against the audio. A file in another language than the target
 * (it would cost a translation) comes after all target-language files, and a file whose timing could not be
 * confirmed is the last choice among the rest. Ties keep the search ranking (candidates arrive best first).
 */
export function pickBest(usable: readonly FoundSubtitle[], opts: { languageFirst?: boolean } = {}): FoundSubtitle | undefined {
  const languageFirst = opts.languageFirst ?? true;
  const key = (f: FoundSubtitle): number[] => [
    languageFirst && f.needsTranslation ? 1 : 0,
    f.candidate.fingerprintMatch ? 0 : 1,
    f.candidate.releaseMatch >= SAME_RELEASE_SCORE ? 0 : 1,
    timingAccepted(f) ? 0 : 1,
  ];
  const rank = new Map(usable.map((f, i) => [f, i]));
  return [...usable].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number);
    return (rank.get(a) as number) - (rank.get(b) as number);
  })[0];
}

function workDirOf(o: FindOptions): string {
  return o.workDir ?? o.env?.SUBTITLY_WORK_DIR ?? process.env.SUBTITLY_WORK_DIR ?? join(process.cwd(), ".subtitly-work");
}

/**
 * Find the best existing human-made subtitle for a video file and sync it to
 * the audio. Never throws for a source that is down or a file that will not
 * parse: `tried` and `search.reports` say what happened. A missing or
 * unreadable video still searches by name.
 */
export async function findSubtitles(videoPath: string, o: FindOptions): Promise<FindResult> {
  const env = o.env ?? process.env;
  const say = o.onProgress ?? (() => {});
  const video = await describeVideo(videoPath, env);
  const p = video.parsed;
  say(`Video: ${video.name} (${(video.sizeBytes / 1e6).toFixed(1)} MB${video.hash ? `, hash ${video.hash}` : ", no hash"})`);
  const providers = o.providers ?? defaultProviders();
  const q: Omit<SearchQuery, "langs"> = { fileName: video.name, release: p };
  if (video.hash) q.hash = video.hash;
  q.size = video.sizeBytes;
  if (p.reliable || o.hints?.title) q.title = o.hints?.title ?? p.title;
  const year = o.hints?.year ?? p.year;
  if (year !== undefined) q.year = year;
  const season = o.hints?.season ?? p.season;
  const episode = o.hints?.episode ?? p.episode;
  if (season !== undefined) q.season = season;
  if (episode !== undefined) q.episode = episode;
  if (o.hints?.imdbId) q.imdbId = o.hints.imdbId;
  if (video.fps) q.fps = video.fps;
  if (video.durationSec) q.durationSec = video.durationSec;

  const search = await searchSubtitles(q, { ...o, providers });
  const tried: TriedCandidate[] = [];
  const result: FindResult = { searchedAt: search.searchedAt, outcome: search.outcome, video, search, tried };
  if (search.candidates.length === 0) return result;

  const extract = archiveExtractor(workDirOf(o), env);
  const maxDownloads = o.maxDownloads ?? 4;
  const syncOpts: SyncOptions | undefined = o.sync === false ? undefined : typeof o.sync === "object" ? o.sync : {};
  const fetchOpts = {
    extract,
    ...(o.stripHearingImpaired ? { clean: { stripHearingImpaired: true } } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.userAgent ? { userAgent: o.userAgent } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
    ...(search.query.season !== undefined ? { season: search.query.season } : {}),
    ...(search.query.episode !== undefined ? { episode: search.query.episode } : {}),
    release: p,
  };

  const usable: FoundSubtitle[] = [];
  let downloads = 0;
  for (const c of search.candidates) {
    if (downloads >= maxDownloads) break;
    downloads += 1;
    say(`Downloading ${c.providerName}: ${c.name.slice(0, 70)}`);
    let got: FetchedSubtitle;
    try {
      got = await fetchCandidate(c, providers, fetchOpts);
    } catch (e) {
      tried.push({ provider: c.provider, name: c.name, lang: c.lang, ok: false, reason: (e as Error).message });
      continue;
    }
    if (!got.languageOk) {
      tried.push({ provider: c.provider, name: c.name, lang: c.lang, ok: false, reason: `labelled ${c.lang} but the text reads as ${got.detected?.lang}` });
      continue;
    }
    if (got.cues.length < 8) {
      tried.push({ provider: c.provider, name: c.name, lang: c.lang, ok: false, reason: `only ${got.cues.length} subtitle lines` });
      continue;
    }
    const lang = got.detected && got.detected.confidence >= 0.25 ? got.detected.lang : (c.lang ?? o.targetLang);
    const found: FoundSubtitle = {
      candidate: c,
      source: { provider: c.provider, providerName: c.providerName, ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}), downloadUrl: c.downloadUrl, name: c.name, ...(c.uploader ? { uploader: c.uploader } : {}) },
      lang,
      languageMeasured: Boolean(got.detected && got.detected.confidence >= 0.25),
      needsTranslation: lang !== o.targetLang,
      cues: got.cues,
      srt: "",
      clean: got.clean,
      timingUncertain: true,
    };
    if (video.durationSec) {
      const last = got.cues[got.cues.length - 1]!.end / 1000;
      found.coverage = last / video.durationSec;
    }
    if (syncOpts && video.readable) {
      say("Syncing to the audio...");
      try {
        const sync = await syncSubtitleToMedia(got.cues, videoPath, { ...syncOpts, env });
        found.sync = sync;
        found.cues = sync.cues;
        found.timingUncertain = sync.timingUncertain;
      } catch (e) {
        found.syncSkipped = `audio analysis failed: ${(e as Error).message}`;
      }
    } else {
      found.syncSkipped = !syncOpts ? "sync turned off" : "the video could not be read for audio";
    }
    found.srt = writeSrt(found.cues);
    tried.push({ provider: c.provider, name: c.name, lang, ok: true });
    usable.push(found);
    // Candidates arrive best first, so nothing later can beat a file made for this exact video, a same-release file,
    // or one in the target language whose timing checks out: the search ends there.
    if (c.fingerprintMatch || c.releaseMatch >= SAME_RELEASE_SCORE || (timingAccepted(found) && (!found.needsTranslation || o.languageFirst !== false))) break;
    if (!syncOpts || !video.readable) break; // nothing can check any candidate: take the top-ranked one
  }
  if (usable.length === 0) {
    result.outcome = "no-usable-file";
    return result;
  }
  result.best = pickBest(usable, o.languageFirst === undefined ? {} : { languageFirst: o.languageFirst });
  result.outcome = "found";
  return result;
}

/** Where `subtitly find` saves the file: next to the video, `<name>.<lang>.srt`. */
export function defaultOutputPath(videoPath: string, lang: string): string {
  const ext = extname(videoPath);
  return join(dirname(videoPath), `${basename(videoPath, ext)}.${lang}.srt`);
}
