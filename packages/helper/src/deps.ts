/** The real EngineDeps: ffmpeg/ffprobe, disk, OpenRouter, yt-dlp. */
import { execFile } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  type ChatClient,
  type Cue,
  type Bible,
  type RankedCandidate,
  defaultProviders,
  fetchCandidate,
  OpenRouterChatClient,
  OpenRouterTranscriber,
  postProcessCues,
  SAME_RELEASE_SCORE,
  fingerprint,
  normalizeLangCode,
  translateCues,
} from "@subtitly/core";
import {
  FileCache,
  FileCheckpoint,
  contentHash,
  archiveExtractor,
  describeVideo,
  extractSubtitleTrack,
  type FindResult,
  ffmpegPath,
  findSubtitles,
  syncSubtitleToMedia,
  findSidecarSubtitles,
  listSubtitleTracks,
  ProcessError,
  probeMedia,
  readSubtitleFile,
  runChecked,
  transcribeMedia,
} from "@subtitly/core/node";
import type { CandidateInfo, EngineDeps, SearchReport, TranslateResult } from "./jobs.js";
import { budgetedChat } from "./chat-budget.js";
import { NoKeyError, OverBudgetError, StreamFetchError, WrongLanguageError, offersFallback } from "./errors.js";
import { presetFor } from "./models.js";
import { retryScriptIssues } from "./script-retry.js";
import type { Settings } from "./settings.js";
import { fetchAudio, fetchCaptions, fetchMeta, measureLength, removeDownload } from "./ytdlp.js";
import { pageStreamAudio, pageStreamLength, pageStreamWindow } from "./page-stream.js";
import { resolvePort } from "./paths.js";
import { type NetPolicy, RefusedAddressError, hostOk } from "./safe-net.js";


/**
 * Is another model worth OFFERING after a failed translation (errors.ts)? It is never tried on its own: the window
 * shows it with its price and the person decides.
 */
export const shouldFallBack = offersFallback;

/** What translated these very cues (ids and text): the earlier run whose finished batches may be reused must match it. */
const sourceSig = (cues: readonly Cue[]): string => fingerprint("source", cues.map((c) => [c.id, c.text]));

/**
 * The finished work of an earlier run with another model (its checkpoint folder): every batch it finished and its
 * story notes, so trying another model never pays for those again. Only taken when that run translated exactly these
 * cues; anything unreadable is simply not reused.
 */
export async function earlierWork(dir: string, cues: readonly Cue[]): Promise<{ prefilled: Map<number, string>; bible?: unknown }> {
  const store = new FileCheckpoint(dir);
  const prefilled = new Map<number, string>();
  const src = (await store.load("source")) as { v?: number; sig?: string } | undefined;
  if (src?.v !== 1 || src.sig !== sourceSig(cues)) return { prefilled };
  const ids = new Set(cues.map((c) => c.id));
  for (const name of await store.list()) {
    if (!name.startsWith("batch-")) continue;
    const rec = (await store.load(name)) as { v?: number; translations?: Record<string, unknown> } | undefined;
    if (rec?.v !== 1 || !rec.translations || typeof rec.translations !== "object") continue;
    for (const [id, text] of Object.entries(rec.translations)) if (ids.has(Number(id)) && typeof text === "string" && text.trim()) prefilled.set(Number(id), text);
  }
  const notes = (await store.load("bible")) as { v?: number; bible?: unknown } | undefined;
  return { prefilled, ...(notes?.v === 1 && notes.bible && typeof notes.bible === "object" ? { bible: notes.bible } : {}) };
}

const hlsFlagCache = new Map<string, Promise<string[]>>();

/**
 * Extra HLS options for ffmpeg builds that are strict about segment file names (7.x adds extension_picky and
 * allowed_segment_extensions; 6.x has neither and would refuse them). Asked once per ffmpeg binary.
 */
export function hlsLenientFlags(ffmpeg: string): Promise<string[]> {
  let p = hlsFlagCache.get(ffmpeg);
  if (!p) {
    p = new Promise<string[]>((resolve) => {
      execFile(ffmpeg, ["-hide_banner", "-h", "demuxer=hls"], { windowsHide: true, timeout: 10_000 }, (_err, stdout = "", stderr = "") => {
        const help = `${stdout}${stderr}`;
        const flags: string[] = [];
        if (/allowed_segment_extensions/.test(help)) flags.push("-allowed_segment_extensions", "ALL");
        if (/extension_picky/.test(help)) flags.push("-extension_picky", "0");
        resolve(flags);
      });
    });
    hlsFlagCache.set(ffmpeg, p);
  }
  return p;
}

/**
 * What ffmpeg needs in front of -i to read a web address the way a player does: a playlist from the web must not be able to
 * read local files, HLS pieces named like pictures are fine, the player's own headers, and a connection that goes quiet ends
 * with an error instead of hanging (30 s; SUBTITLY_STREAM_RW_TIMEOUT_US in tests).
 */
export async function streamInputArgs(url: string, headers: string | undefined, env: NodeJS.ProcessEnv): Promise<string[]> {
  const h = ffmpegHeaders(headers);
  return [
    "-protocol_whitelist", "http,https,tcp,tls,crypto",
    // some sites name their HLS pieces like pictures (playlist_001.png): ffmpeg refuses those unless told they are fine
    // (newer ffmpeg builds need two more options for that, older ones reject them, so ask the binary)
    ...(/m3u8/i.test(url) ? ["-allowed_extensions", "ALL", ...(await hlsLenientFlags(ffmpegPath(env)))] : []),
    ...(h ? ["-headers", h] : []),
    ...(/^https?:/i.test(url) ? ["-rw_timeout", env.SUBTITLY_STREAM_RW_TIMEOUT_US || "30000000"] : []),
  ];
}

/** Keep only the headers a player legitimately sends; one per line, CRLF separated for ffmpeg. */
export function ffmpegHeaders(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const keep = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(Referer|Origin|User-Agent|Cookie|Accept-Language):\s*[^\r\n]{1,2000}$/i.test(l));
  return keep.length ? `${keep.join("\r\n")}\r\n` : undefined;
}

/**
 * The online subtitle search (free, no account): core's findSubtitles fingerprints the video, asks the subtitle sites,
 * cleans the best file and syncs it to the sound. This only turns its answer into what the engine's search step needs.
 */
export async function searchOnline(
  find: (path: string, o: { targetLang: string; workDir: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<FindResult>,
  p: { path: string; lang: string; signal: AbortSignal },
  workDir: string,
  env: NodeJS.ProcessEnv,
): Promise<SearchReport> {
  const r = await find(p.path, { targetLang: p.lang, workDir, env, signal: p.signal });
  const b = r.best;
  return {
    outcome: r.outcome,
    searchedAt: r.searchedAt,
    ...(b
      ? {
          found: {
            cues: b.cues,
            lang: b.lang,
            source: b.source.providerName,
            ...(b.source.pageUrl ? { pageUrl: b.source.pageUrl } : {}),
            ...(b.timingUncertain ? { timingUncertain: true } : {}),
            candidateId: `${b.candidate.provider}:${b.candidate.id}`,
            fit: fitOf(b.candidate),
            timing: b.sync?.alreadyInSync ? "in-sync" : b.sync?.applied ? "adjusted" : "uncertain",
            alternatives: Math.max(0, r.search.candidates.filter((c) => !c.lang || c.lang === p.lang).length - 1),
          },
        }
      : {}),
  };
}

/** How well a site's file fits this video: made for the exact file (fingerprint), the same release, or another release. */
export function fitOf(c: { fingerprintMatch: boolean; releaseMatch: number }): "exact" | "release" | "other" {
  return c.fingerprintMatch ? "exact" : c.releaseMatch >= SAME_RELEASE_SCORE ? "release" : "other";
}

interface OnlineCore {
  findSubtitles: typeof findSubtitles;
  describeVideo: typeof describeVideo;
  fetchCandidate: typeof fetchCandidate;
  defaultProviders: typeof defaultProviders;
  archiveExtractor: typeof archiveExtractor;
  syncSubtitleToMedia: typeof syncSubtitleToMedia;
}

/**
 * The picker's two calls on top of core: the ranked list of what the sites offer (nothing is downloaded), and one file
 * fetched, cleaned and synced to the sound. The raw candidates stay in memory for the fetch.
 */
export function makeOnline(workDir: () => string, env: NodeJS.ProcessEnv, core: OnlineCore = { findSubtitles, describeVideo, fetchCandidate, defaultProviders, archiveExtractor, syncSubtitleToMedia }): NonNullable<EngineDeps["online"]> {
  const seen = new Map<string, { c: RankedCandidate; season?: number; episode?: number }>();
  return {
    async candidates(p) {
      const r = await core.findSubtitles(p.path, { targetLang: p.lang, workDir: workDir(), env, signal: p.signal, maxDownloads: 0, sync: false });
      const out: CandidateInfo[] = [];
      for (const c of r.search.candidates) {
        const id = `${c.provider}:${c.id}`;
        seen.set(id, { c, ...(r.search.query.season !== undefined ? { season: r.search.query.season } : {}), ...(r.search.query.episode !== undefined ? { episode: r.search.query.episode } : {}) });
        out.push({ id, site: c.providerName, name: c.name, ...(c.lang ? { lang: c.lang } : {}), ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}), fit: fitOf(c), machineTranslated: c.machineTranslated, hearingImpaired: c.hearingImpaired });
      }
      return out;
    },
    async fetch(p) {
      const entry = seen.get(p.candidateId);
      if (!entry) throw new Error("that file is no longer in the list: look again");
      const video = await core.describeVideo(p.path, env);
      const got = await core.fetchCandidate(entry.c, core.defaultProviders(), {
        extract: core.archiveExtractor(workDir(), env),
        release: video.parsed,
        signal: p.signal,
        ...(entry.season !== undefined ? { season: entry.season } : {}),
        ...(entry.episode !== undefined ? { episode: entry.episode } : {}),
      });
      if (!got.languageOk) throw new WrongLanguageError(got.detected?.lang);
      if (got.cues.length < 8) throw new Error("not a usable subtitle file");
      const lang = got.detected && got.detected.confidence >= 0.25 ? got.detected.lang : (entry.c.lang ?? p.lang);
      if (!p.sync || !video.readable) return { cues: got.cues, lang, timing: "uncertain" };
      try {
        const sync = await core.syncSubtitleToMedia(got.cues, p.path, { env });
        return { cues: sync.cues, lang, timing: sync.alreadyInSync ? "in-sync" : sync.applied ? "adjusted" : "uncertain" };
      } catch {
        return { cues: got.cues, lang, timing: "uncertain" };
      }
    },
  };
}

export interface RealDepsOptions {
  getKey: () => Promise<string | undefined>;
  settings: () => Settings;
  cacheDir: string;
  workDir: () => string;
  env?: NodeJS.ProcessEnv;
  /** Tests: the name lookup / what counts as private for addresses a web page handed over (safe-net.ts). */
  net?: Omit<NetPolicy, "allowOrigin">;
  /** The desktop app's page reader (its own hidden window): finds the stream of a page a browser plays. */
  readPage?: EngineDeps["readPage"];
}

export function createRealDeps(o: RealDepsOptions): EngineDeps {
  const env = o.env ?? process.env;
  const cache = new FileCache(o.cacheDir);
  const ytOpts = (signal?: AbortSignal, page?: boolean) => ({ path: o.settings().ytdlpPath, env, signal, ...(page ? { siteExtractorsOnly: true } : {}) });
  // a page address from the extension: never this PC or the local network, never this app's own port (yt-dlp then reads
  // it with its site extractors only: the generic one would fetch whatever the page names)
  const pageOk = async (url: string): Promise<void> => {
    if (!(await hostOk(url, { ...(o.net ?? {}), selfPorts: [...(o.net?.selfPorts ?? []), resolvePort(env)] }))) throw new RefusedAddressError(new URL(url).hostname || url);
  };

  return {
    async fileExists(path) {
      try {
        return (await stat(path)).isFile();
      } catch {
        return false;
      }
    },
    async probe(path) {
      const info = await probeMedia(path, env);
      const lang = info.audio[0]?.lang;
      return { durationSec: info.durationSec, hasAudio: info.audio.length > 0, ...(lang && /^[a-z]{2}$/.test(lang) ? { audioLang: lang } : {}) };
    },
    findSidecars: (path) => findSidecarSubtitles(path),
    listTracks: (path) => listSubtitleTracks(path, env),
    readSidecar: (path) => readSubtitleFile(path, env),
    extractTrack: (path, track) => extractSubtitleTrack(path, track, env),
    contentHash: (path) => contentHash(path),

    hasKey: async () => !!(await o.getKey()),

    async transcribe(p) {
      const key = await o.getKey();
      if (!key) throw new NoKeyError();
      const r = await transcribeMedia({
        mediaPath: p.path,
        transcriber: new OpenRouterTranscriber({ apiKey: key }),
        asrModel: p.model,
        workDir: p.workDir,
        signal: p.signal,
        env,
        ...(p.beforeChunk ? { beforeChunk: (chunk: { durationSec: number }) => (p.beforeChunk as (sec: number) => boolean)(chunk.durationSec) } : {}),
        ...(p.heard ? { heard: p.heard } : {}),
        onChunk: ({ chunk, words, done, total, language, costUsd }) => {
          p.onChunk(done, total, chunk.durationSec, costUsd);
          // the first part of a long film is heard first: its translation can start while the rest is still being heard
          if (chunk.index === 0 && total >= 2 && p.onFirstChunk) p.onFirstChunk({ words, ...(language ? { language } : {}), untilMs: chunk.endSec * 1000 });
        },
      });
      return { cues: r.cues, words: r.words, ...(r.language ? { language: r.language } : {}), ...(r.usage.costUsd !== undefined ? { costUsd: r.usage.costUsd } : {}) };
    },

    // the free online search; left out when switched off (tests that must not touch the network)
    ...(env.SUBTITLY_NO_ONLINE_SEARCH === "1" ? {} : { search: (p: { path: string; lang: string; signal: AbortSignal }) => searchOnline(findSubtitles, p, o.workDir(), env), online: makeOnline(o.workDir, env) }),

    async translate(p): Promise<TranslateResult> {
      // the model's preset (prompts, thinking) applies on its own; the review pass is a hidden advanced switch
      const options = (client: ChatClient, model: string) => {
        const preset = presetFor(model);
        return {
          client,
          model,
          targetLang: p.to,
          sourceLang: p.from ?? "auto",
          title: p.title,
          signal: p.signal,
          // calls start six at a time; the rate-limit scheduler in core halves that on a 429, waits as the provider asks,
          // and creeps back up. A 429 never fails the job.
          promptVersion: preset.promptVersion,
          reasoningEffort: preset.reasoningEffort,
          review: preset.review || o.settings().reviewPass,
        };
      };
      // finished batches and the story notes go to the job's own folder; a restarted job continues from there
      const checkpoint = p.checkpointDir ? new FileCheckpoint(p.checkpointDir) : undefined;
      // which cues this folder's batches belong to: another model tried later reuses them only for exactly these cues
      if (checkpoint) await checkpoint.save("source", { v: 1, sig: sourceSig(p.cues) }).catch(() => undefined);
      // another model after a failed one (the person chose it): what the first one finished is kept, not paid for again
      const before = p.reuseFrom && p.reuseFrom !== p.checkpointDir ? await earlierWork(p.reuseFrom, p.cues).catch(() => undefined) : undefined;
      const prefilled = before && before.prefilled.size > 0 ? new Map([...before.prefilled, ...(p.prefilled ?? [])]) : p.prefilled;
      const bible = p.bible ?? before?.bible;
      const run = async (client: ChatClient, model: string) =>
        translateCues(p.cues, {
          ...options(client, model),
          ...(bible ? { bible: bible as Bible } : {}),
          ...(p.priorBible && !bible ? { priorBible: p.priorBible as Bible } : {}),
          ...(prefilled && prefilled.size > 0 ? { prefilled } : {}),
          ...(p.quick ? { batchSize: 40, postProcess: false as const } : {}),
          ...(checkpoint ? { checkpoint, resume: p.resume !== false } : {}),
          onProgress: (e) => {
            if (e.stage === "translate") p.onProgress(e.done, e.total);
          },
        });
      const done = async (client: ChatClient, model: string, r: Awaited<ReturnType<typeof run>>, extra: Partial<TranslateResult> = {}): Promise<TranslateResult> => {
        // a word that still mixes Latin and Cyrillic letters: those lines are asked for once more, alone
        let cues = r.cues as Cue[];
        let cost = r.usage.costUsd;
        const warnings = [...r.warnings];
        if (!p.signal.aborted && !p.quick) {
          try {
            const fix = await retryScriptIssues(cues, p.to, async (ids) => {
              const again = await translateCues(
                p.cues.filter((c) => ids.has(c.id)),
                { ...options(client, model), bible: (r.bible ?? false) as Bible | false },
              );
              return { cues: again.cues as Cue[], ...(again.usage.costUsd !== undefined ? { costUsd: again.usage.costUsd } : {}) };
            });
            cues = fix.cues;
            if (fix.costUsd !== undefined && cost !== undefined) cost += fix.costUsd;
            if (fix.attempted > fix.fixed) warnings.push(`${fix.attempted - fix.fixed} line(s) still mix Latin and Cyrillic letters.`);
          } catch (e) {
            if (p.signal.aborted) throw e;
            /* the first answer stands */
          }
        }
        return {
          // for the first-minutes pass the cues are shown as they are; the model's own lines are what the full pass reuses
          cues: p.quick ? postProcessCues(r.rawCues, { lang: p.to }) : cues,
          rawCues: r.rawCues,
          warnings,
          ...(cost !== undefined ? { costUsd: cost } : {}),
          ...(r.bible ? { bible: r.bible } : {}),
          ...extra,
        };
      };
      const key = await o.getKey();
      if (!key) throw new NoKeyError();
      // new accounts are limited to about 20 calls a minute per model: core's scheduler (inside translateCues) backs off
      // and learns that limit instead of failing; the client hands every 429 straight to it
      // every answer's price is counted, and with maxUsd (what the person's yes still covers) the translation stops
      // instead of passing it (chat-budget.ts); what was paid is told on every way out (paidUsd on the error)
      const held = budgetedChat(new OpenRouterChatClient({ apiKey: key }), p.maxUsd);
      const client = held.client;
      // one model, the one asked for: a failure is the job's error, and the window may OFFER another model with its
      // price (jobs.ts); nothing is ever retried on a pricier model without the person's yes
      try {
        return await done(client, p.model, await run(client, p.model));
      } catch (e) {
        const err = held.over() ? new OverBudgetError() : e;
        if (held.spent() > 0 && err && typeof err === "object") (err as { paidUsd?: number }).paidUsd = held.spent();
        throw err;
      }
    },

    dropCheckpoint: (dir) => rm(dir, { recursive: true, force: true }),
    cacheGet: (key) => cache.get(key),
    cachePut: (key, text) => cache.put(key, text),
    async writeText(path, text) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    },

    url: {
      async meta(url, signal, uo) {
        if (uo?.page) await pageOk(url);
        return fetchMeta(url, ytOpts(signal, uo?.page));
      },
      captions: (url, key, auto, meta, signal, uo) => fetchCaptions(url, key, auto, o.workDir(), meta.id, ytOpts(signal, uo?.page)),
      async audio(url, meta, signal, uo) {
        // hard limits in fetchAudio: a known length of at most six hours (or the capped yes for an unknown one), 3 GB, a time limit
        const file = await fetchAudio(url, o.workDir(), meta.id, { ...ytOpts(signal, uo?.page), durationSec: meta.durationSec, ...(uo?.lengthUnknown ? { lengthUnknown: true } : {}) });
        return { file, cleanup: () => removeDownload(file) };
      },
      // a length the site does not give: ffprobe on the media address (through safe-net's relay for a page's address), else size / bitrate
      length: (_url, meta, signal, uo) => measureLength(meta, { env, signal, ...(uo?.page ? { page: true } : {}), net: { ...(o.net ?? {}), selfPorts: [...(o.net?.selfPorts ?? []), resolvePort(env)] } }),
    },

    ...(o.readPage ? { readPage: o.readPage } : {}),
    // how long a page's stream is: the playlist or manifest says it, a plain file through ffprobe on the relay (page-stream.ts)
    streamLength: (url, headers, signal, from) => pageStreamLength(url, headers, from.pageUrl, { env, signal, ...(o.net ? { net: o.net } : {}) }),

    // a part of a page's stream, for the minutes someone is watching (page-stream.ts)
    streamWindow: (url, headers, workDir, signal, from, w) => pageStreamWindow(url, headers, from.pageUrl, workDir, w, { env, signal, ...(o.net ? { net: o.net } : {}) }),

    async streamAudio(url, headers, workDir, signal, from) {
      // an address a web page handed over: every layer of safe-net.ts, ffmpeg reads only our local relay (page-stream.ts)
      if (from) return pageStreamAudio(url, headers, from.pageUrl, workDir, { env, signal, ...(o.net ? { net: o.net } : {}) });
      const dir = join(workDir, `stream-${randomUUID().slice(0, 8)}`);
      await mkdir(dir, { recursive: true });
      const file = join(dir, "audio.ogg");
      await runChecked(
        ffmpegPath(env),
        [
          "-hide_banner", "-nostdin", "-v", "error",
          ...(await streamInputArgs(url, headers, env)),
          "-i", url,
          "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "32k", "-y", file,
        ],
        { signal },
      ).catch(async (e) => {
        await rm(dir, { recursive: true, force: true });
        // a failed run of ffmpeg on a web address is the site refusing or the connection breaking, not a broken file
        throw e instanceof ProcessError ? new StreamFetchError(e.message, { cause: e }) : e;
      });
      return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
    },
  };
}

export { normalizeLangCode };
