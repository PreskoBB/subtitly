import type { Cue } from "@subtitly/core";
import type { SidecarSubtitle, SubtitleTrack } from "@subtitly/core/node";
import { type CandidateInfo, type EngineDeps, type EngineContext, type FetchedVersion, JobManager, type SearchReport, type SearchResult } from "../src/jobs.js";
import { WrongLanguageError } from "../src/errors.js";
import { defaultSettings, type Settings } from "../src/settings.js";

export function makeCues(n: number, prefix = "Line"): Cue[] {
  return Array.from({ length: n }, (_v, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2000, text: `${prefix} ${i + 1}` }));
}

export function sidecar(path: string, lang: string | undefined, extra: Partial<SidecarSubtitle> = {}): SidecarSubtitle {
  return { path, lang, ext: ".srt", forced: false, sdh: false, nameMatch: true, ...extra };
}

export function track(subIndex: number, lang: string | undefined, extra: Partial<SubtitleTrack> = {}): SubtitleTrack {
  return { index: 10 + subIndex, codec: "subrip", type: "subtitle", isDefault: false, forced: false, hearingImpaired: false, subIndex, textBased: true, ...(lang ? { lang } : {}), ...extra };
}

export interface FakeLog {
  translate: { from: string | undefined; to: string; n: number; model: string }[];
  transcribe: { path: string; model: string }[];
  stream: { url: string; headers: string | undefined }[];
  writes: { path: string; text: string }[];
  captions: string[];
  audio: number;
  search: { path: string; lang: string }[];
  /** Picker downloads: which candidate, and whether it was synced to the sound. */
  fetches: { id: string; sync: boolean }[];
  /** The story notes handed to each translate call (undefined = first time). */
  bibles: unknown[];
  /** What each translate call was told besides the cues: first-minutes pass, reused lines, quick notes, checkpoint folder. */
  translateCalls: { quick: boolean; n: number; prefilled: number; priorBible: unknown; checkpointDir: string | undefined; resume: boolean | undefined; model: string; reuseFrom: string | undefined; maxUsd?: number | undefined }[];
  /** Checkpoint folders removed after a finished job. */
  dropped: string[];
  /** The pieces of sound the fake listening actually sent (after beforeChunk said yes). */
  pieces: number[];
}

export interface FakeOptions {
  durationSec?: number;
  hasAudio?: boolean;
  sidecars?: SidecarSubtitle[];
  tracks?: SubtitleTrack[];
  /** Cues returned per sidecar path / track subIndex ("embedded:0"). */
  files?: Record<string, Cue[]>;
  spokenLanguage?: string;
  transcribeCost?: number | undefined;
  translateCost?: number | undefined;
  transcribeError?: Error;
  writeError?: (path: string) => NodeJS.ErrnoException | undefined;
  urlMeta?: Partial<import("../src/ytdlp.js").YtdlpMeta>;
  urlCues?: Cue[];
  delayMs?: number;
  /** Make the online subtitle search exist; it answers with this (undefined = found nothing). */
  search?: { result?: SearchResult; throws?: boolean; outcome?: SearchReport["outcome"] };
  /** The translate step returns story notes. */
  storyNotes?: boolean;
  /** The speech step hands over the first part of the film (the first 100 cues) before it returns, like a long film heard in two requests. */
  firstPart?: boolean;
  /** The first-minutes translate call (quick) fails. */
  quickFails?: boolean;
  /** The translate step fails once, after this many cues were handed to it (the checkpoint folder keeps what was done). */
  translateFailsOnce?: boolean;
  /** The translate step fails with this error for a model (undefined: it works). */
  translateError?: (model: string) => Error | undefined;
  /** Each of the two pieces the fake listening hears holds this many seconds of sound (reported to onChunk). */
  chunkSec?: number;
  /** What each piece costs (reported to onChunk as it is heard). */
  chunkCost?: number;
  /** The language the file's sound is tagged with (probe). */
  audioLang?: string;
  /** Runs after the first piece was heard (a test cancels the job there). */
  afterPiece1?: () => void;
  /** The engine's fake has no checkpoint folders (an older deps object): leave dropCheckpoint out. */
  noCheckpoints?: boolean;
  /** The version picker's sources: what the sites offer, what fetching each one gives (a missing entry fails). */
  online?: { candidates: CandidateInfo[]; files?: Record<string, FetchedVersion>; /** ids whose text turns out to be another language than the label */ wrongLanguage?: Record<string, string> };
}

export function fakeDeps(o: FakeOptions = {}): { deps: EngineDeps; log: FakeLog; cache: Map<string, string> } {
  const log: FakeLog = { translate: [], transcribe: [], writes: [], captions: [], audio: 0, stream: [], search: [], bibles: [], fetches: [], translateCalls: [], dropped: [], pieces: [] };
  let failedOnce = false;
  const cache = new Map<string, string>();
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const deps: EngineDeps = {
    fileExists: async () => true,
    probe: async () => ({ durationSec: o.durationSec ?? 3600, hasAudio: o.hasAudio ?? true, ...(o.audioLang ? { audioLang: o.audioLang } : {}) }),
    findSidecars: async () => o.sidecars ?? [],
    listTracks: async () => o.tracks ?? [],
    readSidecar: async (p) => o.files?.[p] ?? makeCues(200, "Sidecar"),
    extractTrack: async (_p, t) => o.files?.[`embedded:${t.subIndex}`] ?? makeCues(200, "Embedded"),
    contentHash: async (p) => `hash:${p}`,
    transcribe: async (p) => {
      if (o.delayMs) await wait(o.delayMs);
      if (o.transcribeError) throw o.transcribeError;
      log.transcribe.push({ path: p.path, model: p.model });
      // each piece: asked before it is sent (nothing paid yet), then heard and paid
      const piece = (n: number): void => {
        p.signal.throwIfAborted();
        // (a piece's length is only known to a test that sets chunkSec; otherwise it counts as one second)
        if (p.beforeChunk && !p.beforeChunk(o.chunkSec ?? 1)) throw new Error(`piece ${n} not sent`);
        log.pieces.push(n);
        p.onChunk(n, 2, o.chunkSec, o.chunkCost);
        p.signal.throwIfAborted();
      };
      piece(1);
      o.afterPiece1?.();
      p.signal.throwIfAborted();
      const cues = makeCues(300, "Spoken");
      const words = cues.map((c) => ({ text: c.text, start: c.start, end: c.end }));
      if (o.firstPart) {
        const first = words.slice(0, 100);
        p.onFirstChunk?.({ words: first, language: o.spokenLanguage ?? "en", untilMs: (first[first.length - 1] as { end: number }).end + 400 });
        // the rest takes a moment: the first-minutes pass runs meanwhile
        await wait(30);
      }
      piece(2);
      return { cues, words, ...(o.spokenLanguage ? { language: o.spokenLanguage } : { language: "en" }), ...(o.transcribeCost !== undefined ? { costUsd: o.transcribeCost } : {}) };
    },
    translate: async (p) => {
      if (o.delayMs) await wait(o.delayMs);
      p.signal.throwIfAborted();
      log.translateCalls.push({ quick: !!p.quick, n: p.cues.length, prefilled: p.prefilled?.size ?? 0, priorBible: p.priorBible, checkpointDir: p.checkpointDir, resume: p.resume, model: p.model, reuseFrom: p.reuseFrom, maxUsd: p.maxUsd });
      if (p.quick && o.quickFails) throw new Error("quick notes failed");
      const failure = o.translateError?.(p.model);
      if (failure) throw failure;
      if (o.translateFailsOnce && !p.quick && !failedOnce) {
        failedOnce = true;
        throw new Error("the connection dropped");
      }
      log.translate.push({ from: p.from, to: p.to, n: p.cues.length, model: p.model });
      log.bibles.push(p.bible);
      p.onProgress(1, 3);
      p.onProgress(3, 3);
      const translated = p.cues.map((c) => ({ ...c, text: p.prefilled?.get(c.id) ?? `[${p.to}] ${c.text}` }));
      return { cues: translated, rawCues: translated, warnings: [], ...(o.storyNotes ? { bible: p.bible ?? { characters: [`for ${p.to}`] } } : p.quick ? { bible: { characters: ["quick"] } } : {}), ...(o.translateCost !== undefined ? { costUsd: o.translateCost } : {}) };
    },
    ...(o.search
      ? {
          search: async (p: { path: string; lang: string }) => {
            log.search.push({ path: p.path, lang: p.lang });
            if (o.search?.throws) throw new Error("site down");
            return { outcome: o.search?.result ? "found" : (o.search?.outcome ?? "nothing-found"), searchedAt: new Date().toISOString(), ...(o.search?.result ? { found: o.search.result } : {}) } as SearchReport;
          },
        }
      : {}),
    ...(o.online
      ? {
          online: {
            candidates: async () => o.online?.candidates ?? [],
            fetch: async (p: { candidateId: string; sync: boolean }) => {
              log.fetches.push({ id: p.candidateId, sync: p.sync });
              const wrong = o.online?.wrongLanguage?.[p.candidateId];
              if (wrong) throw new WrongLanguageError(wrong);
              const f = o.online?.files?.[p.candidateId];
              if (!f) throw new Error("not usable");
              return f;
            },
          },
        }
      : {}),
    ...(o.noCheckpoints ? {} : { dropCheckpoint: async (dir: string) => void log.dropped.push(dir) }),
    cacheGet: async (k) => cache.get(k),
    cachePut: async (k, v) => void cache.set(k, v),
    writeText: async (path, text) => {
      const err = o.writeError?.(path);
      if (err) throw err;
      log.writes.push({ path, text });
    },
    streamAudio: async (url, headers) => {
      log.stream.push({ url, headers });
      return { file: "C:\\work\\stream.ogg", cleanup: async () => undefined };
    },
    url: {
      meta: async (url) => ({ id: "vid1", title: "A Talk: Part 1", durationSec: 600, subtitles: [], autoCaptions: [], webpageUrl: url, ...o.urlMeta }),
      captions: async (_url, key) => {
        log.captions.push(key);
        return o.urlCues ?? makeCues(100, "Caption");
      },
      audio: async () => {
        log.audio += 1;
        return { file: "C:\\work\\audio.m4a", cleanup: async () => undefined };
      },
    },
  };
  return { deps, log, cache };
}

/**
 * The ladder tests are about what the engine does once the person has said yes: a request that names no source and does
 * not say "no" is taken as agreed, for whatever price the step has (a yes always carries a price: approvedUsd). Every
 * test of the consent gate itself names its source (consent.test.ts).
 */
export const ANY_PRICE = 1e9;
export function agreeByDefault(jobs: JobManager): JobManager {
  const create = jobs.create.bind(jobs);
  jobs.create = (req) => create(req.source === undefined && req.confirmPaid !== false ? { ...req, confirmPaid: true, approvedUsd: req.approvedUsd ?? ANY_PRICE } : req);
  return jobs;
}

export function makeManager(o: FakeOptions = {}, overrides: Partial<EngineContext> = {}, settings: Partial<Settings> = {}): { jobs: JobManager; log: FakeLog; cache: Map<string, string>; deps: EngineDeps } {
  const { deps, log, cache } = fakeDeps(o);
  const s: Settings = { ...defaultSettings(), subtitleLang: "bg", ...settings };
  const jobs = agreeByDefault(new JobManager({ deps, settings: () => s, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", ...overrides }));
  return { jobs, log, cache, deps };
}
