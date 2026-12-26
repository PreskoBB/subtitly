/**
 * Job engine: runs the cheapest-path-first ladder (see ladder.ts) for local files and for links, keeps the list of
 * jobs, and reports steps / cost / output in a shape the window and the VLC bridge can render.
 * All disk, ffmpeg, yt-dlp and model access goes through EngineDeps so the ladder is unit-testable without any of it.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { type Cue, type Word, buildCues, cleanCues, firstPartCues, normalizeLangCode, parseSubtitles, postProcessCues, reuseEarly, writeSrt } from "@subtitly/core";
import { ProcessError, type SidecarSubtitle, type SubtitleTrack, cacheKey } from "@subtitly/core/node";
import {
  CapError,
  ConfirmPaidError,
  DownloadLimitError,
  type FallbackOffer,
  type JobError,
  LiveStreamError,
  NoKeyError,
  NoAudioError,
  NoSourceError,
  OverBudgetError,
  PageSoundError,
  type PaidAsk,
  SourceMissingError,
  StreamFetchError,
  WrongLanguageError,
  YtdlpError,
  classifyError,
  offersFallback,
} from "./errors.js";
import { type EstimateRoute, estimateUsd, maxUsdFor, pricePerHour, translateUsdForText, usdToEur } from "./estimate.js";
import { FALLBACK_TRANSLATION_MODEL, TRANSLATION_MODELS, isKnownTranslationModel } from "./models.js";
import { NOT_FOUND_STALE_MS, ONLINE_RETRY_UNREACHABLE_MS, type RecordStore, type VideoRecord } from "./records.js";
import { SHIFT_LIMIT_MS, shiftCues } from "./shift.js";
import type { SpendLedger } from "./spend.js";
import { type Rung, buildLadder, isPlausibleSubtitle } from "./ladder.js";
import type { Settings } from "./settings.js";
import { AUDIO_MAX_SEC, type YtdlpMeta, planFromMeta, safeFileName } from "./ytdlp.js";

export type JobState = "queued" | "running" | "done" | "error" | "cancelled";
export type StepId = "find" | "search" | "read" | "translate" | "save";
export type StepState = "pending" | "active" | "done" | "skipped";
export type JobSource = "window" | "shell" | "vlc" | "api" | "extension" | "overlay";

/** A translatable message: the window renders `key` + `params` in the chosen language. */
export interface Msg {
  key: string;
  params?: Record<string, string | number>;
}

export interface StepInfo {
  id: StepId;
  state: StepState;
  detail?: Msg;
  /** 0..1 while the step is active and the engine knows how far it is. */
  progress?: number;
}

export interface JobInput {
  /**
   * file: a video on this PC; url: a page yt-dlp can read; stream: a media URL ffmpeg can read (from the browser extension);
   * cues: subtitles found on a page, to translate; page: a page the person watches in a browser (the overlay): the app
   * finds the video's stream itself, in its own hidden window. A page job keeps its title, never its address.
   */
  kind: "file" | "url" | "stream" | "cues" | "page";
  path?: string;
  url?: string;
  /** stream/cues from the extension: the page the video plays on (the stream URL itself changes between visits). */
  pageUrl?: string;
  title: string;
}

/** Which version of the subtitles a saved file is: the picker lists others and switches between them. */
export interface VersionTag {
  id: string;
  /** online: from a subtitle site; ai: made by Subtitly; file: next to / inside the film; previous: one the person replaced. */
  kind: "online" | "ai" | "file" | "previous";
  lang?: string;
  site?: string;
  pageUrl?: string;
  /** exact: made for this very file (fingerprint); release: same release; other: another release (timing is adjusted). */
  fit?: "exact" | "release" | "other";
  timing?: "in-sync" | "adjusted" | "uncertain";
}

/** What a subtitle site offers for this video, before anything is downloaded. */
export interface CandidateInfo {
  id: string;
  site: string;
  name: string;
  lang?: string;
  pageUrl?: string;
  fit: "exact" | "release" | "other";
  machineTranslated: boolean;
  hearingImpaired: boolean;
}

export interface FetchedVersion {
  cues: Cue[];
  lang: string;
  timing: "in-sync" | "adjusted" | "uncertain";
}

export interface VersionItem extends VersionTag {
  /** Release / file name as the site shows it. */
  name?: string;
  /** Two lines from the middle of the film. */
  preview?: string;
  current?: boolean;
  /** For an earlier choice: when it was replaced. */
  at?: number;
}

export interface VersionList {
  items: VersionItem[];
  /** Online versions in the target language that are not the one in use. */
  alternatives: number;
}

export interface JobOutput {
  path: string;
  cues: number;
  /** Which version this is (see VersionTag). */
  version?: VersionTag;
  /** Subtitles that came from a subtitle site: which one, and the page to see it on. */
  onlineSource?: { name: string; url?: string };
  /** False when the video's folder was not writable and the file went to the Subtitly folder. */
  besideVideo: boolean;
}

export type JobRoute = "existing" | "online" | "translate" | "transcribe" | "cached";

export interface Job {
  id: string;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  source: JobSource;
  input: JobInput;
  lang: string;
  /** The video exactly as the caller named it (VLC passes its own file:/// URI); the VLC bridge matches on it. */
  videoUri?: string;
  force: boolean;
  route?: JobRoute;
  steps: StepInfo[];
  costUsd: number;
  /** False when some call did not report its cost, so costUsd is a lower bound. */
  costKnown: boolean;
  /** About what this job will cost (USD), set before anything is spent. */
  estimateUsd?: number;
  /** The subtitles came from a site and their timing could not be checked against the sound: the window offers early/late nudges. */
  timingUncertain?: boolean;
  /** Total nudge applied to the saved file (ms, positive = later). */
  shiftMs?: number;
  /** Other online versions in the target language that the search saw (the picker's count). */
  alternatives?: number;
  /** Bumped when another version replaces the file: VLC loads the new file once for each number. */
  reloadSeq?: number;
  reloadAt?: number;
  /**
   * The first minutes are translated and saved while the rest of the film is still being heard: the file at `path`
   * holds subtitles up to `untilMs` and is replaced by the whole film when the job finishes.
   */
  partial?: { path: string; cues: number; untilMs: number; /** where it starts, when not at the video's start (the minutes a person is watching came first) */ fromMs?: number; besideVideo: boolean; /** when it was saved */ at: number };
  /** The person saw the price of the paid step and said yes (the window's price card, the extension's popup, the overlay). */
  confirmPaid?: boolean;
  /** The price (USD) the person said yes to: a paid step that would cost more asks again. Undefined: the caller showed its own price. */
  approvedUsd?: number;
  /** A translation model the person chose for this job (the offered fallback after a failed translation); else the one in Settings. */
  model?: string;
  /**
   * Where a link came from: "typed" = typed or pasted by the person in the window's link field, the only kind ever read
   * directly; "page" = anything else (the extension, the overlay, another program), a web page's word that goes through
   * safe-net. Set by the app when the job is made and copied from the original job on every resend (Try again,
   * Translate again, a card's button), never taken from the request that resends it.
   */
  urlOrigin?: "typed" | "page";
  /**
   * A manual way the person picked in the version list although human-made subtitles may exist: "translate" the
   * subtitles in another language, or "listen" to the sound and translate. The result is the AI version of the video.
   */
  way?: "translate" | "listen";
  output?: JobOutput;
  error?: JobError;
}

export interface CreateJobRequest {
  path?: string;
  url?: string;
  /** file:/// URI of the video (VLC). Converted to a path. */
  uri?: string;
  lang?: string;
  force?: boolean;
  source?: JobSource;
  /** Browser extension: a media (HLS/DASH/MP4) URL and the request headers the player used, as one "Name: value" per line. */
  streamUrl?: string;
  headers?: string;
  /** Browser extension: subtitles already found on the page (a <track>, HLS/DASH text, YouTube captions). */
  cues?: Cue[];
  sourceLang?: string;
  /** Page or video title, used for the file name and the translation prompt. */
  title?: string;
  /** The person has seen the price of the paid step and agrees. */
  confirmPaid?: boolean;
  /** The price (USD) that was shown with that yes: the job never pays for a step that costs more without asking again. */
  approvedUsd?: number;
  /** Translate with this model instead of the one in Settings (the fallback the window offered with its price). */
  model?: string;
  /** The window's link field: the person typed or pasted this link (a new request only; ignored with resendOf). */
  typed?: boolean;
  /** This request repeats that job (a card's button, Try again, Translate again): the link's origin is that job's. */
  resendOf?: string;
  /** A file job that skips the free rungs and makes the AI version the manual way (needs confirmPaid). */
  way?: "translate" | "listen";
  /**
   * The overlay's "from the sound": `url` is the page a browser plays the video on. The app opens it in its own hidden
   * window to find the stream. durationSec: the video's length as its player reports it (the price comes from it, and
   * only a stream of that length is listened to).
   */
  pageSound?: { durationSec?: number; /** where the person is in the video (seconds): the minutes from there are made first */ positionSec?: number };
  /**
   * A stream from the extension: how long the page's player says the video is. Work kept for a page is found by the
   * address AND this length, so the next episode at the same address never gets the last one's subtitles.
   */
  videoSec?: number;
}

/** A stream the app's page reader saw a page's player load: its address, what it is, and the headers the player sent. */
export interface PageStreamCandidate {
  url: string;
  kind: "hls" | "dash" | "media";
  role?: "master" | "media";
  /** The request headers the page's player sent for it, one "Name: value" per line (Referer, Origin, User-Agent, Cookie). */
  headers?: string;
}

/** What the page reader came back with: the streams it saw (best first) and what it noticed about the page. */
export interface PageReading {
  candidates: PageStreamCandidate[];
  /** The page's player asked the browser for a key system: a protected (DRM) video. */
  drm?: boolean;
  /**
   * Why the page gave no stream, as far as the reader can tell: blocked = it asks for a sign-in or a "not a robot" check
   * (or the site refused the request); failed = it did not open (an error page, no connection, the time limit);
   * local = its address is on this PC or the local network.
   */
  problem?: "blocked" | "failed" | "local";
}

/** How far a stream's length may be from the length the player reported and still be the same video. */
export const PAGE_LENGTH_SLACK = 0.02;
export const PAGE_LENGTH_SLACK_SEC = 3;
export const lengthFits = (sec: number, expectedSec: number): boolean => Math.abs(sec - expectedSec) <= Math.max(PAGE_LENGTH_SLACK_SEC, expectedSec * PAGE_LENGTH_SLACK);
/**
 * Is what plays on a page now the video that was heard there before? A player can change the episode without changing the
 * address, so the address alone does not say it: its length does, a second either way (the player's own number, which
 * moves by a fraction from one opening to the next). An unknown length says nothing against it.
 */
const PAGE_SAME_SEC = 1;
export const sameVideoLength = (a: number | undefined, b: number | undefined): boolean => !a || !b || Math.abs(Math.round(a) - Math.round(b)) <= PAGE_SAME_SEC;
/** The lengths a page's kept work may be under: the video's own first (new work is kept under it), then a second either way. */
const pageSecs = (durationSec: number | undefined): Array<number | undefined> => {
  if (!durationSec || !(durationSec > 0)) return [undefined];
  const sec = Math.round(durationSec);
  return [sec, sec - PAGE_SAME_SEC, sec + PAGE_SAME_SEC];
};
/** Did this fetch fail because the server could not be reached (no answer at all), as opposed to an answer that says no? */
function unreached(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 6; x = (x as { cause?: unknown }).cause, i++) {
    const code = String((x as { code?: unknown }).code ?? "");
    const text = String((x as { message?: unknown }).message ?? "");
    if (/^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) return true;
    if (/socket hang up|fetch failed|terminated|network (?:is )?unreachable|getaddrinfo|other side closed|timed out/i.test(text) && !/HTTP \d{3}/.test(text)) return true;
  }
  return false;
}

/** How many of a page's streams are measured at most (the best-ranked ones). */
const PAGE_PROBE_MAX = 8;
/** Without a length to compare with, a stream this long is the video itself (an advert or a trailer is the short one). */
const PAGE_LONG_SEC = 20 * 60;
/**
 * A watched video this long gets the minutes the person is at first: a part of the stream is fetched and heard at once
 * (from a little before where they are, to this far ahead) while the whole of it is still on its way.
 */
export const AHEAD_FROM_SEC = 10 * 60;
/** The first part is short, so that the first lines come soon (on a slow site every minute of it is megabytes). */
export const AHEAD_FIRST_SEC = 3 * 60;
/** Each further part: they follow one another while the whole stream is still on its way. */
export const AHEAD_SEC = 8 * 60;
export const AHEAD_BACK_SEC = 20;
/** When the whole stream's turn comes, the heard minutes should reach this far ahead of where the person is: one more part otherwise. */
export const AHEAD_KEEP_SEC = 6 * 60;
/**
 * Never more parts than this: 3 + 8 + 8 minutes. The parts' lines are translated quickly, with notes from the first part
 * only, and the finished subtitles keep them (nothing is translated twice); the rest of the film gets the full
 * translation with notes from the whole of it. A stream so slow that 19 minutes are not enough is waited for.
 */
export const AHEAD_MAX_PARTS = 3;
type StreamLength = number | "live" | "drm" | "unreadable" | "unreached" | "unknown";

/** What the version list offers besides the sites' files: the two manual ways, with their price before anything runs. */
export interface WayOptions {
  /** Subtitles in another language that can be translated: where they are, and their language. null: nothing to translate. */
  translate: { from?: string; where: "sidecar" | "embedded" | "online" } | null;
  /** The film has sound the app can listen to. */
  listen: boolean;
  translateUsd: number;
  listenUsd: number;
  /** The most each can cost (the yes is given for this). */
  translateMaxUsd?: number;
  listenMaxUsd?: number;
  durationSec?: number;
}

export interface SearchResult {
  cues: Cue[];
  /** The timing could not be checked against the sound: the window says so. */
  timingUncertain?: boolean;
  /** Language of the subtitles found (ISO 639-1). */
  lang?: string;
  /** Name of the site. */
  source: string;
  /** The page of that subtitle on the site, to show a link. */
  pageUrl?: string;
  candidateId?: string;
  fit?: "exact" | "release" | "other";
  timing?: "in-sync" | "adjusted" | "uncertain";
  /** Other target-language versions the search saw. */
  alternatives?: number;
}

/** What one online search did: the outcome and when it ran are kept on the video's record. */
export interface SearchReport {
  outcome: "found" | "nothing-found" | "sources-unavailable" | "no-usable-file";
  /** ISO time the search ran. */
  searchedAt: string;
  found?: SearchResult;
}

export interface TranscribeResult {
  cues: Cue[];
  words: Word[];
  language?: string;
  costUsd?: number;
}
export interface TranslateResult {
  cues: Cue[];
  costUsd?: number;
  warnings: string[];
  /** The chosen model refused or failed and the automatic fallback model did the work. */
  fallbackModel?: string;
  /** The story notes of the film (characters, tone), kept so a retry does not pay for them again. */
  bible?: unknown;
  /** The model's own lines before post-processing: the first-minutes pass hands these on, so they are not paid for twice. */
  rawCues?: Cue[];
}

/** What the first-minutes pass leaves for the full translation: its source cues, the model's lines and the quick notes. */
interface EarlyDone {
  source: Cue[];
  raw: Cue[];
  untilMs: number;
  bible?: unknown;
}

/** A stretch of a video that was heard before the whole of it was fetched: its words, in milliseconds of the video's own time. */
export interface HeardBefore {
  startSec: number;
  endSec: number;
  words: Word[];
  language?: string;
}

/** What listening ahead leaves for the rest of the job: the stretch, what it cost, and its quick translation. */
interface AheadDone {
  heard: HeardBefore;
  /** what the listening cost (part of what the yes covers for the whole video) */
  costUsd: number;
  /** ...and with its quick translation: everything the job had paid when only this was done */
  spentUsd: number;
  early?: EarlyDone;
  /** Other stretches of this video that an earlier job heard (and paid for) before it failed: not heard again either. */
  kept?: HeardBefore[];
  /** `heard` itself came from an earlier job too: nothing of it was paid by this one, so it takes nothing off its yes. */
  paidBefore?: boolean;
}

/** What the job's step says once some minutes are ready: the first ones, or the ones from where the person is. */
function partialDetail(p: { untilMs: number; fromMs?: number }): Msg {
  const minutes = Math.max(1, Math.round((p.untilMs - (p.fromMs ?? 0)) / 60_000));
  return m(p.fromMs && p.fromMs >= 60_000 ? "detail.nextMinutes" : "detail.firstMinutes", { minutes });
}

/** The first part of a film as the speech model returns it: its words, and where it ends. */
export interface FirstPart {
  words: Word[];
  language?: string;
  untilMs: number;
}

export interface EngineDeps {
  /** Is there an OpenRouter key? Asked before anything paid is downloaded (left out: the paid calls find out themselves). */
  hasKey?(): Promise<boolean>;
  fileExists(path: string): Promise<boolean>;
  /** audioLang: the language the file's sound is tagged with (ISO 639-1), when it says. */
  probe(path: string): Promise<{ durationSec: number; hasAudio: boolean; audioLang?: string }>;
  findSidecars(path: string): Promise<SidecarSubtitle[]>;
  listTracks(path: string): Promise<SubtitleTrack[]>;
  readSidecar(path: string): Promise<Cue[]>;
  extractTrack(path: string, track: SubtitleTrack): Promise<Cue[]>;
  contentHash(path: string): Promise<string>;
  /**
   * onChunk: a piece was heard and paid for: how much sound it held and what it cost (the running cost: a listening that
   * stops half-way still counts what it paid). beforeChunk: asked before each piece is sent; false = not sent.
   */
  transcribe(p: { path: string; model: string; workDir: string; signal: AbortSignal; onChunk: (done: number, total: number, chunkSec?: number, costUsd?: number) => void; beforeChunk?: (chunkSec: number) => boolean; onFirstChunk?: (part: FirstPart) => void; /** a stretch heard before (words in ms of the file's own time): not sent again, the rest is heard around it */ heard?: HeardBefore | HeardBefore[] }): Promise<TranscribeResult>;
  /**
   * ONLINE SUBTITLE SEARCH SLOT. Not built yet: another module (packages/core search + node/sync) will provide
   * `findSubtitles(videoPath, { targetLang })` here. Free, so the engine may call it again on later requests.
   * Left undefined, the step is skipped.
   */
  search?(p: { path: string; lang: string; durationSec: number; signal: AbortSignal }): Promise<SearchReport | undefined>;
  /** The picker: what the sites offer for this video (no download), and one version fetched, cleaned and (optionally) synced. */
  online?: {
    candidates(p: { path: string; lang: string; signal: AbortSignal }): Promise<CandidateInfo[]>;
    fetch(p: { path: string; candidateId: string; lang: string; sync: boolean; signal: AbortSignal }): Promise<FetchedVersion>;
  };
  translate(p: {
    bible?: unknown;
    cues: Cue[];
    from: string | undefined;
    to: string;
    title: string;
    model: string;
    signal: AbortSignal;
    onProgress: (done: number, total: number) => void;
    /** Where finished batches and the story notes are saved, so a crash or restart does not pay again. The folder is the job's own. */
    checkpointDir?: string;
    /** Use what the checkpoint folder holds (false for "Translate again"). Default true. */
    resume?: boolean;
    /** The first minutes of a film: small parallel batches, quick notes, nothing post-processed twice. */
    quick?: boolean;
    /** Cues already translated by the first-minutes pass (by cue id): kept, not sent again. */
    prefilled?: ReadonlyMap<number, string>;
    /** The quick notes the first minutes were translated with: the full notes keep their name renderings. */
    priorBible?: unknown;
    /** The checkpoint folder of an earlier run of these cues with another model: what it finished is reused, never paid again. */
    reuseFrom?: string;
    /**
     * What the person's yes still covers: the translation stops (OverBudgetError) instead of costing more. On every
     * failure the error says what the answers so far cost (paidUsd), so it is counted on the job and in the month.
     */
    maxUsd?: number;
  }): Promise<TranslateResult>;
  /** Forget a job's checkpoint folder once its result is safely saved. */
  dropCheckpoint?(dir: string): Promise<void>;
  cacheGet(key: string): Promise<string | undefined>;
  cachePut(key: string, text: string): Promise<void>;
  writeText(path: string, text: string): Promise<void>;
  /** `page`: the address came from a web page (the extension), not from the person: checked, and yt-dlp's site extractors only. */
  url: {
    meta(url: string, signal: AbortSignal, o?: { page?: boolean }): Promise<YtdlpMeta>;
    captions(url: string, key: string, auto: boolean, meta: YtdlpMeta, signal: AbortSignal, o?: { page?: boolean }): Promise<Cue[]>;
    /** Downloads the audio and returns the file plus a cleanup function. `lengthUnknown`: the person agreed to the capped price. */
    audio(url: string, meta: YtdlpMeta, signal: AbortSignal, o?: { page?: boolean; lengthUnknown?: boolean }): Promise<{ file: string; cleanup(): Promise<void> }>;
    /** The length (seconds) of a video whose site does not give it, measured from its media address; undefined when it cannot be. */
    length?(url: string, meta: YtdlpMeta, signal: AbortSignal, o?: { page?: boolean }): Promise<number | undefined>;
  };
  /**
   * Pulls the audio track of a media URL (HLS, DASH, MP4) with ffmpeg, sending the player's request headers. `from`: a web
   * page handed the address (with the page it is on): it goes through safe-net.ts (page-stream.ts), never ffmpeg's own fetch.
   */
  streamAudio(url: string, headers: string | undefined, workDir: string, signal: AbortSignal, from?: { pageUrl?: string }): Promise<{ file: string; cleanup(): Promise<void> }>;
  /**
   * A part of a page's stream (from startSec, durSec long) without fetching the rest: the file's first moment is startSec
   * of the video and its last endSec, both moved to a quiet moment nearby. Left out where it cannot be done: the whole
   * stream is then fetched before anything is heard.
   */
  streamWindow?(url: string, headers: string | undefined, workDir: string, signal: AbortSignal, from: { pageUrl?: string }, w: { startSec: number; durSec: number; /** start exactly there (the part before ended there) */ exactStart?: boolean }): Promise<{ file: string; startSec: number; endSec: number; cleanup(): Promise<void> }>;
  /**
   * The overlay's "from the sound": opens the page in the app's own hidden, muted window (the desktop app's page reader)
   * and says which streams its player loaded. `accept` is asked whenever new streams show up: the index of the one to
   * listen to ends the reading at once, undefined keeps it looking until its time limit. Left out where there is no such
   * window (a helper without the desktop app): the sound of a watched page is then never offered.
   */
  readPage?(pageUrl: string, o: { signal: AbortSignal; accept(candidates: PageStreamCandidate[]): Promise<number | undefined> }): Promise<PageReading>;
  /**
   * How long a page's stream is (seconds), through safe-net.ts and without fetching the film; undefined when it does not
   * say. Throws what streamAudio throws (a refused address, a live or protected stream, one that cannot be read).
   */
  streamLength?(url: string, headers: string | undefined, signal: AbortSignal, from: { pageUrl?: string }): Promise<number | undefined>;
}

export interface EngineContext {
  deps: EngineDeps;
  settings: () => Settings;
  workDir: () => string;
  outputDir: () => string;
  /** Replaces the translation model (tests). */
  translationModelFor?: (settings: Settings) => string;
  persistFile?: string;
  maxParallel?: number;
  now?: () => number;
  /** One record per video: what was found, what was paid for. Without it nothing is remembered between jobs. */
  records?: RecordStore;
  /** Month-to-date spending and the monthly cap (USD, 0 = no cap). */
  ledger?: SpendLedger;
  capUsd?: () => number;
}

export interface PrecheckResult {
  /** existing: free, subtitles already there; cached: done before; translate / transcribe: will use AI. */
  route: "existing" | "cached" | "translate" | "transcribe";
  estimateUsd: number;
  durationSec?: number;
  title: string;
  /** A translation of this video in this language was made before. */
  doneBefore?: { at: number; model: string; costUsd?: number };
  /** Free sources came up empty last time, and the paid listening never finished. */
  notFoundAt?: number;
  /** For route "cached": what "Translate again" would cost now. */
  redoUsd?: number;
  /** The free online subtitle search exists, so a paid route may turn out free. */
  online?: boolean;
  /** A job for the same video and language is running right now. */
  activeJobId?: string;
  /** The video's length could not be found out: estimateUsd is the most it can cost, for a video of at most this many hours. */
  cappedHours?: number;
  /** The most the paid route (maxUsd) or "Translate again" (redoMaxUsd) can cost: what a yes is given for. */
  maxUsd?: number;
  redoMaxUsd?: number;
}

const PIPELINE_VERSION = "1";
/**
 * Where "Translate found subtitles without asking" (Settings, off by default) applies: the person's own app (right-click,
 * VLC, the window). Never the extension or the overlay (they ask in their own way), never listening to the sound.
 */
const AUTO_TRANSLATE_SOURCES: ReadonlySet<string> = new Set(["shell", "vlc", "window"]);
/** A yes for "about X" also covers a step that comes out a hair dearer (rounding, a few more lines). */
const APPROVED_SLACK = 1.05;
const m = (key: string, params?: Record<string, string | number>): Msg => (params ? { key, params } : { key });

/**
 * The price route of listening: "listen" alone when the speech is known to be in the subtitle language already (no
 * translation follows), "free" when that speech was even heard before; else listening plus translating, or only the
 * translation when the speech was heard before.
 */
export function listenRoute(heardBefore: boolean, spoken: string | undefined, target: string): EstimateRoute {
  const same = !!spoken && (normalizeLangCode(spoken.split(/[-_]/)[0]) ?? spoken.toLowerCase()) === target;
  if (same) return heardBefore ? "free" : "listen";
  return heardBefore ? "translate" : "transcribe";
}

/** "file:///F:/a%20b/c.mp4" -> "F:\a b\c.mp4". Undefined for anything that is not a local file URI. */
export function fileUriToPath(uri: string): string | undefined {
  if (!/^file:\/\//i.test(uri)) return undefined;
  try {
    const u = new URL(uri);
    let p = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    if (u.host && u.host !== "localhost") p = `//${u.host}${p}`; // UNC share
    return p.replace(/\//g, "\\");
  } catch {
    return undefined;
  }
}

/**
 * A page address as the key of "the same page heard before": without the fragment and the tracking parameters a link
 * collects on the way (utm_*, fbclid, gclid...), so the same episode opened from another link is still the same page.
 * Anything else in the query stays (?v= names a YouTube video).
 */
export function normalizePageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^(utm_[a-z_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|si)$/i.test(k)) u.searchParams.delete(k);
    return u.href;
  } catch {
    return raw;
  }
}

/**
 * A result made earlier (kept in the cache; only AI-made subtitles are kept there) is laid out again with today's line-breaking rules when it
 * is reused: the timing and the words are untouched, so an older file's flaws (a line starting with "ли") are not handed out again.
 */
export function relayout(cues: Cue[], lang: string): Cue[] {
  return cues.length ? postProcessCues(cues, { lang, keepTiming: true }) : cues;
}

/** The advertisement / credit cues of subtitle sites removed (never down to nothing). */
export function withoutAdverts(cues: Cue[]): Cue[] {
  if (cues.length === 0) return cues;
  const r = cleanCues(cues).cues;
  return r.length >= Math.min(8, cues.length) ? r : cues;
}

/** How long the cues last, seconds (the length of the video as far as its words go). */
export const cueSpanSec = (cues: readonly Cue[]): number => (cues.length ? Math.max(...cues.map((c) => c.end)) / 1000 : 0);

/** Cues from the outside (the extension): numbers in ms, plain text, bounded in count and size. */
export function sanitizeCues(raw: readonly unknown[]): Cue[] {
  const out: Cue[] = [];
  for (const c of raw.slice(0, 20_000)) {
    if (!c || typeof c !== "object") continue;
    const o = c as Record<string, unknown>;
    const start = Number(o.start);
    const end = Number(o.end);
    const text = typeof o.text === "string" ? o.text.replace(/\u0000/g, "").slice(0, 600).trim() : "";
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !text) continue;
    out.push({ id: out.length + 1, start: Math.round(start), end: Math.round(end), text });
  }
  return out;
}

const SAVE_FALLBACK_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOENT", "EBUSY"]);

export function freshSteps(): StepInfo[] {
  return (["find", "search", "read", "translate", "save"] as const).map((id) => ({ id, state: "pending" as StepState }));
}

export class JobManager {
  private jobs: Job[] = [];
  private readonly controllers = new Map<string, AbortController>();
  /** Per-job data that is too big or too private for jobs.json: page subtitles, stream headers. */
  private readonly extra = new Map<string, { cues?: Cue[]; sourceLang?: string; headers?: string; videoSec?: number }>();
  /**
   * The page of each "page" job (the overlay's from-the-sound) and the length its player reported: in memory only. The
   * address of what a person watches is never written to jobs.json; after a restart such a job cannot be sent again
   * from the window (the video's own card can).
   */
  private readonly pages = new Map<string, { url: string; durationSec?: number; positionSec?: number }>();
  /** What a page job heard ahead of the whole stream: kept while the job runs, so a second fetch of the stream does not hear it again. */
  private readonly aheads = new Map<string, AheadDone>();
  private readonly running = new Set<Promise<void>>();
  /** Checkpoint folders of each running job: removed when the job has finished and saved its result. */
  private readonly checkpoints = new Map<string, string[]>();
  /** The length each running job's price was worked out from (the fallback model's price uses the same). */
  private readonly durations = new Map<string, number>();
  /** A translation that failed with a model that has a fallback: the offer the job's error carries. */
  private readonly fallbacks = new Map<string, FallbackOffer>();
  /** The route each running job's price was worked out for (whether a translation follows the listening). */
  private readonly routes = new Map<string, EstimateRoute>();
  private readonly queue: (() => void)[] = [];
  private active = 0;
  private listeners = new Set<(job: Job) => void>();
  private saving: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly ctx: EngineContext) {
    this.now = ctx.now ?? (() => Date.now());
  }

  // ------------------------------------------------------------------ list

  async load(): Promise<void> {
    if (!this.ctx.persistFile) return;
    try {
      const raw = JSON.parse(await readFile(this.ctx.persistFile, "utf8")) as Job[];
      this.jobs = raw
        .filter((j) => j && typeof j.id === "string" && Array.isArray(j.steps))
        .map((j) => (j.state === "running" || j.state === "queued" ? { ...j, state: "cancelled" as JobState, finishedAt: j.finishedAt ?? this.now() } : j));
    } catch {
      this.jobs = [];
    }
  }

  list(): Job[] {
    return [...this.jobs].sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  subscribe(fn: (job: Job) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolves when every started job has finished (tests, shutdown). */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  // ------------------------------------------------------------------ commands

  /**
   * A resend repeats the earlier job's OWN source: its file, or its link (a stream's or a page's address counts as the
   * page's link). Whatever address or file the resending request names is ignored, so a request can never pair an
   * earlier job's "typed" origin with another address. A resend of a job that is gone keeps the request's source, as a
   * page's (originOf).
   */
  private resendSource<T extends { path?: string; uri?: string; url?: string; streamUrl?: string; cues?: Cue[]; resendOf?: string; pageSound?: { durationSec?: number }; title?: string }>(req: T): T {
    const orig = req.resendOf !== undefined ? this.get(req.resendOf) : undefined;
    if (!orig) return req;
    const { path: _p, uri: _u, url: _l, streamUrl: _s, cues: _c, ...rest } = req;
    if (orig.input.kind === "file") return { ...rest, path: orig.input.path, ...(orig.videoUri ? { uri: orig.videoUri } : {}) } as T;
    if (orig.input.kind === "page") {
      // the same page again, found the same way (its address is only in memory: gone after a restart)
      const page = this.pages.get(orig.id);
      return { ...rest, ...(page ? { url: page.url } : {}), pageSound: page?.durationSec ? { durationSec: page.durationSec } : {}, title: orig.input.title } as T;
    }
    const link = orig.input.kind === "url" ? orig.input.url : (orig.input.pageUrl ?? orig.input.url);
    return { ...rest, ...(link ? { url: link } : {}) } as T;
  }

  create(request: CreateJobRequest): Job {
    const req = this.resendSource(request);
    const lang = normalizeLangCode(req.lang) ?? req.lang?.toLowerCase() ?? this.ctx.settings().subtitleLang;
    const path = req.path ?? (req.uri ? fileUriToPath(req.uri) : undefined);
    const url = req.url?.trim();
    const streamUrl = req.streamUrl?.trim();
    // subtitles from the outside (the browser extension) lose the subtitle sites' advertisement cues too, before anything is translated and paid for
    const given = Array.isArray(req.cues) ? withoutAdverts(sanitizeCues(req.cues)) : [];
    const title = (req.title ?? "").trim().slice(0, 200);
    let input: JobInput;
    const pageSound = !path && req.pageSound ? req.pageSound : undefined;
    if (path) input = { kind: "file", path, title: basename(path, extname(path)) };
    else if (pageSound) input = { kind: "page", title: title || "video" };
    else if (given.length > 0) input = { kind: "cues", title: title || "subtitles", ...(url ? { pageUrl: url } : {}) };
    else if (streamUrl) input = { kind: "stream", url: streamUrl, title: title || "video", ...(url ? { pageUrl: url } : {}) };
    else input = { kind: "url", url, title: title || url || "" };

    const streamSec = typeof req.videoSec === "number" && Number.isFinite(req.videoSec) && req.videoSec > 0 ? req.videoSec : undefined;
    // one job per video + language: a second click joins the running one (for extension jobs the page is the video)
    const same = this.jobs.find(
      (j) =>
        (j.state === "running" || j.state === "queued") &&
        j.lang === lang &&
        j.input.kind === input.kind &&
        (path ? j.input.path === path : !!url && (j.input.url === url || (j.input.pageUrl === url && sameVideoLength(this.extra.get(j.id)?.videoSec, streamSec)) || (this.pages.get(j.id)?.url === url && sameVideoLength(this.pages.get(j.id)?.durationSec, pageSound?.durationSec)))),
    );
    if (same) return same;

    const job: Job = {
      id: randomUUID().slice(0, 8),
      state: "queued",
      createdAt: this.now(),
      source: req.source ?? "api",
      input,
      lang,
      force: !!req.force,
      ...(req.confirmPaid ? { confirmPaid: true } : {}),
      ...(req.confirmPaid && typeof req.approvedUsd === "number" && Number.isFinite(req.approvedUsd) && req.approvedUsd >= 0 ? { approvedUsd: req.approvedUsd } : {}),
      ...(req.model && isKnownTranslationModel(req.model) ? { model: req.model } : {}),
      ...(input.kind === "url" ? { urlOrigin: this.originOf(req, url) } : {}),
      ...(path && (req.way === "translate" || req.way === "listen") ? { way: req.way } : {}),
      steps: freshSteps(),
      costUsd: 0,
      costKnown: true,
    };
    if (req.uri) job.videoUri = req.uri;
    if (input.kind !== "file") (job.steps.find((x) => x.id === "search") as StepInfo).state = "skipped";
    this.jobs.push(job);
    this.trim();
    if (input.kind === "cues") this.extra.set(job.id, { cues: given, sourceLang: normalizeLangCode(req.sourceLang) });
    if (input.kind === "stream") this.extra.set(job.id, { headers: req.headers, ...(streamSec ? { videoSec: streamSec } : {}) });
    if (input.kind === "page") {
      const sec = Number(pageSound?.durationSec);
      const at = Number(pageSound?.positionSec);
      if (url) this.pages.set(job.id, { url, ...(Number.isFinite(sec) && sec > 0 ? { durationSec: sec } : {}), ...(Number.isFinite(at) && at > 0 ? { positionSec: at } : {}) });
      if (!url || !/^https?:\/\//i.test(url)) {
        this.fail(job, new NoSourceError());
        return job;
      }
    }

    if (input.kind === "url" && !url) {
      this.fail(job, new NoSourceError());
      return job;
    }
    if ((input.kind === "url" || input.kind === "stream") && !/^https?:\/\//i.test(input.url ?? "")) {
      this.fail(job, new NoSourceError());
      return job;
    }
    // The person answered a price question (the yes arrives as a new job that repeats the asking one): the question's
    // own line leaves the list. It was never more than a question, and left there it reads "Waiting for your OK" next
    // to the finished subtitles of the same film.
    const asked = request.resendOf !== undefined && request.confirmPaid ? this.get(request.resendOf) : undefined;
    if (asked && asked.id !== job.id && asked.state === "error" && asked.error?.code === "confirmPaid" && !asked.output && asked.lang === job.lang) this.remove(asked.id);
    this.emit(job);
    this.schedule(job);
    return job;
  }

  /**
   * Where a new job's link came from (fail closed): a resend keeps the origin of the job it repeats (one that is gone
   * counts as a page's), whatever the resending request says; otherwise "typed" only when the window's link field says
   * so AND no job already had that link from a page (a page's address does not become "typed" by being sent again).
   */
  private originOf(req: CreateJobRequest, url: string | undefined): "typed" | "page" {
    if (req.resendOf !== undefined) return this.get(req.resendOf)?.urlOrigin === "typed" ? "typed" : "page";
    if (req.typed !== true || req.source !== "window") return "page";
    return this.jobs.some((j) => j.input.kind === "url" && j.input.url === url && j.urlOrigin !== "typed") ? "page" : "typed";
  }

  cancel(id: string): boolean {
    const c = this.controllers.get(id);
    const job = this.get(id);
    if (!job) return false;
    if (job.state === "queued") {
      job.state = "cancelled";
      job.finishedAt = this.now();
      this.emit(job);
      return true;
    }
    if (!c) return false;
    c.abort();
    return true;
  }

  // ------------------------------------------------------------------ versions: the picker

  private tag(job: Job, version: VersionTag): void {
    if (job.output) job.output.version = version;
  }

  private readonly versionBusy = new Set<string>();
  private readonly candidateMemo = new Map<string, { at: number; list: CandidateInfo[] }>();
  private readonly previewMemo = new Map<string, string>();

  /** Two lines from the middle of the film, so a version can be judged at a glance. */
  private previewOf(cues: readonly Cue[], durationSec?: number): string {
    if (cues.length === 0) return "";
    const mid = durationSec && durationSec > 0 ? durationSec * 500 : (cues[cues.length - 1] as Cue).end / 2;
    let i = cues.findIndex((c) => c.start >= mid);
    if (i < 0) i = Math.max(0, cues.length - 2);
    const lines = cues
      .slice(i, i + 3)
      .flatMap((c) => c.text.split("\n"))
      .map((l) => l.replace(/<[^>]+>/g, "").trim())
      .filter(Boolean);
    return lines.slice(0, 2).join("\n");
  }

  private fileJob(id: string): { job: Job; path: string } {
    const job = this.get(id);
    if (!job || job.state !== "done" || !job.output || job.input.kind !== "file" || !job.input.path) throw new Error("no versions here");
    return { job, path: job.input.path };
  }

  /** A file that turned out to be in the wrong language is taken out of the remembered list: never shown, never tried again. */
  private dropCandidate(hash: string, lang: string, candidateId: string): void {
    const hit = this.candidateMemo.get(`${hash}|${lang}`);
    if (hit) hit.list = hit.list.filter((c) => c.id !== candidateId);
  }

  /** What the sites offer for this video in the target language, best first. Kept for ten minutes; a failed search is not kept. */
  private async candidatesFor(job: Job, hash: string, path: string, signal: AbortSignal): Promise<CandidateInfo[]> {
    const online = this.ctx.deps.online;
    if (!online) return [];
    const key = `${hash}|${job.lang}`;
    const hit = this.candidateMemo.get(key);
    if (hit && this.now() - hit.at < 10 * 60_000) return hit.list;
    let list: CandidateInfo[];
    try {
      list = (await online.candidates({ path, lang: job.lang, signal })).filter((c) => !c.lang || c.lang === job.lang);
    } catch (e) {
      if (signal.aborted) throw e;
      return [];
    }
    this.candidateMemo.set(key, { at: this.now(), list });
    return list;
  }

  /** The versions of this film's subtitles: the one in use first, then other sites' files, the AI-made one, earlier choices. */
  async versions(id: string): Promise<VersionList> {
    const { job, path } = this.fileJob(id);
    const { deps } = this.ctx;
    const signal = AbortSignal.timeout(90_000);
    const hash = await deps.contentHash(path);
    const rec = await this.ctx.records?.get(hash);
    const current = job.output?.version;
    const items: VersionItem[] = [];

    const here: VersionItem = { ...(current ?? { id: "file", kind: "file" as const }), lang: current?.lang ?? job.lang, current: true };
    try {
      here.preview = this.previewOf(await deps.readSidecar((job.output as JobOutput).path), rec?.durationSec);
    } catch {
      /* no preview */
    }
    items.push(here);

    const others = (await this.candidatesFor(job, hash, path, signal)).filter((c) => `online:${c.id}` !== current?.id).slice(0, 8);
    const online = deps.online;
    const previews = new Array<string | undefined>(others.length);
    const wrongLanguage = new Set<string>();
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        const c = others[i];
        if (!c || !online) return;
        const memo = this.previewMemo.get(`${hash}|${c.id}`);
        if (memo !== undefined) {
          previews[i] = memo;
          continue;
        }
        try {
          const got = await online.fetch({ path, candidateId: c.id, lang: job.lang, sync: false, signal });
          const text = this.previewOf(got.cues, rec?.durationSec);
          this.previewMemo.set(`${hash}|${c.id}`, text);
          previews[i] = text;
        } catch (e) {
          // a file that cannot be fetched simply has no preview; one in the wrong language is not offered at all
          if (e instanceof WrongLanguageError) wrongLanguage.add(c.id);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    for (const cid of wrongLanguage) this.dropCandidate(hash, job.lang, cid);
    others.forEach((c, i) => {
      if (wrongLanguage.has(c.id)) return;
      items.push({ id: `online:${c.id}`, kind: "online", lang: c.lang ?? job.lang, site: c.site, name: c.name, fit: c.fit, ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}), ...(previews[i] ? { preview: previews[i] } : {}) });
    });

    const ai = rec?.translations[job.lang];
    if (ai && current?.kind !== "ai") {
      const text = await deps.cacheGet(ai.resultKey);
      if (text) items.push({ id: "ai", kind: "ai", lang: job.lang, preview: this.previewOf(parseSubtitles(text, "x.srt"), rec?.durationSec) });
    }
    for (const p of rec?.previous ?? []) {
      const text = await deps.cacheGet(p.key);
      if (!text) continue;
      const was = (p.tag ?? {}) as Partial<VersionTag>;
      items.push({ ...was, id: `prev:${p.at}`, kind: "previous", lang: p.lang, at: p.at, preview: this.previewOf(parseSubtitles(text, "x.srt"), rec?.durationSec) });
    }
    const alternatives = others.length - wrongLanguage.size;
    if (job.alternatives !== alternatives) {
      job.alternatives = alternatives;
      this.persist();
      this.emit(job);
    }
    return { items, alternatives };
  }

  /** The subtitle file the AI version is about to replace is kept (in the cache, on the video's record), one tap away. */
  private async stashFromDisk(job: Job, hash: string, videoPath: string): Promise<void> {
    const { deps } = this.ctx;
    const target = join(dirname(videoPath), `${basename(videoPath, extname(videoPath))}.${job.lang}.srt`);
    try {
      const cues = await deps.readSidecar(target);
      if (cues.length === 0) return;
      // what that file is, when an earlier job of this video made it (a site's file, the person's own file next to the film)
      const prior = this.jobs.filter((j) => j !== job && j.state === "done" && j.input.path === videoPath && j.lang === job.lang && j.output).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
      const tag: VersionTag = prior?.output?.version ?? { id: "file", kind: "file", lang: job.lang };
      const at = this.now();
      const key = await this.cacheKeyFor({ kind: "previous", hash, lang: job.lang, at });
      await deps.cachePut(key, writeSrt(cues));
      await this.note(hash, job.input.title, (r) => {
        r.previous = [{ at, lang: job.lang, key, tag }, ...(r.previous ?? []).filter((p) => (p.tag as VersionTag | undefined)?.id !== tag.id)].slice(0, 5);
      });
    } catch {
      /* no file to keep (or it cannot be read): the AI version simply has nothing to go back to */
    }
  }

  /** The file being replaced is kept (in the cache, listed on the video's record) so the person can go back to it. */
  private async stashCurrent(job: Job, hash: string): Promise<void> {
    const out = job.output;
    if (!out) return;
    try {
      const cues = await this.ctx.deps.readSidecar(out.path);
      const at = this.now();
      const key = await this.cacheKeyFor({ kind: "previous", hash, lang: job.lang, at });
      await this.ctx.deps.cachePut(key, writeSrt(cues));
      await this.note(hash, job.input.title, (r) => {
        const tag = out.version;
        r.previous = [{ at, lang: job.lang, key, ...(tag ? { tag } : {}) }, ...(r.previous ?? []).filter((p) => !tag || (p.tag as VersionTag | undefined)?.id !== tag.id)].slice(0, 5);
      });
    } catch {
      /* the old file stays on disk anyway until it is overwritten; losing the copy only costs the way back */
    }
  }

  /** "Use this": fetch, clean and sync the chosen version, save it as the video's subtitle file, load it into VLC. */
  async useVersion(id: string, versionId: string): Promise<Job> {
    const { job, path } = this.fileJob(id);
    if (this.versionBusy.has(id)) throw new Error("busy");
    this.versionBusy.add(id);
    try {
      const { deps } = this.ctx;
      const signal = AbortSignal.timeout(120_000);
      const hash = await deps.contentHash(path);
      const rec = await this.ctx.records?.get(hash);
      let cues: Cue[];
      let tag: VersionTag;
      let origin: { name: string; url?: string } | undefined;
      if (versionId.startsWith("online:")) {
        const cid = versionId.slice(7);
        const online = deps.online;
        if (!online) throw new Error("no search");
        const info = (await this.candidatesFor(job, hash, path, signal)).find((c) => c.id === cid);
        let got: FetchedVersion;
        try {
          got = await online.fetch({ path, candidateId: cid, lang: job.lang, sync: true, signal });
        } catch (e) {
          if (e instanceof WrongLanguageError) this.dropCandidate(hash, job.lang, cid);
          throw e;
        }
        if (!isPlausibleSubtitle(got.cues, rec?.durationSec ?? 0)) throw new Error("not a usable subtitle");
        cues = got.cues;
        tag = { id: versionId, kind: "online", lang: got.lang, ...(info ? { site: info.site, fit: info.fit, ...(info.pageUrl ? { pageUrl: info.pageUrl } : {}) } : {}), timing: got.timing };
        if (info) origin = { name: info.site, ...(info.pageUrl ? { url: info.pageUrl } : {}) };
      } else if (versionId === "ai") {
        const t = rec?.translations[job.lang];
        const text = t ? await deps.cacheGet(t.resultKey) : undefined;
        if (!text) throw new Error("no AI version");
        cues = parseSubtitles(text, "x.srt");
        tag = { id: "ai", kind: "ai", lang: job.lang };
      } else if (versionId.startsWith("prev:")) {
        const p = rec?.previous?.find((x) => `prev:${x.at}` === versionId);
        const text = p ? await deps.cacheGet(p.key) : undefined;
        if (!p || !text) throw new Error("no such earlier version");
        cues = parseSubtitles(text, "x.srt");
        const was = (p.tag ?? {}) as Partial<VersionTag>;
        tag = { ...was, id: was.id ?? versionId, kind: was.kind ?? "file", lang: p.lang };
        const site = was.site;
        if (site) origin = { name: site, ...(was.pageUrl ? { url: was.pageUrl } : {}) };
      } else {
        throw new Error("unknown version");
      }
      if (cues.length === 0) throw new Error("empty subtitles");
      await this.stashCurrent(job, hash);
      await this.save(job, path, cues);
      if (job.output) {
        if (origin) job.output.onlineSource = origin;
        job.output.version = tag;
      }
      job.shiftMs = 0;
      if (tag.timing === "uncertain") job.timingUncertain = true;
      else delete job.timingUncertain;
      job.reloadSeq = (job.reloadSeq ?? 0) + 1;
      job.reloadAt = this.now();
      this.persist();
      this.emit(job);
      return job;
    } finally {
      this.versionBusy.delete(id);
    }
  }

  /**
   * The manual ways for a finished file job: which ones exist for this video, and what each costs (shown before the person
   * agrees). "Translate" needs subtitles in another language next to the film, inside it, or on the subtitle sites.
   */
  async ways(id: string): Promise<WayOptions> {
    const { job, path } = this.fileJob(id);
    const { deps } = this.ctx;
    const signal = AbortSignal.timeout(60_000);
    const s = this.ctx.settings();
    const models = { translationModel: s.translationModel, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass };
    const [info, sidecars, tracks] = await Promise.all([deps.probe(path), deps.findSidecars(path), deps.listTracks(path).catch(() => [] as SubtitleTrack[])]);
    const hash = await deps.contentHash(path);
    const out: WayOptions = { translate: null, listen: info.hasAudio, translateUsd: estimateUsd("translate", info.durationSec, models), listenUsd: 0, ...(info.durationSec > 0 ? { durationSec: info.durationSec } : {}) };
    out.listenUsd = estimateUsd((await this.routeOfListening(hash, info.audioLang, job.lang)).route, info.durationSec, models);
    out.translateMaxUsd = maxUsdFor(out.translateUsd);
    out.listenMaxUsd = maxUsdFor(out.listenUsd);
    const rung = buildLadder({ targetLang: job.lang, sidecars, tracks, force: true }).find((r) => r.action === "translate-sidecar" || r.action === "translate-embedded");
    if (rung && (rung.action === "translate-sidecar" || rung.action === "translate-embedded")) out.translate = { ...(rung.from ? { from: rung.from } : {}), where: rung.action === "translate-sidecar" ? "sidecar" : "embedded" };
    else if (deps.online) {
      try {
        const all = await deps.online.candidates({ path, lang: job.lang, signal });
        const other = all.filter((c) => c.lang && c.lang !== job.lang && !c.machineTranslated).sort((a, b) => Number(b.lang === "en") - Number(a.lang === "en"))[0];
        if (other) out.translate = { ...(other.lang ? { from: other.lang } : {}), where: "online" };
      } catch {
        /* the sites being down only means there is nothing to offer from them */
      }
    }
    // already the AI version made that way: not offered again
    const cur = job.output?.version;
    if (cur?.kind === "ai" && job.route === "translate") out.translate = null;
    if (cur?.kind === "ai" && job.route === "transcribe") out.listen = false;
    return out;
  }

  /**
   * A manual way (the person saw the price and agreed): translate the subtitles in another language, or listen to the
   * sound and translate. Runs as a job of its own; its result is the video's AI version, and the file it replaces is kept
   * as an earlier version, so the person can switch to it and back.
   */
  private async runWay(job: Job, signal: AbortSignal): Promise<void> {
    const { deps } = this.ctx;
    const path = job.input.path as string;
    this.step(job, "find", "active");
    if (!(await deps.fileExists(path))) throw new SourceMissingError(path);
    this.step(job, "search", "skipped");
    const [info, sidecars, tracks] = await Promise.all([deps.probe(path), deps.findSidecars(path), deps.listTracks(path).catch(() => [] as SubtitleTrack[])]);
    const hash = await deps.contentHash(path);
    const resultKey = await this.cacheKeyFor({ kind: "result", hash, lang: job.lang, models: this.modelNames(job) });
    // never spends before the person has seen the price and agreed (and the price of the step is checked again below)
    if (!job.confirmPaid) throw new ConfirmPaidError(job.estimateUsd);
    let cues: Cue[];
    if (job.way === "translate") {
      let source: { cues: Cue[]; from: string | undefined; detail: Msg } | undefined;
      for (const rung of buildLadder({ targetLang: job.lang, sidecars, tracks, force: true })) {
        if (rung.action !== "translate-sidecar" && rung.action !== "translate-embedded") continue;
        const got = await this.readRung(rung, path, deps).catch(() => [] as Cue[]);
        if (!isPlausibleSubtitle(got, info.durationSec)) continue;
        source = { cues: got, from: rung.from, detail: rung.from ? m(rung.action === "translate-sidecar" ? "detail.translateSidecar" : "detail.translateEmbedded", { lang: rung.from }) : m("detail.translateUnknown") };
        break;
      }
      if (!source && deps.online) {
        const all = await deps.online.candidates({ path, lang: job.lang, signal }).catch(() => []);
        const others = all.filter((c) => c.lang && c.lang !== job.lang && !c.machineTranslated).sort((a, b) => Number(b.lang === "en") - Number(a.lang === "en"));
        for (const c of others.slice(0, 3)) {
          try {
            const got = await deps.online.fetch({ path, candidateId: c.id, lang: job.lang, sync: true, signal });
            if (!isPlausibleSubtitle(got.cues, info.durationSec)) continue;
            source = { cues: got.cues, from: got.lang, detail: m("detail.onlineTranslate", { lang: got.lang, source: c.site }) };
            break;
          } catch {
            /* the next file */
          }
        }
      }
      if (!source) throw new Error("There are no subtitles in another language to translate.");
      job.route = "translate";
      this.step(job, "find", "done");
      this.step(job, "read", "done", source.detail);
      this.setEstimate(job, "translate", Math.max(info.durationSec, cueSpanSec(source.cues)), source.cues);
      await this.gate(job, { kind: "translate", ...(source.from ? { from: source.from } : {}) });
      cues = await this.translate(job, source.cues, source.from, deps, signal, hash);
    } else {
      job.route = "transcribe";
      this.step(job, "find", "done");
      if (!info.hasAudio) throw new NoAudioError();
      if (!(info.durationSec > 0)) throw new ProcessError("the length of the video cannot be read, so its price cannot be shown", null, "");
      const { route, heard } = await this.routeOfListening(hash, info.audioLang, job.lang);
      const have = route === "free" || route === "translate";
      this.setEstimate(job, route, info.durationSec);
      if (route === "translate") await this.gate(job, { kind: "translate", where: "heard", ...(heard ? { from: heard } : {}) });
      else if (route !== "free") await this.gate(job, { kind: "listen" });
      // the person chose to listen (subtitles may well exist): a neutral line, never "No subtitles found"
      this.step(job, "read", "active", m(have ? "detail.transcriptReused" : "detail.listenChosen"));
      const { cues: spoken, language } = await this.transcribeWithCache(job, path, hash, deps, signal, undefined, undefined, { listenOk: !have });
      this.step(job, "read", "done", m(have ? "detail.transcriptReused" : "detail.listenChosen"));
      const spokenLang = normalizeLangCode(language);
      cues = spoken;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else {
        if (route === "listen") this.askHeardTranslation(job, spokenLang, info.durationSec);
        this.checkCap(job);
        cues = await this.translate(job, spoken, spokenLang, deps, signal, hash);
      }
    }
    await deps.cachePut(resultKey, writeSrt(cues));
    await this.recordTranslation(job, hash, cues, resultKey);
    await this.stashFromDisk(job, hash, path);
    await this.save(job, path, cues);
    this.tag(job, { id: "ai", kind: "ai", lang: job.lang });
  }

  /** "Try the next one": the next online version after the one in use, skipping files that do not work. */
  async useNext(id: string): Promise<Job> {
    const { job, path } = this.fileJob(id);
    const hash = await this.ctx.deps.contentHash(path);
    const list = await this.candidatesFor(job, hash, path, AbortSignal.timeout(60_000));
    const at = list.findIndex((c) => `online:${c.id}` === job.output?.version?.id);
    for (const c of list.slice(at + 1)) {
      try {
        return await this.useVersion(id, `online:${c.id}`);
      } catch {
        /* the next one */
      }
    }
    throw new Error("no next version");
  }

  /**
   * "Subtitles early/late?": move the saved file by deltaMs (positive = later). The total is kept on the job. Works on the
   * file as it is on disk, so a second nudge adds to the first.
   */
  async shift(id: string, deltaMs: number): Promise<Job> {
    const job = this.get(id);
    if (!job?.output || job.state !== "done") throw new Error("nothing to shift");
    const total = Math.max(-SHIFT_LIMIT_MS, Math.min(SHIFT_LIMIT_MS, (job.shiftMs ?? 0) + deltaMs));
    const delta = total - (job.shiftMs ?? 0);
    if (delta === 0) return job;
    const cues = await this.ctx.deps.readSidecar(job.output.path);
    const moved = shiftCues(cues, delta);
    await this.ctx.deps.writeText(job.output.path, "\ufeff" + writeSrt(moved));
    job.shiftMs = total;
    job.output.cues = moved.length;
    this.persist();
    this.emit(job);
    return job;
  }

  remove(id: string): boolean {
    const job = this.get(id);
    if (!job || job.state === "running" || job.state === "queued") return false;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.pages.delete(id);
    this.persist();
    return true;
  }

  // ------------------------------------------------------------------ scheduling

  private schedule(job: Job): void {
    const start = (): void => {
      this.active += 1;
      const p = this.run(job).finally(() => {
        this.active -= 1;
        this.running.delete(p);
        this.queue.shift()?.();
      });
      this.running.add(p);
    };
    if (this.active < (this.ctx.maxParallel ?? 2)) start();
    else this.queue.push(() => (job.state === "queued" ? start() : this.queue.shift()?.()));
  }

  private trim(): void {
    const done = this.jobs.filter((j) => j.state !== "running" && j.state !== "queued").sort((a, b) => b.createdAt - a.createdAt);
    for (const old of done.slice(40)) {
      this.jobs = this.jobs.filter((j) => j.id !== old.id);
      this.pages.delete(old.id);
    }
  }

  private emit(job: Job): void {
    for (const fn of this.listeners) {
      try {
        fn(job);
      } catch {
        /* a broken listener must not stop a job */
      }
    }
    this.persist();
  }

  private persist(): void {
    const file = this.ctx.persistFile;
    if (!file) return;
    const snapshot = JSON.stringify(this.jobs);
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, snapshot, "utf8");
        await rename(`${file}.tmp`, file);
      })
      .catch(() => undefined);
  }

  // ------------------------------------------------------------------ step helpers

  private step(job: Job, id: StepId, state: StepState, detail?: Msg, progress?: number): void {
    const s = job.steps.find((x) => x.id === id) as StepInfo;
    s.state = state;
    if (detail) s.detail = detail;
    if (progress === undefined) delete s.progress;
    else s.progress = Math.max(0, Math.min(1, progress));
    this.emit(job);
  }

  private addCost(job: Job, usd: number | undefined): void {
    if (usd === undefined) job.costKnown = false;
    else {
      job.costUsd += usd;
      this.ctx.ledger?.add(usd);
    }
  }

  private fail(job: Job, e: unknown): void {
    if (job.state === "cancelled") return;
    job.state = "error";
    job.finishedAt = this.now();
    job.error = classifyError(e);
    const offer = this.fallbacks.get(job.id);
    if (offer && job.error.code !== "confirmPaid" && job.error.code !== "cap") job.error.fallback = offer;
    for (const s of job.steps) if (s.state === "active") s.state = "pending";
    this.emit(job);
  }

  // ------------------------------------------------------------------ run

  private async run(job: Job): Promise<void> {
    if (job.state !== "queued") return;
    const ac = new AbortController();
    this.controllers.set(job.id, ac);
    job.state = "running";
    job.startedAt = this.now();
    this.emit(job);
    try {
      if (job.input.kind === "file") await this.runFile(job, ac.signal);
      else if (job.input.kind === "stream") await this.runStream(job, ac.signal);
      else if (job.input.kind === "cues") await this.runCues(job, ac.signal);
      else if (job.input.kind === "page") await this.runPage(job, ac.signal);
      else await this.runUrl(job, ac.signal);
      job.state = "done";
      job.finishedAt = this.now();
      delete job.partial;
      // the result is saved: the checkpoint (a safety net for a crash or a lost connection) has done its job
      for (const dir of this.checkpoints.get(job.id) ?? []) await this.ctx.deps.dropCheckpoint?.(dir).catch(() => undefined);
      this.emit(job);
    } catch (e) {
      if (ac.signal.aborted) {
        job.state = "cancelled";
        job.finishedAt = this.now();
        for (const s of job.steps) if (s.state === "active") s.state = "pending";
        this.emit(job);
      } else {
        this.fail(job, e);
      }
    } finally {
      this.controllers.delete(job.id);
      this.extra.delete(job.id);
      this.checkpoints.delete(job.id);
      this.durations.delete(job.id);
      this.fallbacks.delete(job.id);
      this.routes.delete(job.id);
    }
  }

  private checkpointsOf(id: string): string[] {
    let list = this.checkpoints.get(id);
    if (!list) this.checkpoints.set(id, (list = []));
    return list;
  }

  private cacheKeyFor(parts: Record<string, unknown>): Promise<string> {
    return Promise.resolve(cacheKey({ v: PIPELINE_VERSION, ...parts }));
  }

  /** The models each step uses right now (part of every cache key: another model is another result); a job may name its own translation model. */
  private modelNames(job?: Job): { translation: string; transcription: string } {
    const s = this.ctx.settings();
    return { translation: job?.model ?? this.settingsModel(), transcription: s.transcriptionModel };
  }

  /** The translation model chosen in Settings. */
  private settingsModel(): string {
    const s = this.ctx.settings();
    return this.ctx.translationModelFor?.(s) ?? s.translationModel;
  }

  // ---------------------------------------------------------------- files

  // ---------------------------------------------------------------- the video's record, money, consent

  /** Note something on the video's record. Never lets a notes problem stop a job. */
  private async note(hash: string, title: string, change: (r: VideoRecord) => void): Promise<void> {
    try {
      await this.ctx.records?.update(hash, title, change);
    } catch {
      /* the record is a convenience */
    }
  }

  /** A translation made earlier (by any model) for this video and language: reused, never redone automatically. */
  private async cachedResult(hash: string, lang: string, legacyKey?: string): Promise<{ cues: Cue[]; at: number; model: string } | undefined> {
    const { deps } = this.ctx;
    const rec = await this.ctx.records?.get(hash);
    const t = rec?.translations[lang];
    const text = t ? await deps.cacheGet(t.resultKey) : legacyKey ? await deps.cacheGet(legacyKey) : undefined;
    if (!text) return undefined;
    const cues = parseSubtitles(text, "x.srt");
    return cues.length > 0 ? { cues, at: t?.at ?? 0, model: t?.model ?? "" } : undefined;
  }

  private async recordTranslation(job: Job, hash: string, cues: Cue[], resultKey: string): Promise<void> {
    await this.note(hash, job.input.title, (r) => {
      r.translations[job.lang] = { model: this.modelNames(job).translation, at: this.now(), costUsd: job.costUsd, cues: cues.length, resultKey, route: job.route ?? "" };
    });
  }

  /** The key under which the words heard on a web page are kept (address without tracking parameters, the video's length when the player said it, speech model). */
  private async pageWordsKey(page: string, sec?: number): Promise<string> {
    return this.cacheKeyFor({ kind: "page-words", page: normalizePageUrl(page), ...(sec ? { sec } : {}), asrModel: this.modelNames().transcription });
  }

  /** The words heard on this page before (a job that was interrupted after the paid listening): the audio is not fetched, nothing is paid for again. */
  private async cachedPageWords(key: string): Promise<{ cues: Cue[]; language?: string } | undefined> {
    const text = await this.ctx.deps.cacheGet(key);
    if (!text) return undefined;
    try {
      const { words, language } = JSON.parse(text) as { words: Word[]; language?: string };
      if (Array.isArray(words) && words.length > 0) return { cues: buildCues(words, { lang: language }), ...(language ? { language } : {}) };
    } catch {
      /* unreadable: listen again */
    }
    return undefined;
  }

  /**
   * The minutes of a page that were heard ahead of its whole stream, kept when the job did not finish (the stream could
   * not be fetched, the app was closed): the next job for that page starts with them instead of hearing them again.
   */
  private async aheadKey(page: string, sec: number | undefined): Promise<string> {
    return this.cacheKeyFor({ kind: "page-ahead", page: normalizePageUrl(page), ...(sec ? { sec } : {}), asrModel: this.modelNames().transcription });
  }

  private async cachedAhead(page: string, lang: string, durationSec: number | undefined): Promise<{ stretches: HeardBefore[]; early?: EarlyDone } | undefined> {
    let text: string | undefined;
    for (const sec of pageSecs(durationSec)) text ??= (await this.ctx.deps.cacheGet(await this.aheadKey(page, sec))) || undefined;
    if (!text) return undefined;
    try {
      const a = JSON.parse(text) as { heard?: HeardBefore; stretches?: HeardBefore[]; early?: EarlyDone; lang?: string };
      const ok = (h: HeardBefore | undefined): h is HeardBefore => !!h && Array.isArray(h.words) && h.words.length > 0 && h.endSec > h.startSec;
      const stretches = (a.stretches ?? [a.heard]).filter(ok).sort((x, y) => x.startSec - y.startSec);
      if (stretches.length === 0) return undefined;
      return { stretches, ...(a.early && a.lang === lang ? { early: a.early } : {}) };
    } catch {
      return undefined;
    }
  }

  private async findTranscript(hash: string): Promise<{ wordsKey: string; text: string } | undefined> {
    const { deps } = this.ctx;
    const wordsKey = await this.cacheKeyFor({ kind: "words", hash, asrModel: this.modelNames().transcription });
    const own = await deps.cacheGet(wordsKey);
    if (own) return { wordsKey, text: own };
    // a transcript made with another speech model is as good: it is reused, not paid for again
    const rec = await this.ctx.records?.get(hash);
    const other = rec?.transcript ? await deps.cacheGet(rec.transcript.wordsKey) : undefined;
    return other && rec?.transcript ? { wordsKey: rec.transcript.wordsKey, text: other } : undefined;
  }

  /** The words heard before for this sound, readable, with the language the speech model itself found in them. */
  private async readTranscript(hash: string): Promise<{ words: Word[]; language?: string } | undefined> {
    const have = await this.findTranscript(hash);
    if (!have) return undefined;
    try {
      const { words, language } = JSON.parse(have.text) as { words: Word[]; language?: string };
      return Array.isArray(words) && words.length > 0 ? { words, ...(typeof language === "string" ? { language } : {}) } : undefined;
    } catch {
      return undefined; // unreadable: as good as none (listening again is a paid step, asked like any other)
    }
  }

  /**
   * The price route of listening, fail closed. Words heard before decide by their OWN stored language: nothing to pay
   * when it is the subtitle language, else the translation. Without them it is a paid listening; a language tag (the
   * file's or the site's: anyone can write one) may only make the price look smaller ("listen" without translation),
   * never free and never unasked, and the translation is then asked for separately if the speech turns out otherwise.
   */
  private async routeOfListening(hash: string | undefined, tag: string | undefined, target: string): Promise<{ route: EstimateRoute; heard?: string }> {
    const have = hash ? await this.readTranscript(hash) : undefined;
    if (have) {
      const heard = normalizeLangCode(have.language);
      return { route: heard && heard === target ? "free" : "translate", ...(heard ? { heard } : {}) };
    }
    return { route: listenRoute(false, tag, target) };
  }

  /**
   * The speech turned out NOT to be in the subtitle language although the price was for listening alone (a language tag
   * said so): translating was never part of the yes. Its own question, with its own price, before anything is paid; the
   * words just heard are kept, so the answer only pays for the translation.
   */
  private askHeardTranslation(job: Job, spoken: string | undefined, durationSec: number): never {
    this.setEstimate(job, "translate", durationSec);
    throw new ConfirmPaidError(job.estimateUsd, { kind: "translate", where: "heard", ...(spoken ? { from: spoken } : {}) });
  }

  private setEstimate(job: Job, route: EstimateRoute, durationSec: number, text?: readonly Cue[]): void {
    const s = this.ctx.settings();
    const byLength = estimateUsd(route, durationSec, { translationModel: this.modelNames(job).translation, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass });
    // A translation whose text is in hand: when the text costs more than the film's length suggests (a talkative film),
    // its own price is the one asked about, so the yes covers what the translation will really be held to. It never
    // goes below the price by length: that one has held for ordinary films, and the price by text is measured on few.
    job.estimateUsd = route === "translate" && text && text.length > 0 ? Math.max(byLength, this.textUsd(job, text)) : byLength;
    if (durationSec > 0) this.durations.set(job.id, durationSec);
    this.routes.set(job.id, route);
    this.emit(job);
  }

  /**
   * THE consent gate. Every paid step (translating subtitles that exist, listening to the sound) passes here right
   * before anything is downloaded or paid for, whatever started the job. It goes on only
   *  - with the person's yes for this price (confirmPaid: the window's price card, the extension's popup, the overlay;
   *    a yes that came with a price covers a step of about that price, never a dearer one), or
   *  - for translating subtitles that were found, from the right-click menu, VLC or the window, when the person switched
   *    on "Translate found subtitles without asking" (Settings, off by default) and this one costs at most its ceiling.
   * Without that the job stops with confirmPaid, and the window asks with the price (shell and VLC open it on that).
   * Then the key and the monthly limit are checked, still before anything is downloaded or spent.
   */
  private async gate(job: Job, ask: PaidAsk): Promise<void> {
    const est = job.estimateUsd ?? 0;
    if (!this.consented(job, ask, est)) throw new ConfirmPaidError(est > 0 ? est : undefined, ask);
    if (this.ctx.deps.hasKey && !(await this.ctx.deps.hasKey())) throw new NoKeyError();
    this.checkCap(job);
  }

  private consented(job: Job, ask: PaidAsk, est: number): boolean {
    // a yes counts only together with the price it was given for (approvedUsd), from every source: a bare confirmPaid is
    // answered like no yes at all (the price question), never with a charge
    if (job.confirmPaid && job.approvedUsd !== undefined && est <= job.approvedUsd * APPROVED_SLACK + 1e-9) return true;
    if (ask.kind !== "translate" || ask.where === "heard" || !AUTO_TRANSLATE_SOURCES.has(job.source)) return false;
    const s = this.ctx.settings();
    // a price that cannot be worked out is never "within the ceiling"
    return s.autoTranslateFound === true && est > 0 && usdToEur(est) <= (s.autoTranslateMaxEur ?? 0) + 1e-9;
  }

  /**
   * A link's length: what the site reports, else measured from its media address (deps.url.length: ffprobe reads the
   * header, or size / bitrate). Only a real live signal (yt-dlp's is_live / live_status) means live and is refused; an
   * unknown length is not live: undefined here, and the paid step then offers a capped price. The measured length is
   * kept on the metadata, so every later step prices from it.
   */
  private async lengthOf(meta: YtdlpMeta, url: string, signal: AbortSignal, uo?: { page?: boolean }): Promise<number | undefined> {
    if (meta.live) throw new LiveStreamError();
    if (meta.durationSec > 0) return meta.durationSec;
    const measured = await this.ctx.deps.url.length?.(url, meta, signal, uo).catch((e: unknown) => {
      if (signal.aborted) throw e;
      return undefined;
    });
    if (measured && measured > 0) {
      meta.durationSec = measured;
      return measured;
    }
    return undefined;
  }

  /** The most a step can cost when the length is unknown: its price for the longest video Subtitly works on. */
  private cappedUsd(job: Job | undefined, route: EstimateRoute): number {
    const s = this.ctx.settings();
    return estimateUsd(route, AUDIO_MAX_SEC, { translationModel: this.modelNames(job).translation, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass });
  }

  /** Stop before spending when this job would pass the monthly limit (Settings). Raising the limit and trying again resumes. */
  private checkCap(job: Job): void {
    const cap = this.ctx.capUsd?.() ?? 0;
    if (cap <= 0) return;
    const spent = this.ctx.ledger?.monthUsd() ?? 0;
    // what this job still has to pay: its estimate minus what it already paid (that part is in the month's total)
    const remaining = Math.max(0, (job.estimateUsd ?? 0) - job.costUsd);
    if (spent + remaining > cap) throw new CapError(cap, spent);
  }

  /**
   * ===== ONLINE SUBTITLE SEARCH SLOT (free) =====
   * Runs after "next to the video / inside the video" and before translating or transcribing. It is repeated on later
   * requests once the last search is old enough, because subtitles for new episodes show up days after release.
   * The search itself comes from deps.search, which does not exist yet; without it this step is skipped.
   */
  private async onlineSearch(job: Job, path: string, hash: string, durationSec: number, deps: EngineDeps, signal: AbortSignal): Promise<SearchResult | undefined> {
    if (!deps.search) {
      this.step(job, "search", "skipped");
      return undefined;
    }
    const rec = await this.ctx.records?.get(hash);
    // "nothing found" is remembered with the time; the free search runs again after a week. A search that could not reach
    // the sites says nothing about the film, so it is tried again within the hour.
    if (rec?.online && rec.online.found.length === 0) {
      const age = this.now() - rec.online.checkedAt;
      const wait = rec.online.outcome === "sources-unavailable" ? ONLINE_RETRY_UNREACHABLE_MS : NOT_FOUND_STALE_MS;
      if (age < wait) {
        this.step(job, "search", "skipped", m("detail.searchedBefore", { when: new Date(rec.online.checkedAt).toISOString().slice(0, 10) }));
        return undefined;
      }
    }
    this.step(job, "search", "active");
    let report: SearchReport | undefined;
    try {
      report = await deps.search({ path, lang: job.lang, durationSec, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      report = undefined; // a search site being down must never stop a job
    }
    const ok = report?.found && isPlausibleSubtitle(report.found.cues, durationSec) ? report.found : undefined;
    await this.note(hash, job.input.title, (r) => {
      r.online = {
        checkedAt: this.now(),
        outcome: report ? (ok ? "found" : report.outcome === "found" ? "no-usable-file" : report.outcome) : "sources-unavailable",
        ...(report?.searchedAt ? { searchedAt: report.searchedAt } : {}),
        found: ok ? [{ ...(ok.lang ? { lang: ok.lang } : {}), kind: "online", where: ok.source }] : [],
      };
    });
    this.step(job, "search", "done");
    return ok;
  }

  /**
   * How long the video of a page is, for a player that does not say: the page is opened in the app's hidden window (free)
   * and its stream measured, so that a price can be shown before anything is asked. Throws what a page job throws
   * (protected, live, a sign-in, no video).
   */
  async pageLength(url: string, signal?: AbortSignal): Promise<number> {
    if (!this.canReadPages()) throw new PageSoundError("unavailable");
    const s = await this.streamOfPage(url, undefined, signal ?? new AbortController().signal);
    if (!s.lengthSec) throw new PageSoundError("noVideo");
    return s.lengthSec;
  }

  /** Can this app find the stream of a page a browser plays (the desktop app's page reader)? */
  canReadPages(): boolean {
    return !!this.ctx.deps.readPage && !!this.ctx.deps.streamLength;
  }

  /**
   * What would stop a paid step of about this price right now, before it is even offered as a button: no OpenRouter
   * key, or the monthly limit (the same two checks every paid step passes in gate()). The card then says so plainly
   * instead of offering a price that cannot be paid.
   */
  async paidBlock(estimateUsd: number): Promise<{ code: "noKey" } | { code: "cap"; capUsd: number; spentUsd: number } | undefined> {
    if (this.ctx.deps.hasKey && !(await this.ctx.deps.hasKey())) return { code: "noKey" };
    const cap = this.ctx.capUsd?.() ?? 0;
    const spent = this.ctx.ledger?.monthUsd() ?? 0;
    if (cap > 0 && spent + Math.max(0, estimateUsd) > cap) return { code: "cap", capUsd: cap, spentUsd: spent };
    return undefined;
  }

  /** What a request would do and cost, without doing it: the window shows this before the button is pressed. */
  async precheck(request: {
    path?: string;
    url?: string;
    lang?: string;
    /** the person typed or pasted it in the window's link field (counts only with source "window"); else a page's address */
    typed?: boolean;
    source?: JobSource;
    /** the price of a resend: that job's own file or link, and its origin; the request's address is ignored */
    resendOf?: string;
  }): Promise<PrecheckResult> {
    const req = this.resendSource(request);
    const { deps } = this.ctx;
    const lang = normalizeLangCode(req.lang) ?? req.lang?.toLowerCase() ?? this.ctx.settings().subtitleLang;
    const s = this.ctx.settings();
    const models = { translationModel: s.translationModel, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass };
    const path = req.path;
    const url = req.url?.trim();
    const active = this.jobs.find((j) => (j.state === "running" || j.state === "queued") && j.lang === lang && (path ? j.input.path === path : !!url && j.input.url === url));
    // every price comes with the most it can cost ("about X, at most Y"); a yes is given for Y
    const withActive = <T extends PrecheckResult>(r: T): T => ({
      ...r,
      ...(r.estimateUsd > 0 ? { maxUsd: maxUsdFor(r.estimateUsd) } : {}),
      ...(r.redoUsd && r.redoUsd > 0 ? { redoMaxUsd: maxUsdFor(r.redoUsd) } : {}),
      ...(active ? { activeJobId: active.id } : {}),
    });

    if (path) {
      const title = basename(path, extname(path));
      if (!(await deps.fileExists(path))) throw new SourceMissingError(path);
      const [info, sidecars, tracks] = await Promise.all([deps.probe(path), deps.findSidecars(path), deps.listTracks(path).catch(() => [] as SubtitleTrack[])]);
      const hash = await deps.contentHash(path);
      const rec = await this.ctx.records?.get(hash);
      const t = rec?.translations[lang];
      const searchedEmpty = !!rec?.online && rec.online.found.length === 0 && this.now() - rec.online.checkedAt < (rec.online.outcome === "sources-unavailable" ? ONLINE_RETRY_UNREACHABLE_MS : NOT_FOUND_STALE_MS);
      const base: PrecheckResult = { route: "transcribe", estimateUsd: 0, durationSec: info.durationSec, title, online: !!deps.search && !searchedEmpty };
      if (t) base.doneBefore = { at: t.at, model: t.model, ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}) };
      if (rec?.notFound && !(await this.findTranscript(hash))) base.notFoundAt = rec.notFound.at;
      /** What the paid way costs, with the free rungs next to the film (target-language files included) set aside: also the price of "Translate again". */
      const paidWay = async (force: boolean): Promise<{ route: "translate" | "transcribe"; usd: number }> => {
        for (const rung of buildLadder({ targetLang: lang, sidecars, tracks, force })) {
          if (rung.action === "transcribe") break;
          const cues = await this.readRung(rung, path, deps).catch(() => [] as Cue[]);
          if (!isPlausibleSubtitle(cues, info.durationSec)) continue;
          if (rung.action === "use-sidecar" || rung.action === "use-embedded") continue;
          return { route: "translate", usd: estimateUsd("translate", Math.max(info.durationSec, cueSpanSec(cues)), models) };
        }
        // a file whose length cannot be read has no price to show (the job refuses it the same way): never "about 0.00"
        if (!(info.durationSec > 0)) throw new ProcessError("the length of the video cannot be read, so its price cannot be shown", null, "");
        return { route: "transcribe", usd: estimateUsd((await this.routeOfListening(hash, info.audioLang, lang)).route, info.durationSec, models) };
      };
      for (const rung of buildLadder({ targetLang: lang, sidecars, tracks })) {
        if (rung.action === "transcribe") break;
        if (rung.action !== "use-sidecar" && rung.action !== "use-embedded") continue;
        const cues = await this.readRung(rung, path, deps).catch(() => [] as Cue[]);
        if (!isPlausibleSubtitle(cues, info.durationSec)) continue;
        // subtitles are already there (the result of an earlier job sits next to the film too): free, and if one was made before,
        // "Translate again" has a real price, never "about Free"
        const redo = t ? await paidWay(true).then((r) => r.usd, () => undefined) : undefined;
        return withActive({ ...base, route: "existing", ...(redo !== undefined ? { redoUsd: redo } : {}) });
      }
      const paid = await paidWay(false);
      // a translation made before is reused: free, unless the person asks for it again
      if (t) return withActive({ ...base, route: "cached", redoUsd: paid.usd });
      return withActive({ ...base, route: paid.route, estimateUsd: paid.usd });
    }
    if (!url || !/^https?:\/\//i.test(url)) throw new NoSourceError();
    // fail closed: only a link the person typed or pasted in the window is read directly
    const typed = req.resendOf !== undefined ? this.get(req.resendOf)?.urlOrigin === "typed" : req.typed === true && req.source === "window" && !this.jobs.some((j) => j.input.kind === "url" && j.input.url === url && j.urlOrigin !== "typed");
    const uo = typed ? undefined : { page: true };
    const meta = await deps.url.meta(url, new AbortController().signal, uo);
    // a live stream (or one whose end nobody knows) has no price and no end: refused here, before the button
    if (meta.live) throw new LiveStreamError();
    const plan = planFromMeta(meta, lang);
    const urlKey = await this.cacheKeyFor({ kind: "page", url: meta.webpageUrl || meta.id });
    const t = (await this.ctx.records?.get(urlKey))?.translations[lang];
    const base: PrecheckResult = { route: "transcribe", estimateUsd: 0, durationSec: meta.durationSec, title: meta.title };
    if (t) base.doneBefore = { at: t.at, model: t.model, ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}) };
    // free subtitles of the page never need a length
    if (plan.action === "subs" || plan.action === "auto") return withActive({ ...base, route: "existing" });
    const translating = plan.action === "translate-subs" || plan.action === "translate-auto";
    const route: EstimateRoute = translating ? "translate" : "transcribe";
    // an ended live stream without a recording: nothing to listen to, whatever length the site reports for it
    if (meta.noRecording && !translating) throw new YtdlpError("unavailable", "the live stream's recording is not available");
    const length = await this.lengthOf(meta, url, AbortSignal.timeout(60_000), uo);
    if (length && !translating && length > AUDIO_MAX_SEC) throw new DownloadLimitError("duration");
    // a length nobody can tell: the most it can cost (for the longest video Subtitly works on), said as such, never "about 0.00"
    const usd = length ? estimateUsd(route, length, models) : this.cappedUsd(undefined, route);
    const capped = length ? {} : { cappedHours: AUDIO_MAX_SEC / 3600 };
    if (length) base.durationSec = length;
    if (t) return withActive({ ...base, route: "cached", redoUsd: usd, ...capped });
    return withActive({ ...base, route, estimateUsd: usd, ...capped });
  }

  // ---------------------------------------------------------------- files

  private async runFile(job: Job, signal: AbortSignal): Promise<void> {
    if (job.way) return this.runWay(job, signal);
    const { deps } = this.ctx;
    const path = job.input.path as string;
    this.step(job, "find", "active");
    if (!(await deps.fileExists(path))) throw new SourceMissingError(path);

    const [info, sidecars, tracks] = await Promise.all([deps.probe(path), deps.findSidecars(path), deps.listTracks(path).catch(() => [] as SubtitleTrack[])]);
    const ladder = buildLadder({ targetLang: job.lang, sidecars, tracks, force: job.force });
    const models = this.modelNames(job);
    const hash = await deps.contentHash(path);
    const resultKey = await this.cacheKeyFor({ kind: "result", hash, lang: job.lang, models });
    // the free look next to / inside the file runs on every request; what it found goes on the video's record
    await this.note(hash, job.input.title, (r) => {
      r.durationSec = info.durationSec;
      r.local = {
        checkedAt: this.now(),
        found: [
          ...sidecars.map((x) => ({ ...(x.lang ? { lang: x.lang } : {}), kind: "sidecar" as const, where: x.path })),
          ...tracks.map((x) => ({ ...(x.lang ? { lang: x.lang } : {}), kind: "embedded" as const, where: `track ${x.subIndex}` })),
        ],
      };
    });
    let sourcesReached = false;

    for (const rung of ladder) {
      signal.throwIfAborted();
      const isSource = rung.action === "translate-sidecar" || rung.action === "translate-embedded" || rung.action === "transcribe";
      if (isSource && !sourcesReached) {
        sourcesReached = true;
        // 1. a paid result from an earlier request is reused, never redone automatically ("Translate again" is explicit)
        if (!job.force) {
          const hit = await this.cachedResult(hash, job.lang, resultKey);
          if (hit) {
            job.route = "cached";
            this.step(job, "find", "done");
            this.step(job, "search", "skipped");
            this.step(job, "read", "done", m("detail.cached"));
            this.step(job, "translate", "skipped");
            await this.save(job, path, relayout(hit.cues, job.lang));
            this.tag(job, { id: "ai", kind: "ai", lang: job.lang });
            return;
          }
        }
        // 2. ONLINE SEARCH SLOT: free; subtitles found online are used like subtitles next to the video
        const found = await this.onlineSearch(job, path, hash, info.durationSec, deps, signal);
        // a file in another language is only taken when there is nothing next to the film to translate instead
        const ownLanguage = !!found && (!found.lang || found.lang === job.lang);
        if (found && (ownLanguage || rung.action === "transcribe")) {
          this.step(job, "find", "done");
          const origin = { name: found.source, ...(found.pageUrl ? { url: found.pageUrl } : {}) };
          if (found.timingUncertain) job.timingUncertain = true;
          if (ownLanguage) {
            job.route = "online";
            this.step(job, "read", "done", m(found.timingUncertain ? "detail.onlineUncertain" : "detail.online", { source: found.source }));
            this.step(job, "translate", "skipped");
            await this.save(job, path, found.cues);
            if (job.output) job.output.onlineSource = origin;
            this.tag(job, { id: found.candidateId ? `online:${found.candidateId}` : "online", kind: "online", lang: found.lang ?? job.lang, site: found.source, ...(found.pageUrl ? { pageUrl: found.pageUrl } : {}), ...(found.fit ? { fit: found.fit } : {}), ...(found.timing ? { timing: found.timing } : found.timingUncertain ? { timing: "uncertain" as const } : {}) });
            return;
          }
          job.route = "translate";
          this.step(job, "read", "done", m("detail.onlineTranslate", { lang: found.lang ?? "", source: found.source }));
          this.setEstimate(job, "translate", Math.max(info.durationSec, cueSpanSec(found.cues)), found.cues);
          await this.gate(job, { kind: "translate", ...(found.lang ? { from: found.lang } : {}), where: "online" });
          const cues = await this.translate(job, found.cues, found.lang, deps, signal, hash);
          await deps.cachePut(resultKey, writeSrt(cues));
          await this.recordTranslation(job, hash, cues, resultKey);
          await this.save(job, path, cues);
          if (job.output) job.output.onlineSource = origin;
          this.tag(job, { id: "ai", kind: "ai", lang: job.lang });
          return;
        }
      }

      if (rung.action === "use-sidecar" || rung.action === "use-embedded") {
        const cues = await this.readRung(rung, path, deps).catch(() => [] as Cue[]);
        if (!isPlausibleSubtitle(cues, info.durationSec)) continue;
        job.route = "existing";
        this.step(job, "find", "done");
        this.step(job, "search", "skipped");
        this.step(job, "read", "done", m(rung.action === "use-sidecar" ? "detail.sidecar" : "detail.embedded", { lang: job.lang }));
        this.step(job, "translate", "skipped");
        if (rung.action === "use-sidecar") {
          // already a file in the right language next to (or near) the film: nothing to write
          job.output = { path: rung.sidecar.path, cues: cues.length, besideVideo: true };
          this.step(job, "save", "done", m("detail.fileSaved", { n: cues.length }));
        } else {
          await this.save(job, path, cues);
        }
        this.tag(job, { id: "file", kind: "file", lang: job.lang });
        return;
      }

      if (rung.action === "translate-sidecar" || rung.action === "translate-embedded") {
        const source = await this.readRung(rung, path, deps).catch(() => [] as Cue[]);
        if (!isPlausibleSubtitle(source, info.durationSec)) continue;
        job.route = "translate";
        this.step(job, "find", "done");
        const detail = rung.from
          ? m(rung.action === "translate-sidecar" ? "detail.translateSidecar" : "detail.translateEmbedded", { lang: rung.from })
          : m("detail.translateUnknown");
        this.step(job, "read", "done", detail);
        this.setEstimate(job, "translate", Math.max(info.durationSec, cueSpanSec(source)), source);
        await this.gate(job, { kind: "translate", ...(rung.from ? { from: rung.from } : {}), where: rung.action === "translate-sidecar" ? "sidecar" : "embedded" });
        const cues = await this.translate(job, source, rung.from, deps, signal, hash);
        await deps.cachePut(resultKey, writeSrt(cues));
        await this.recordTranslation(job, hash, cues, resultKey);
        await this.save(job, path, cues);
        this.tag(job, { id: "ai", kind: "ai", lang: job.lang });
        return;
      }

      // transcribe: nothing free anywhere
      job.route = "transcribe";
      this.step(job, "find", "done");
      if (!info.hasAudio) throw new NoAudioError();
      // a file whose length cannot be read has no price to show: never listened to on a guess
      if (!(info.durationSec > 0)) throw new ProcessError("the length of the video cannot be read, so its price cannot be shown", null, "");
      // words heard before decide by their own language; otherwise the sound's tag may only make the price look smaller
      const { route, heard } = await this.routeOfListening(hash, info.audioLang, job.lang);
      const have = route === "free" || route === "translate";
      this.setEstimate(job, route, info.durationSec);
      // no subtitles anywhere: listening costs money, so the person is asked first, from wherever the request came
      // (the question says "last time" only when an earlier request really found nothing and its listening never finished)
      const rec = have ? undefined : await this.ctx.records?.get(hash);
      if (route === "translate") await this.gate(job, { kind: "translate", where: "heard", ...(heard ? { from: heard } : {}) });
      else if (route !== "free") await this.gate(job, { kind: "listen", ...(rec?.notFound ? { before: rec.notFound.at } : {}) });
      if (!have) {
        // from here the paid listening starts: if it never finishes, the next request says so
        await this.note(hash, job.input.title, (r) => {
          r.notFound = { at: this.now() };
        });
      }
      this.step(job, "read", "active", m(have ? "detail.transcriptReused" : "detail.transcribe"));
      // the first minutes are translated early only when the yes covered translating (never on a tag's word)
      const { cues: spoken, language, early } = await this.transcribeWithCache(job, path, hash, deps, signal, route === "transcribe" ? { videoPath: path } : undefined, undefined, { listenOk: !have });
      this.step(job, "read", "done", m(have ? "detail.transcriptReused" : "detail.transcribe"));
      const spokenLang = normalizeLangCode(language);
      let cues = spoken;
      if (spokenLang && spokenLang === job.lang) {
        this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      } else {
        if (route === "listen") this.askHeardTranslation(job, spokenLang, info.durationSec);
        this.checkCap(job);
        cues = await this.translate(job, spoken, spokenLang, deps, signal, hash, early);
      }
      await deps.cachePut(resultKey, writeSrt(cues));
      await this.recordTranslation(job, hash, cues, resultKey);
      await this.save(job, path, cues);
      this.tag(job, { id: "ai", kind: "ai", lang: job.lang });
      return;
    }
  }

  private async readRung(rung: Rung, path: string, deps: EngineDeps): Promise<Cue[]> {
    if (rung.action === "use-sidecar" || rung.action === "translate-sidecar") return deps.readSidecar(rung.sidecar.path);
    if (rung.action === "use-embedded" || rung.action === "translate-embedded") return deps.extractTrack(path, rung.track);
    return [];
  }

  /**
   * The speech of the film as cues: from the cache when it was transcribed before (never paid twice), else from the
   * speech model. With `early` (a film on this PC) the first minutes are translated while the rest is still being heard
   * and saved as a partial subtitle file; the translation of them is handed back as `early` for `translate` to reuse.
   */
  private async transcribeWithCache(
    job: Job,
    path: string,
    hash: string,
    deps: EngineDeps,
    signal: AbortSignal,
    early?: { videoPath: string },
    /** A second key for the same words (a web page's address): two downloads of one stream are two different files, so the audio's own hash alone would pay twice. */
    mirrorKey?: string,
    /** listenOk false: the caller's yes was for words heard before; listening again (they are gone or unreadable) is asked first. */
    opts: { listenOk?: boolean; /** stretches heard before the whole file was here (the first: where the person is): not sent again */ heard?: HeardBefore[] } = {},
  ): Promise<{ cues: Cue[]; language?: string; early?: Promise<EarlyDone | undefined> }> {
    const asrModel = this.modelNames(job).transcription;
    const wordsKey = await this.cacheKeyFor({ kind: "words", hash, asrModel });
    const have = await this.readTranscript(hash);
    if (have) return { cues: buildCues(have.words, { lang: have.language }), ...(have.language ? { language: have.language } : {}) };
    if (opts.listenOk === false) {
      // the words were not readable after all: listening again is a paid step of its own
      this.setEstimate(job, "transcribe", this.durations.get(job.id) ?? 0);
      throw new ConfirmPaidError(job.estimateUsd && job.estimateUsd > 0 ? job.estimateUsd : undefined, { kind: "listen" });
    }
    let earlyDone: Promise<EarlyDone | undefined> | undefined;
    // the listening stops as soon as what it has heard would cost more than the yes covers (the sound it pays for is
    // counted piece by piece; a yes is the most the person agreed to, whatever the file turns out to be)
    // the budget is the most the person said yes to: approvedUsd, never less than the "at most" of the job's estimate
    const perHour = pricePerHour({ translationModel: this.modelNames(job).translation, transcriptionModel: asrModel, reviewPass: this.ctx.settings().reviewPass });
    const listenPerSec = perHour.listen / 3600;
    // ...and the yes is for the whole job: what the job has paid before this listening counts against it. That is the
    // part heard ahead of the stream and its quick translation, also when that part failed half-way after paying for
    // some of it (a stretch whose price the provider did not report counts at the list price).
    const yes = this.yesOf(job);
    // (only the stretch this job heard itself can be on it without a price; kept ones were paid by an earlier job)
    const own = this.aheads.get(job.id)?.paidBefore ? undefined : opts.heard?.[0];
    const spentBefore = Math.max(job.costUsd, own ? listenPerSec * Math.max(0, own.endSec - own.startSec) : 0);
    const budget = yes === undefined ? undefined : yes - spentBefore;
    // the translation after the listening counts too: whether it is needed is only known from the transcript, later
    const translatePerSec = perHour.translate / 3600;
    const limit = new AbortController();
    const passOn = (): void => limit.abort(signal.reason);
    if (signal.aborted) passOn();
    else signal.addEventListener("abort", passOn, { once: true });
    let heardSec = 0;
    let sentSec = 0;
    let overBudget = false;
    // what the pieces heard so far really cost: counted on every way out (stopped over the yes, cancelled, failed)
    let paidUsd = 0;
    let paidUnknown = false;
    let pieces = 0;
    // what the listening will have cost with `nextSec` more sound: what the pieces heard really cost, the pieces still on
    // their way and the next one at the list price (times how much dearer than the list the heard ones were), and the
    // translation of all of it
    const projected = (nextSec: number): number => {
      const listPaid = listenPerSec * heardSec;
      const ratio = heardSec > 0 && !paidUnknown && paidUsd > 0 && listPaid > 0 ? Math.max(1, paidUsd / listPaid) : 1;
      const paidSoFar = paidUnknown || paidUsd === 0 ? listPaid : paidUsd;
      const ahead = Math.max(0, sentSec - heardSec) + nextSec;
      return paidSoFar + listenPerSec * ahead * ratio + translatePerSec * (heardSec + ahead);
    };
    const within = (nextSec: number): boolean => budget === undefined || projected(nextSec) <= budget * APPROVED_SLACK + 1e-9;
    let r: TranscribeResult;
    try {
      r = await deps.transcribe({
        path,
        model: asrModel,
        workDir: this.ctx.workDir(),
        signal: limit.signal,
        // before a piece is sent: would it (with the pieces already sent) cost more than the yes? then it is not sent
        beforeChunk: (chunkSec) => {
          if (overBudget || !within(Math.max(0, chunkSec))) {
            overBudget = true;
            limit.abort();
            return false;
          }
          sentSec += Math.max(0, chunkSec);
          return true;
        },
        onChunk: (done, total, chunkSec, costUsd) => {
          pieces += 1;
          if (costUsd !== undefined) paidUsd += costUsd;
          else paidUnknown = true;
          if (chunkSec && chunkSec > 0) heardSec += chunkSec;
          // a piece that held more sound, or cost more, than expected: the rest is not sent once the yes would be passed
          if (!overBudget && !within(0)) {
            overBudget = true;
            limit.abort();
          }
          this.step(job, "read", "active", job.partial ? partialDetail(job.partial) : m(job.way === "listen" ? "detail.listenChosen" : "detail.transcribe"), total > 0 ? done / total : undefined);
        },
        ...(opts.heard ? { heard: opts.heard } : {}),
        ...(early ? { onFirstChunk: (part: FirstPart) => void (earlyDone = this.translateFirstMinutes(job, part, early.videoPath, hash, deps, limit.signal)) } : {}),
      });
    } catch (e) {
      // the pieces already heard were paid for: they count toward the job and the month, whatever stopped the rest
      if (pieces > 0) {
        if (paidUsd > 0) this.addCost(job, paidUsd);
        if (paidUnknown) this.addCost(job, undefined);
      }
      if (overBudget && !signal.aborted) throw new OverBudgetError();
      throw e;
    } finally {
      signal.removeEventListener("abort", passOn);
    }
    if (overBudget) {
      this.addCost(job, r.costUsd);
      throw new OverBudgetError();
    }
    this.addCost(job, r.costUsd);
    if (r.words.length > 0) {
      await deps.cachePut(wordsKey, JSON.stringify({ words: r.words, language: r.language }));
      if (mirrorKey) await deps.cachePut(mirrorKey, JSON.stringify({ words: r.words, language: r.language }));
      await this.note(hash, job.input.title, (rec) => {
        rec.transcript = { model: asrModel, ...(r.language ? { language: r.language } : {}), at: this.now(), wordsKey };
      });
    }
    return { cues: r.cues, ...(r.language ? { language: r.language } : {}), ...(earlyDone ? { early: earlyDone } : {}) };
  }

  /** What translating these lines costs, from their own text (estimate.ts translateUsdForText). */
  private textUsd(job: Job, cues: readonly Cue[]): number {
    const s = this.ctx.settings();
    const chars = cues.reduce((n, c) => n + c.text.length, 0);
    return translateUsdForText(chars, { translationModel: this.modelNames(job).translation, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass });
  }

  /** What a translation may still cost under the job's yes (nothing when no yes was asked: then there is no limit to hold it to). */
  private translateRoom(job: Job): { maxUsd?: number } {
    const yes = this.yesOf(job);
    return yes === undefined ? {} : { maxUsd: Math.max(0, yes * APPROVED_SLACK - job.costUsd) };
  }

  /** A paid step failed or was stopped after some of its requests were answered: what those cost is on the job and in the month. */
  private countFailed(job: Job, e: unknown): void {
    const paid = (e as { paidUsd?: unknown } | null)?.paidUsd;
    if (typeof paid === "number" && paid > 0) this.addCost(job, paid);
  }

  /** The most the person said yes to for this job: approvedUsd, never less than the "at most" of the job's estimate. Undefined: no yes was asked. */
  private yesOf(job: Job): number | undefined {
    return job.approvedUsd === undefined ? undefined : Math.max(job.approvedUsd, maxUsdFor(job.estimateUsd ?? 0));
  }

  /** Where this translation keeps its checkpoint (the story notes and every finished batch): one folder per video, language and model. */
  private async checkpointDirFor(source: string | readonly Cue[], lang: string, model: string): Promise<string> {
    const id = typeof source === "string" ? source : writeSrt([...source]);
    const key = await this.cacheKeyFor({ kind: "checkpoint", id, lang, model });
    return join(this.ctx.workDir(), `translate-${key.slice(0, 16)}`);
  }

  /**
   * The first part of the film has been heard (about five minutes): quick story notes and a small parallel translation
   * run while the rest is still being heard. The result is saved as a partial subtitle file next to the video, which the
   * window and VLC offer at once, and handed to `translate` so those minutes are never paid for twice.
   */
  private async translateFirstMinutes(job: Job, part: FirstPart, videoPath: string, hash: string, deps: EngineDeps, signal: AbortSignal): Promise<EarlyDone | undefined> {
    try {
      const spoken = normalizeLangCode(part.language);
      if (spoken && spoken === job.lang) return undefined;
      const source = firstPartCues(part.words, { lang: part.language }, part.untilMs);
      if (source.length === 0) return undefined;
      const model = this.modelNames(job).translation;
      const r = await deps.translate({
        cues: source,
        from: spoken,
        to: job.lang,
        title: job.input.title,
        model,
        signal,
        quick: true,
        ...(deps.dropCheckpoint ? { checkpointDir: join(await this.checkpointDirFor(hash, job.lang, model), "early") } : {}),
        resume: !job.force,
        ...this.translateRoom(job),
        onProgress: () => undefined,
      });
      this.addCost(job, r.costUsd);
      await this.savePartial(job, videoPath, r.cues, part.untilMs);
      return { source, raw: r.rawCues ?? r.cues, untilMs: part.untilMs, ...(r.bible ? { bible: r.bible } : {}) };
    } catch (e) {
      this.countFailed(job, e);
      // the first minutes are an extra: the full translation goes on without them
      return undefined;
    }
  }

  /** The partial file: `<video base>.<lang>.srt` holding the first minutes, so the person can start watching. */
  private async savePartial(job: Job, videoPath: string, cues: Cue[], untilMs: number, fromMs = 0): Promise<void> {
    const { deps } = this.ctx;
    const text = `\ufeff${writeSrt(cues)}`;
    const name = `${basename(videoPath, extname(videoPath))}.${job.lang}.srt`;
    let target = join(dirname(videoPath), name);
    let beside = true;
    try {
      await deps.writeText(target, text);
    } catch (e) {
      if (!SAVE_FALLBACK_CODES.has((e as NodeJS.ErrnoException)?.code ?? "")) throw e;
      target = join(this.ctx.outputDir(), name);
      beside = false;
      await deps.writeText(target, text);
    }
    job.partial = { path: target, cues: cues.length, untilMs, ...(fromMs > 0 ? { fromMs } : {}), besideVideo: beside, at: this.now() };
    this.step(job, "read", "active", partialDetail(job.partial));
  }

  // ---------------------------------------------------------------- links

  private async runUrl(job: Job, signal: AbortSignal): Promise<void> {
    const { deps } = this.ctx;
    const url = job.input.url as string;
    // only a link the person typed or pasted in the window is read directly; any other (the extension's page, the overlay's
    // address bar, another program) is a web page's word: checked by safe-net, site extractors only, measured through the relay
    const uo = job.urlOrigin === "typed" ? undefined : { page: true };
    this.step(job, "find", "active");
    const meta = await deps.url.meta(url, signal, uo);
    job.input.title = meta.title;
    // live, about to start, or still being processed after a broadcast: no end to download, no price to show
    if (meta.live) throw new LiveStreamError();
    const plan = planFromMeta(meta, job.lang);
    const models = this.modelNames(job);
    const urlKey = await this.cacheKeyFor({ kind: "page", url: meta.webpageUrl || meta.id });
    const resultKey = await this.cacheKeyFor({ kind: "result", url: meta.webpageUrl || meta.id, lang: job.lang, models });
    const outName = `${safeFileName(meta.title)}.${job.lang}.srt`;
    const finish = (cues: Cue[]): Promise<void> => this.save(job, join(this.ctx.outputDir(), safeFileName(meta.title)), cues, true, outName);

    if (plan.action === "subs") {
      this.step(job, "find", "done");
      this.step(job, "read", "active");
      const cues = await deps.url.captions(url, plan.key as string, false, meta, signal, uo);
      job.route = "existing";
      this.step(job, "read", "done", m("detail.urlSubs", { lang: job.lang }));
      this.step(job, "translate", "skipped");
      return finish(cues);
    }
    if (plan.action === "auto" && plan.key) {
      this.step(job, "find", "done");
      this.step(job, "read", "active");
      const cues = await deps.url.captions(url, plan.key, true, meta, signal, uo);
      job.route = "existing";
      this.step(job, "read", "done", m("detail.urlSubs", { lang: job.lang }));
      this.step(job, "translate", "skipped");
      return finish(cues);
    }

    if (!job.force) {
      const hit = await this.cachedResult(urlKey, job.lang, resultKey);
      const cues = relayout(hit?.cues ?? [], job.lang);
      if (cues.length > 0) {
        job.route = "cached";
        this.step(job, "find", "done");
        this.step(job, "read", "done", m("detail.cached"));
        this.step(job, "translate", "skipped");
        return finish(cues);
      }
    }

    this.step(job, "find", "done");
    if (plan.action === "translate-subs" || plan.action === "translate-auto") {
      const auto = plan.action === "translate-auto";
      // the price, the yes, the key and the limit before anything is paid; the captions themselves are free, so when the
      // site gives no length they are fetched first and their own span is the length
      let source: Cue[] | undefined;
      let length = await this.lengthOf(meta, url, signal, uo);
      if (!length) {
        this.step(job, "read", "active");
        source = await deps.url.captions(url, plan.key as string, auto, meta, signal, uo);
        length = cueSpanSec(source);
      }
      this.setEstimate(job, "translate", length, source);
      await this.gate(job, { kind: "translate", ...(plan.from ? { from: plan.from } : {}), where: "captions" });
      this.step(job, "read", "active");
      source ??= await deps.url.captions(url, plan.key as string, auto, meta, signal, uo);
      job.route = "translate";
      this.step(job, "read", "done", m(auto ? "detail.urlAuto" : "detail.urlTranslate", { lang: plan.from ?? "" }));
      const cues = await this.translate(job, source, plan.from, deps, signal, urlKey);
      await deps.cachePut(resultKey, writeSrt(cues));
      await this.recordTranslation(job, urlKey, cues, resultKey);
      return finish(cues);
    }

    // audio
    const wordsPage = await this.pageWordsKey(meta.webpageUrl || meta.id);
    const heard = await this.cachedPageWords(wordsPage);
    if (heard) {
      // heard before and the job stopped afterwards: only the translation is left, the audio is not downloaded again
      job.route = "translate";
      this.step(job, "read", "done", m("detail.transcriptReused"));
      const spokenLang = normalizeLangCode(heard.language);
      let cues = heard.cues;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else {
        this.setEstimate(job, "translate", Math.max(meta.durationSec, cueSpanSec(heard.cues)), heard.cues);
        await this.gate(job, { kind: "listen", where: "heard" });
        cues = await this.translate(job, heard.cues, spokenLang, deps, signal);
      }
      await deps.cachePut(resultKey, writeSrt(cues));
      await this.recordTranslation(job, urlKey, cues, resultKey);
      return finish(cues);
    }
    // the price, the yes, the key and the monthly limit, all before the download. A length nobody can tell is priced at
    // its most (the longest video Subtitly works on) and said so; the file is measured once it is here, and anything
    // longer than the limit stops before a cent is paid
    if (meta.noRecording) throw new YtdlpError("unavailable", "the live stream's recording is not available");
    const length = await this.lengthOf(meta, url, signal, uo);
    if (length && length > AUDIO_MAX_SEC) throw new DownloadLimitError("duration");
    // the site says the video is spoken in the subtitle language: listening only, no translation in the price
    const linkRoute = listenRoute(false, meta.language, job.lang);
    if (length) this.setEstimate(job, linkRoute, length);
    else {
      job.estimateUsd = this.cappedUsd(job, linkRoute);
      this.routes.set(job.id, linkRoute);
      this.emit(job);
    }
    await this.gate(job, { kind: "listen", ...(length ? {} : { cappedHours: AUDIO_MAX_SEC / 3600 }) });
    job.route = "transcribe";
    this.step(job, "read", "active", m("detail.urlAudio"));
    const dl = await deps.url.audio(url, meta, signal, { ...(uo ?? {}), ...(length ? {} : { lengthUnknown: true }) });
    try {
      if (!length) {
        // the file is here: its real length, at most the limit, and its real price (never more than the yes covered)
        const real = await deps.probe(dl.file).then((p) => p.durationSec, () => 0);
        // a file whose length cannot be read is never listened to on a guess (fail closed, before any paid call)
        if (!(real > 0)) throw new ProcessError("the length of the downloaded sound cannot be read", null, "");
        if (real > AUDIO_MAX_SEC) throw new DownloadLimitError("duration");
        this.setEstimate(job, linkRoute, real);
        await this.gate(job, { kind: "listen" });
      }
      const hash = await deps.contentHash(dl.file);
      this.step(job, "read", "active", m("detail.urlAudio"), 0);
      const { cues: spoken, language } = await this.transcribeWithCache(job, dl.file, hash, deps, signal, undefined, wordsPage);
      this.step(job, "read", "done", m("detail.urlAudio"));
      const spokenLang = normalizeLangCode(language);
      let cues = spoken;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else {
        // the site said the subtitle language, the speech says otherwise: the translation is its own question
        if (linkRoute === "listen") this.askHeardTranslation(job, spokenLang, length ?? cueSpanSec(spoken));
        cues = await this.translate(job, spoken, spokenLang, deps, signal);
      }
      await deps.cachePut(resultKey, writeSrt(cues));
      await this.recordTranslation(job, urlKey, cues, resultKey);
      return finish(cues);
    } finally {
      await dl.cleanup().catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- browser extension

  /** A media URL from the extension: pull its audio with ffmpeg, listen to it, translate. */
  private async runStream(job: Job, signal: AbortSignal): Promise<void> {
    const { deps } = this.ctx;
    const url = job.input.url as string;
    // the same page heard before: reuse it without downloading the audio again (a site may serve the same episode
    // from another server next time, so the audio fingerprint alone could miss and charge twice)
    // (kept by the page's address and the video's length: a site that changes the episode without changing the address)
    const secs = pageSecs(this.extra.get(job.id)?.videoSec);
    const pageUrl = job.input.pageUrl;
    const pageKeyOf = (sec: number | undefined): Promise<string> => this.cacheKeyFor({ kind: "page-result", page: normalizePageUrl(pageUrl as string), ...(sec ? { sec } : {}), lang: job.lang, models: this.modelNames(job) });
    const pageKey = pageUrl ? await pageKeyOf(secs[0]) : undefined;
    let pageHit: string | undefined;
    if (pageUrl && !job.force) for (const sec of secs) pageHit ??= (await deps.cacheGet(await pageKeyOf(sec))) || undefined;
    const pageCached = pageHit ? relayout(parseSubtitles(pageHit, "x.srt"), job.lang) : [];
    if (pageCached.length > 0) {
      job.route = "cached";
      this.step(job, "find", "done");
      this.step(job, "read", "done", m("detail.cached"));
      this.step(job, "translate", "skipped");
      return this.saveLink(job, pageCached);
    }
    this.step(job, "find", "done");
    const wordsPage = pageUrl ? await this.pageWordsKey(pageUrl, secs[0]) : undefined;
    let heard: Awaited<ReturnType<typeof this.cachedPageWords>>;
    if (pageUrl) for (const sec of secs) heard ??= await this.cachedPageWords(await this.pageWordsKey(pageUrl, sec));
    if (heard) {
      // heard before, then something stopped the job (a failed translation, the app quit): only the translation is left
      job.route = "translate";
      this.step(job, "read", "done", m("detail.transcriptReused"));
      const spokenLang = normalizeLangCode(heard.language);
      let cues = heard.cues;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else {
        this.setEstimate(job, "translate", cueSpanSec(cues), cues);
        await this.gate(job, { kind: "listen", where: "heard" });
        cues = await this.translate(job, heard.cues, spokenLang, deps, signal);
      }
      if (pageKey) await deps.cachePut(pageKey, writeSrt(cues));
      return this.saveLink(job, cues);
    }
    // the yes (the popup showed its price), the key and the limit before the sound is downloaded
    await this.gate(job, { kind: "listen" });
    // a stream address always comes from a web page (the extension): the checked path, with the page for the one exception
    return this.listenToStream(job, { url, headers: this.extra.get(job.id)?.headers, pageUrl: job.input.pageUrl, pageKey, wordsPage }, signal);
  }

  /**
   * The sound of a page's stream, from the download to the saved subtitles (the extension's stream jobs and the overlay's
   * page jobs): fetched through safe-net, measured, priced once more with its real length (the yes must cover it, and the
   * monthly limit), heard, translated, saved. expectSec: the stream must be about this long, or nothing is paid for it.
   * firstMinutes: the first minutes are translated and saved while the rest is still being heard (job.partial).
   */
  private async listenToStream(
    job: Job,
    src: { url: string; headers?: string | undefined; pageUrl?: string | undefined; pageKey?: string | undefined; wordsPage?: string | undefined; expectSec?: number | undefined; firstMinutes?: boolean; /** where the person is in the video */ positionSec?: number | undefined; /** how long the stream says it is */ lengthSec?: number | undefined },
    signal: AbortSignal,
  ): Promise<void> {
    const { deps } = this.ctx;
    this.step(job, "read", "active", m("detail.streamAudio"));
    job.route = "transcribe";
    // a long video that someone is watching: the minutes they are at are fetched and heard at once, while the whole
    // stream is still on its way (a film takes minutes to fetch). Only under a yes for a price that was shown (expectSec).
    const totalSec = src.lengthSec ?? src.expectSec ?? 0;
    type Fetched = Awaited<ReturnType<EngineDeps["streamAudio"]>>;
    let wholeFetch: Promise<Fetched> | undefined;
    let wholeHere = false;
    const fetchWhole = (): Promise<Fetched> => {
      if (!wholeFetch) {
        wholeFetch = deps.streamAudio(src.url, src.headers, this.ctx.workDir(), signal, { pageUrl: src.pageUrl });
        wholeFetch.then(
          () => (wholeHere = true),
          () => (wholeHere = true),
        );
      }
      return wholeFetch;
    };
    let aheadRun: Promise<AheadDone | undefined> | undefined;
    // (it stops with the job, and as soon as the rest of the job fails: nothing more is paid for a job that is over)
    const stopAhead = new AbortController();
    const passOn = (): void => stopAhead.abort(signal.reason);
    if (signal.aborted) passOn();
    else signal.addEventListener("abort", passOn, { once: true });
    let before = this.aheads.get(job.id);
    const canHearAhead = !!src.firstMinutes && !!deps.streamWindow && !!src.expectSec && totalSec >= AHEAD_FROM_SEC;
    // minutes of this video that an earlier job heard and paid for before it failed: never heard again
    let kept: { stretches: HeardBefore[]; early?: EarlyDone } | undefined;
    if (!before && src.firstMinutes && src.pageUrl && !job.force) {
      kept = await this.cachedAhead(src.pageUrl, job.lang, src.expectSec);
      const at = Math.max(0, src.positionSec ?? 0);
      const here = kept?.stretches.find((h) => at >= h.startSec - 5 && at <= h.endSec - 60);
      if (kept && (here || !canHearAhead)) {
        // the person is inside what was kept (or no part can be fetched): those minutes are over the video at once
        const mine = here ?? (kept.stretches[0] as HeardBefore);
        before = { heard: mine, kept: kept.stretches.filter((h) => h !== mine), costUsd: 0, spentUsd: 0, paidBefore: true, ...(kept.early ? { early: kept.early } : {}) };
        this.aheads.set(job.id, before);
        if (before.early) await this.savePartial(job, join(this.ctx.outputDir(), `${safeFileName(job.input.title)}.video`), postProcessCues(before.early.raw, { lang: job.lang }), before.early.untilMs, Math.round(before.heard.startSec * 1000)).catch(() => undefined);
      }
    }
    if (before) aheadRun = Promise.resolve(before);
    else if (canHearAhead) {
      // the watched minutes get the connection first: the whole stream starts to come once the first part's sound is
      // here (or when it is clear there will be no part). Minutes kept from another place in the film are left out of
      // the new part and handed on with it: the person gets the part where they are now, and nothing is heard twice.
      let firstFetched: () => void = () => undefined;
      const fetched = new Promise<void>((r) => (firstFetched = r));
      const others = kept;
      const withKept = (done: AheadDone | undefined): AheadDone | undefined => {
        if (!others) return done;
        if (!done) return { heard: others.stretches[0] as HeardBefore, kept: others.stretches.slice(1), costUsd: 0, spentUsd: 0, paidBefore: true, ...(others.early ? { early: others.early } : {}) };
        const early = done.early && others.early ? { ...done.early, source: [...done.early.source, ...others.early.source], raw: [...done.early.raw, ...others.early.raw], untilMs: Math.max(done.early.untilMs, others.early.untilMs) } : (done.early ?? others.early);
        return { ...done, kept: others.stretches, ...(early ? { early } : {}) };
      };
      aheadRun = this.listenAhead(job, src, totalSec, stopAhead.signal, { fetched: firstFetched, wholeHere: () => wholeHere }, others?.stretches ?? []).then(
        (done) => {
          const all = withKept(done);
          if (all) this.aheads.set(job.id, all);
          return all;
        },
        () => {
          const all = withKept(undefined);
          if (all) this.aheads.set(job.id, all);
          return all;
        },
      );
      await Promise.race([fetched, aheadRun]);
    }
    let dl: Fetched;
    try {
      dl = await fetchWhole();
    } catch (e) {
      // the whole stream did not come. What was heard ahead stays (a second look at the page may bring a fresh address);
      // a part that is still being heard is stopped
      if (!(e instanceof StreamFetchError)) stopAhead.abort();
      await aheadRun;
      signal.removeEventListener("abort", passOn);
      throw e;
    }
    try {
      // the length is known now: the price, and the monthly limit once more, before anything is paid for
      const length = await deps.probe(dl.file).then((p) => p.durationSec, () => 0);
      if (length > AUDIO_MAX_SEC) throw new DownloadLimitError("duration");
      // the sound that came is not the video the person watches (another length): not listened to, nothing paid
      if (src.expectSec && length > 0 && !lengthFits(length, src.expectSec)) throw new PageSoundError("otherVideo");
      if (length > 0) {
        // the real price: the yes must cover it (the popup's price was worked out before the sound was here), and the limit
        this.setEstimate(job, "transcribe", length);
        await this.gate(job, { kind: "listen" });
      }
      const hash = await deps.contentHash(dl.file);
      const models = this.modelNames(job);
      const resultKey = await this.cacheKeyFor({ kind: "result", hash, lang: job.lang, models });
      const hit = job.force ? undefined : await deps.cacheGet(resultKey);
      const cached = hit ? relayout(parseSubtitles(hit, "x.srt"), job.lang) : [];
      if (cached.length > 0) {
        job.route = "cached";
        this.step(job, "read", "done", m("detail.cached"));
        this.step(job, "translate", "skipped");
        if (src.pageKey) await deps.cachePut(src.pageKey, writeSrt(cached));
        return this.saveLink(job, cached);
      }
      // the sound is here: from now on it is being listened to (a progress on the step: the overlay's card says
      // "Listening" from here, "Fetching the sound" before)
      this.step(job, "read", "active", m("detail.streamAudio"), 0);
      // a watched page: the first minutes go over the video while the rest is still being heard (the same file name as the result)
      const ahead = aheadRun ? await aheadRun : undefined;
      signal.throwIfAborted();
      const early = src.firstMinutes && !ahead ? { videoPath: join(this.ctx.outputDir(), `${safeFileName(job.input.title)}.video`) } : undefined;
      // (what was heard ahead is not sent again, and what it cost is part of what the yes covers)
      const { cues: spoken, language, early: firstMade } = await this.transcribeWithCache(job, dl.file, hash, deps, signal, early, src.wordsPage, ahead ? { heard: [ahead.heard, ...(ahead.kept ?? [])] } : {});
      const firstDone = ahead ? Promise.resolve(ahead.early) : firstMade;
      this.step(job, "read", "done", m("detail.streamAudio"));
      const spokenLang = normalizeLangCode(language);
      let cues = spoken;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else cues = await this.translate(job, spoken, spokenLang, deps, signal, src.firstMinutes ? hash : undefined, firstDone);
      await deps.cachePut(resultKey, writeSrt(cues));
      if (src.pageKey) await deps.cachePut(src.pageKey, writeSrt(cues));
      return this.saveLink(job, cues);
    } finally {
      stopAhead.abort();
      signal.removeEventListener("abort", passOn);
      await aheadRun;
      await dl.cleanup().catch(() => undefined);
    }
  }

  /**
   * The minutes a person is watching, before the whole stream is here: a part of the stream from a little before where
   * they are, heard and translated quickly, and saved as the job's partial (the overlay shows it over the video at
   * once). The first part is short, so the first lines come soon; while the whole stream is still on its way, or the
   * heard minutes do not reach far enough ahead of the person, the next part follows where the last one ended. What was
   * heard is handed on, so the rest of the job neither listens to nor translates those minutes again.
   * hooks.fetched: the first part's sound is here (the whole stream may have the connection now).
   */
  private async listenAhead(
    job: Job,
    src: { url: string; headers?: string | undefined; pageUrl?: string | undefined; positionSec?: number | undefined },
    totalSec: number,
    signal: AbortSignal,
    hooks: { fetched(): void; wholeHere(): boolean },
    /** stretches an earlier job heard: the parts never reach into them */
    avoid: readonly HeardBefore[] = [],
  ): Promise<AheadDone | undefined> {
    const { deps } = this.ctx;
    if (!deps.streamWindow) return undefined;
    const startedAt = Date.now();
    const at = Math.min(Math.max(0, src.positionSec ?? 0), Math.max(0, totalSec - 60));
    const asrModel = this.modelNames(job).transcription;
    const listenPerSec = pricePerHour({ translationModel: this.modelNames(job).translation, transcriptionModel: asrModel, reviewPass: this.ctx.settings().reviewPass }).listen / 3600;
    const yes = this.yesOf(job);
    const videoPath = join(this.ctx.outputDir(), `${safeFileName(job.input.title)}.video`);
    let done: AheadDone | undefined;
    // what is over the video so far: every part's lines, in order
    let shown: Cue[] = [];
    let bible: unknown;
    const renumber = (cues: Cue[], from: number): Cue[] => cues.map((c, i) => ({ ...c, id: from + i + 1 }));

    /** One part: fetched, heard, translated, shown. False: nothing came of it (the parts before it stand). */
    const part = async (startSec: number, durSec: number, exactStart: boolean): Promise<boolean> => {
      const win = await (deps.streamWindow as NonNullable<EngineDeps["streamWindow"]>)(src.url, src.headers, this.ctx.workDir(), signal, { pageUrl: src.pageUrl }, { startSec, durSec, ...(exactStart ? { exactStart: true } : {}) });
      hooks.fetched();
      try {
        let paid = 0;
        let sentSec = 0;
        let r: TranscribeResult;
        try {
          r = await deps.transcribe({
            path: win.file,
            model: asrModel,
            workDir: this.ctx.workDir(),
            signal,
            // the yes covers this part too: a piece that would take the job past it is not sent (list price, like the rest)
            beforeChunk: (sec) => {
              if (yes !== undefined && job.costUsd + Math.max(paid, listenPerSec * sentSec) + listenPerSec * Math.max(0, sec) > yes * APPROVED_SLACK + 1e-9) return false;
              sentSec += Math.max(0, sec);
              return true;
            },
            onChunk: (_done, _total, _sec, usd) => void (paid += usd ?? 0),
          });
        } catch (e) {
          // the pieces it did hear were paid for: they are on the job, so the rest of the job has that much less to spend
          if (paid > 0) this.addCost(job, paid);
          throw e;
        }
        this.addCost(job, r.costUsd);
        const cost = r.costUsd ?? paid;
        const shift = Math.round(win.startSec * 1000);
        const untilMs = Math.round(win.endSec * 1000);
        const words = r.words.map((w) => ({ ...w, start: w.start + shift, end: w.end + shift }));
        if (!done) done = { heard: { startSec: win.startSec, endSec: win.endSec, words, ...(r.language ? { language: r.language } : {}) }, costUsd: cost, spentUsd: cost };
        else {
          done.heard = { ...done.heard, endSec: win.endSec, words: [...done.heard.words, ...words] };
          done.costUsd += cost;
          done.spentUsd += cost;
        }
        const source = renumber(firstPartCues(words, { lang: r.language }, untilMs), shown.length);
        if (source.length === 0 || signal.aborted) return true;
        const spoken = normalizeLangCode(r.language ?? done.heard.language);
        try {
          let lines = source;
          if (!(spoken && spoken === job.lang)) {
            const t = await deps.translate({
              cues: source,
              from: spoken,
              to: job.lang,
              title: job.input.title,
              model: this.modelNames(job).translation,
              signal,
              quick: true,
              resume: false,
              // (the quick story notes are made once, with the first part)
              ...(bible ? { bible } : {}),
              ...this.translateRoom(job),
              onProgress: () => undefined,
            });
            this.addCost(job, t.costUsd);
            done.spentUsd += t.costUsd ?? 0;
            bible ??= t.bible;
            lines = t.cues;
            const raw = t.rawCues ?? t.cues;
            done.early = done.early ? { ...done.early, source: [...done.early.source, ...source], raw: [...done.early.raw, ...raw], untilMs } : { source, raw, untilMs, ...(t.bible ? { bible: t.bible } : {}) };
          }
          shown = [...shown, ...lines];
          await this.savePartial(job, videoPath, shown, untilMs, Math.round(done.heard.startSec * 1000));
        } catch (e) {
          // these minutes over the video are an extra: the job goes on without them (what was heard still counts, and so
          // does what a translation that stopped half-way had paid)
          this.countFailed(job, e);
          done.spentUsd = Math.max(done.spentUsd, job.costUsd);
        }
        return true;
      } finally {
        await win.cleanup().catch(() => undefined);
      }
    };

    let first = Math.max(0, at - AHEAD_BACK_SEC);
    // a kept stretch that holds the start: the part begins exactly where it ends (it ended at a quiet moment)
    const under = avoid.find((h) => first >= h.startSec && first < h.endSec);
    if (under) first = under.endSec;
    // ...and the parts stop where the next kept stretch begins
    const limit = Math.min(totalSec, ...avoid.filter((h) => h.startSec > first).map((h) => h.startSec));
    if (limit - first < 20) return undefined;
    await part(first, Math.min(Math.max(at, first) - first + AHEAD_FIRST_SEC, limit - first), !!under);
    for (let n = 1; done && n < AHEAD_MAX_PARTS && !signal.aborted; n++) {
      const reached: number = (done as AheadDone).heard.endSec;
      if (reached >= totalSec - 30 || reached >= limit - 20) break;
      // the person keeps watching while this runs
      const personAt = at + (Date.now() - startedAt) / 1000;
      if (hooks.wholeHere() && reached - personAt >= AHEAD_KEEP_SEC) break;
      try {
        if (!(await part(reached, Math.min(AHEAD_SEC, limit - reached), true))) break;
      } catch {
        // a later part did not come: the ones before it stand
        break;
      }
      if ((done as AheadDone).heard.endSec <= reached + 1) break;
    }
    return done;
  }

  // ---------------------------------------------------------------- the overlay: a page the person is watching

  /**
   * "From the sound" for a video that plays in a browser (the overlay, no extension). The person clicked the price on the
   * card; the app then opens the page a second time, in its own hidden window (deps.readPage), finds the stream of the
   * video they watch (by its length) and listens to it like any page stream. The price comes from the length the player
   * reported, so the yes, the key and the monthly limit are settled before the page is even opened; a stream whose length
   * does not fit is never listened to, so nothing is paid for an advert, a trailer or another video.
   */
  private async runPage(job: Job, signal: AbortSignal): Promise<void> {
    const { deps } = this.ctx;
    const page = this.pages.get(job.id);
    if (!page) throw new NoSourceError();
    // the same video of the same page made before: free, and the page is not opened at all (another episode under the
    // same address is another video: its length says so)
    const secs = pageSecs(page.durationSec);
    const pageKeyOf = (sec: number | undefined): Promise<string> => this.cacheKeyFor({ kind: "page-result", page: normalizePageUrl(page.url), ...(sec ? { sec } : {}), lang: job.lang, models: this.modelNames(job) });
    const pageKey = await pageKeyOf(secs[0]);
    let pageHit: string | undefined;
    if (!job.force) for (const sec of secs) pageHit ??= (await deps.cacheGet(await pageKeyOf(sec))) || undefined;
    const pageCached = pageHit ? relayout(parseSubtitles(pageHit, "x.srt"), job.lang) : [];
    if (pageCached.length > 0) {
      job.route = "cached";
      this.step(job, "find", "done");
      this.step(job, "read", "done", m("detail.cached"));
      this.step(job, "translate", "skipped");
      return this.saveLink(job, pageCached);
    }
    const wordsPage = await this.pageWordsKey(page.url, secs[0]);
    let heard: Awaited<ReturnType<typeof this.cachedPageWords>>;
    for (const sec of secs) heard ??= await this.cachedPageWords(await this.pageWordsKey(page.url, sec));
    if (heard) {
      // heard before, then something stopped the job: only the translation is left, the page is not opened again
      job.route = "translate";
      this.step(job, "find", "done");
      this.step(job, "read", "done", m("detail.transcriptReused"));
      const spokenLang = normalizeLangCode(heard.language);
      let cues = heard.cues;
      if (spokenLang && spokenLang === job.lang) this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      else {
        this.setEstimate(job, "translate", cueSpanSec(cues), cues);
        await this.gate(job, { kind: "listen", where: "heard" });
        cues = await this.translate(job, heard.cues, spokenLang, deps, signal);
      }
      await deps.cachePut(pageKey, writeSrt(cues));
      return this.saveLink(job, cues);
    }
    // the price from the length the player reported: the yes, the key and the limit before the page is opened
    const expectSec = page.durationSec && page.durationSec > 0 ? page.durationSec : undefined;
    if (expectSec && expectSec > AUDIO_MAX_SEC) throw new DownloadLimitError("duration");
    if (expectSec) this.setEstimate(job, "transcribe", expectSec);
    await this.gate(job, { kind: "listen" });
    if (!deps.readPage || !deps.streamLength) throw new PageSoundError("unavailable");

    try {
      for (let attempt = 0; ; attempt++) {
        this.step(job, "find", "active", m(attempt === 0 ? "detail.pageOpen" : "detail.pageAgain"));
        const stream = await this.streamOfPage(page.url, expectSec, signal);
        this.step(job, "find", "done", m("detail.pageFound"));
        try {
          return await this.listenToStream(job, { url: stream.url, headers: stream.headers, pageUrl: page.url, pageKey, wordsPage, expectSec, firstMinutes: true, positionSec: page.positionSec, lengthSec: stream.lengthSec }, signal);
        } catch (e) {
          // the address the page handed out had run out (a token of a minute or two): one more look at the page gives a
          // fresh one. Only while nothing was paid for the whole video (what was heard ahead of it is kept and not heard
          // again), and only once.
          if (!(e instanceof StreamFetchError) || attempt > 0 || signal.aborted || job.costUsd > (this.aheads.get(job.id)?.spentUsd ?? 0) + 1e-9) throw e;
        }
      }
    } catch (e) {
      // the job did not finish, but minutes of it were heard: they are kept for the next try on this page
      const heard = this.aheads.get(job.id);
      if (heard) await deps.cachePut(await this.aheadKey(page.url, secs[0]), JSON.stringify({ stretches: [heard.heard, ...(heard.kept ?? [])], lang: job.lang, ...(heard.early ? { early: heard.early } : {}) })).catch(() => undefined);
      throw e;
    } finally {
      this.aheads.delete(job.id);
    }
  }

  /**
   * The page reader's part: open the page, measure the streams its player loads (best first) and take the one whose
   * length is the video's. Without a known length the long one is taken (an advert or a trailer is short). When nothing
   * fits, the error says why, in this order: protected, live, another video, a page that wants a sign-in, a page that
   * did not open, no video at all.
   */
  private async streamOfPage(pageUrl: string, expectSec: number | undefined, signal: AbortSignal): Promise<PageStreamCandidate & { lengthSec?: number }> {
    const { deps } = this.ctx;
    const lengths = new Map<string, StreamLength>();
    const measure = async (c: PageStreamCandidate): Promise<StreamLength> => {
      try {
        const sec = await (deps.streamLength as NonNullable<EngineDeps["streamLength"]>)(c.url, c.headers, signal, { pageUrl });
        return sec && sec > 0 ? sec : "unknown";
      } catch (e) {
        if (signal.aborted) throw e;
        const kind = (e as { name?: string; kind?: string }).name === "UnsupportedHlsError" ? (e as { kind?: string }).kind : undefined;
        // the stream's server could not be reached at all (the connection dropped): not "a page without a video"
        if (!kind && unreached(e)) return "unreached";
        return kind === "live" ? "live" : kind === "protected" ? "drm" : "unreadable";
      }
    };
    let chosen: PageStreamCandidate | undefined;
    const accept = async (candidates: PageStreamCandidate[]): Promise<number | undefined> => {
      for (const [i, c] of candidates.slice(0, PAGE_PROBE_MAX).entries()) {
        if (signal.aborted) return undefined;
        if (!lengths.has(c.url)) lengths.set(c.url, await measure(c));
        const sec = lengths.get(c.url);
        if (typeof sec === "number" && (expectSec ? lengthFits(sec, expectSec) : sec >= PAGE_LONG_SEC)) {
          chosen = c;
          return i;
        }
      }
      return undefined;
    };
    const reading = await (deps.readPage as NonNullable<EngineDeps["readPage"]>)(pageUrl, { signal, accept });
    signal.throwIfAborted();
    if (!chosen && !expectSec) {
      // no length to go by and no long stream: the longest one that could be measured
      const measured = reading.candidates.map((c) => ({ c, sec: lengths.get(c.url) })).filter((x): x is { c: PageStreamCandidate; sec: number } => typeof x.sec === "number");
      chosen = measured.sort((a, b) => b.sec - a.sec)[0]?.c;
    }
    if (chosen) {
      const sec = lengths.get(chosen.url);
      return { ...chosen, ...(typeof sec === "number" ? { lengthSec: sec } : {}) };
    }
    const seen = [...lengths.values()];
    if (reading.drm || seen.includes("drm")) throw new PageSoundError("drm");
    if (seen.includes("live")) throw new LiveStreamError();
    if (seen.some((v) => typeof v === "number")) throw new PageSoundError("otherVideo");
    // the page showed its streams, but none of them could be reached: the connection, not the page (it can be tried again)
    if (seen.length > 0 && seen.every((v) => v === "unreached")) throw new StreamFetchError("the page's streams could not be reached");
    if (reading.problem === "local") throw new PageSoundError("local");
    if (reading.problem === "blocked") throw new PageSoundError("blocked");
    if (reading.problem === "failed") throw new PageSoundError("failed");
    throw new PageSoundError("noVideo");
  }

  /** Subtitles the extension already found on the page: translate (unless already in the language) and save. */
  private async runCues(job: Job, signal: AbortSignal): Promise<void> {
    const x = this.extra.get(job.id);
    const source = x?.cues ?? [];
    this.step(job, "find", "done");
    this.step(job, "read", "done", m("detail.pageSubtitles"));
    if (x?.sourceLang && x.sourceLang === job.lang) {
      this.step(job, "translate", "skipped", m("detail.sameLanguage", { lang: job.lang }));
      return this.saveLink(job, source);
    }
    const text = writeSrt(source);
    const resultKey = await this.cacheKeyFor({ kind: "cues-result", text, lang: job.lang, models: this.modelNames(job) });
    const hit = job.force ? undefined : await this.ctx.deps.cacheGet(resultKey);
    const cached = hit ? relayout(parseSubtitles(hit, "x.srt"), job.lang) : [];
    if (cached.length > 0) {
      job.route = "cached";
      this.step(job, "translate", "skipped", m("detail.cached"));
      return this.saveLink(job, cached);
    }
    this.setEstimate(job, "translate", cueSpanSec(source), source);
    await this.gate(job, { kind: "translate", ...(x?.sourceLang ? { from: x.sourceLang } : {}), where: "page" });
    job.route = "translate";
    const cues = await this.translate(job, source, x?.sourceLang, this.ctx.deps, signal);
    await this.ctx.deps.cachePut(resultKey, writeSrt(cues));
    return this.saveLink(job, cues);
  }

  /** Save a job that has no video file: into the Subtitly folder, named after the page title. */
  private saveLink(job: Job, cues: Cue[]): Promise<void> {
    const base = safeFileName(job.input.title);
    return this.save(job, join(this.ctx.outputDir(), base), cues, true, `${base}.${job.lang}.srt`);
  }

  // ---------------------------------------------------------------- shared

  private async translate(job: Job, source: Cue[], from: string | undefined, deps: EngineDeps, signal: AbortSignal, hash?: string, early?: Promise<EarlyDone | undefined>): Promise<Cue[]> {
    this.step(job, "translate", "active");
    const model = this.modelNames(job).translation;
    // another model than the one in Settings (the person took the offered fallback): what the first one finished is reused
    const firstModel = job.model && job.model !== this.settingsModel() ? this.settingsModel() : undefined;
    // the story notes are kept per video and language: a retry (after a failed batch, a cap, a lost connection) reuses them
    let bible: unknown;
    let bibleKey: string | undefined;
    if (hash) {
      bibleKey = await this.cacheKeyFor({ kind: "bible", hash, lang: job.lang, model });
      const saved = (await deps.cacheGet(bibleKey)) ?? (firstModel ? await deps.cacheGet(await this.cacheKeyFor({ kind: "bible", hash, lang: job.lang, model: firstModel })) : undefined);
      if (saved) {
        try {
          bible = JSON.parse(saved);
        } catch {
          bible = undefined;
        }
      }
    }
    // the first minutes were translated while the rest was being heard: those lines are kept, the rest is sent
    const first = early ? await early.catch(() => undefined) : undefined;
    const prefilled = first ? reuseEarly(source, first.source, first.raw, first.untilMs) : undefined;
    // The text exists now, so its price is known far better than from the film's length. When the person's yes does not
    // cover it any more (a talkative film, a listening that cost more than its list price), the question comes BEFORE
    // anything of the translation is paid, with the price of what is left: never a translation that stops half-way.
    // What was heard is kept, so the yes to that question pays for the translation only.
    const yes = this.yesOf(job);
    if (yes !== undefined) {
      const left = this.textUsd(job, prefilled ? source.filter((c) => !prefilled.has(c.id)) : source);
      if (job.costUsd + left > yes * APPROVED_SLACK + 1e-9) {
        job.estimateUsd = left;
        this.routes.set(job.id, "translate");
        throw new ConfirmPaidError(left, { kind: "listen", where: "heard" });
      }
    }
    // finished batches and the story notes are saved in the job's own folder as they complete: a crash, a cap or a lost
    // connection continues from there without paying again. The folder is removed once the result is saved.
    const checkpointDir = deps.dropCheckpoint ? await this.checkpointDirFor(hash ?? source, job.lang, model) : undefined;
    const reuseFrom = firstModel && deps.dropCheckpoint ? await this.checkpointDirFor(hash ?? source, job.lang, firstModel) : undefined;
    let r: TranslateResult;
    try {
      r = await deps.translate({
        cues: source,
        from,
        to: job.lang,
        title: job.input.title,
        model,
        signal,
        ...(bible ? { bible } : {}),
        ...(prefilled && prefilled.size > 0 ? { prefilled } : {}),
        ...(first?.bible && !bible ? { priorBible: first.bible } : {}),
        ...(checkpointDir ? { checkpointDir, resume: !job.force } : {}),
        ...(reuseFrom && !job.force ? { reuseFrom } : {}),
        ...this.translateRoom(job),
        onProgress: (done, total) => this.step(job, "translate", "active", total > 1 ? m("detail.progress", { done, total }) : undefined, total > 0 ? done / total : undefined),
      });
    } catch (e) {
      this.countFailed(job, e);
      // the model refused or answered badly: the window offers the fallback model WITH its price, as a new question;
      // the batches already finished stay in the checkpoint and are not paid for again, whichever the person picks
      if (!signal.aborted && model !== FALLBACK_TRANSLATION_MODEL && offersFallback(e) && (job.input.kind === "file" || job.input.kind === "url")) {
        const s = this.ctx.settings();
        const length = this.durations.get(job.id) ?? cueSpanSec(source);
        const usd = estimateUsd("translate", length, { translationModel: FALLBACK_TRANSLATION_MODEL, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass });
        if (usd > 0) this.fallbacks.set(job.id, { model: FALLBACK_TRANSLATION_MODEL, label: TRANSLATION_MODELS.find((x) => x.id === FALLBACK_TRANSLATION_MODEL)?.label ?? FALLBACK_TRANSLATION_MODEL, estimateUsd: usd, maxUsd: maxUsdFor(usd) });
      }
      throw e;
    }
    this.addCost(job, r.costUsd);
    if (hash && bibleKey && r.bible && !bible) {
      await deps.cachePut(bibleKey, JSON.stringify(r.bible));
      const key = bibleKey;
      await this.note(hash, job.input.title, (rec) => {
        (rec.story ??= {})[job.lang] = { model, at: this.now(), key };
      });
    }
    this.step(job, "translate", "done", r.fallbackModel ? m("detail.fallback", { model: r.fallbackModel }) : undefined);
    if (checkpointDir) this.checkpointsOf(job.id).push(checkpointDir);
    return r.cues;
  }

  /**
   * Write `<video base>.<lang>.srt` next to the video; if that folder refuses, use the Subtitly folder.
   * For links (`forceFallback`) there is no video, so the file goes straight to the Subtitly folder.
   */
  private async save(job: Job, videoOrBase: string, cues: Cue[], forceFallback = false, fileName?: string): Promise<void> {
    this.step(job, "save", "active");
    const text = `\ufeff${writeSrt(cues)}`;
    const { deps } = this.ctx;
    const name = fileName ?? `${basename(videoOrBase, extname(videoOrBase))}.${job.lang}.srt`;
    let target = forceFallback ? join(this.ctx.outputDir(), name) : join(dirname(videoOrBase), name);
    let beside = !forceFallback;
    try {
      await deps.writeText(target, text);
    } catch (e) {
      if (forceFallback || !SAVE_FALLBACK_CODES.has((e as NodeJS.ErrnoException)?.code ?? "")) throw e;
      target = join(this.ctx.outputDir(), name);
      beside = false;
      await deps.writeText(target, text);
    }
    job.output = { path: target, cues: cues.length, besideVideo: beside };
    this.step(job, "save", "done", m("detail.fileSaved", { n: cues.length }));
  }
}

export { NoKeyError };
