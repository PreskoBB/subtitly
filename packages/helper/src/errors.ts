import { ModelReplyError, ProviderError, redactSecrets } from "@subtitly/core";
import { BatchTranslationError } from "@subtitly/core";
import { FfmpegMissingError, ProcessError } from "@subtitly/core/node";
import { maxUsdFor } from "./estimate.js";

export type ErrorCode =
  | "noKey"
  | "badKey"
  | "noCredit"
  | "busy"
  | "network"
  | "unreachable"
  | "noAudio"
  | "fileMissing"
  | "ffmpeg"
  | "ytdlp"
  | "botCheck"
  | "streamFetch"
  | "unreadable"
  | "diskFull"
  | "unavailable"
  | "badReply"
  | "noSource"
  | "cap"
  | "confirmPaid"
  | "localAddress"
  | "liveStream"
  | "tooLong"
  | "overBudget"
  | "pageDrm"
  | "pageBlocked"
  | "pageNoVideo"
  | "pageOtherVideo"
  | "pageFailed"
  | "pageLocal"
  | "generic";

/** What the window offers next to the message. */
/** confirm: the person agrees to the shown cost and the same request is sent again with that consent. */
/** none: trying again cannot help (a refused address, a stream that cannot be listened to): no "Try again" button. */
export type ErrorFix = "connect" | "credit" | "settings" | "retry" | "confirm" | "none";

/** What a paid step is, for the price question the window asks before it runs (confirmPaid). */
export interface PaidAsk {
  /** translate: subtitles in another language exist; listen: make them from the sound. */
  kind: "translate" | "listen";
  /** The language of the subtitles that would be translated (ISO 639-1), when known. */
  from?: string;
  /** Where those subtitles are. */
  where?: "sidecar" | "embedded" | "online" | "captions" | "page" | "heard";
  /** Epoch ms of an earlier request for this film that found nothing and whose paid listening never finished. */
  before?: number;
  /** The length could not be found out: the price is the most it can cost, for a video of at most this many hours. */
  cappedHours?: number;
}

/** A translation failed with a model that has a fallback: the window offers it, with its price, as a new yes. */
export interface FallbackOffer {
  model: string;
  label: string;
  estimateUsd: number;
  /** The most it can cost (the yes is given for this: approvedUsd). */
  maxUsd: number;
}

export interface JobError {
  code: ErrorCode;
  /** Technical detail, secrets removed. Shown only for "generic". */
  detail?: string;
  /** For cap and confirmPaid: the amounts the message mentions (USD; the window shows euros). */
  estimateUsd?: number;
  /** For confirmPaid: the most the step can cost ("about estimateUsd, at most maxUsd"); a yes is given for this (approvedUsd). */
  maxUsd?: number;
  capUsd?: number;
  /** For cap: what this month has spent so far (USD). */
  spentUsd?: number;
  /** For confirmPaid: what the paid step is (the window words its price question from it). */
  ask?: PaidAsk;
  /** For a failed translation: another model the person may try, at its price. */
  fallback?: FallbackOffer;
  fix: ErrorFix;
}

export class NoKeyError extends Error {
  constructor() {
    super("No OpenRouter key");
    this.name = "NoKeyError";
  }
}

/** The monthly spending limit (Settings) would be passed by this job. */
export class CapError extends Error {
  constructor(
    readonly capUsd: number,
    readonly spentUsd: number,
  ) {
    super(`The monthly spending limit of ${capUsd.toFixed(2)} USD is reached`);
    this.name = "CapError";
  }
}

/** A site's file reads as another language than the one the site labelled it with (a Serbian file listed as Bulgarian). */
export class WrongLanguageError extends Error {
  constructor(readonly measured?: string) {
    super(`The file is not in the language it was labelled with${measured ? ` (it reads as ${measured})` : ""}`);
    this.name = "WrongLanguageError";
  }
}

/** A paid step (translating, listening) has no yes for its price yet: the job stops here and the window asks. */
export class ConfirmPaidError extends Error {
  constructor(
    readonly estimateUsd: number | undefined,
    readonly ask?: PaidAsk,
  ) {
    super("A paid step needs the person's go-ahead");
    this.name = "ConfirmPaidError";
  }
}

/** A link that is live, has no end, or whose length cannot be known: nothing is downloaded or paid for. */
export class LiveStreamError extends Error {
  constructor(message = "The video is live or its length is unknown") {
    super(message);
    this.name = "LiveStreamError";
  }
}

/** A paid step was stopped before it would cost more than the most the person agreed to (approvedUsd). */
export class OverBudgetError extends Error {
  constructor() {
    super("Stopped before passing the price the person agreed to");
    this.name = "OverBudgetError";
  }
}

/** A download went past one of its hard limits (length, size, time): it was stopped and its partial file deleted. */
export class DownloadLimitError extends Error {
  constructor(readonly limit: "duration" | "size" | "time") {
    super(`The download went past its ${limit} limit and was stopped`);
    this.name = "DownloadLimitError";
  }
}
export class NoAudioError extends Error {
  constructor() {
    super("The video has no audio track");
    this.name = "NoAudioError";
  }
}
export class SourceMissingError extends Error {
  constructor(readonly path: string) {
    super(`File not found: ${path}`);
    this.name = "SourceMissingError";
  }
}
export class NoSourceError extends Error {
  constructor() {
    super("No video or link given");
    this.name = "NoSourceError";
  }
}
/** ffmpeg could not fetch the sound of a stream the browser extension named (the site refused it, the address expired, the connection broke). */
export class StreamFetchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StreamFetchError";
  }
}
/**
 * "From the sound" for a video that plays in a browser: the app opened the page in its own hidden window to find the
 * video's stream, and could not use what it found. Each kind has its own plain sentence (no stream is paid for):
 *   drm: the video is protected, nobody can read its sound; blocked: the page wants a sign-in or a "not a robot" check;
 *   noVideo: no stream this can read showed up; otherVideo: the page played another video (another length) than the
 *   one the person watches; failed: the page did not open; local: the page is on this PC or the local network (the app
 *   opens only public pages by itself); unavailable: this build has no page reader.
 */
export class PageSoundError extends Error {
  constructor(readonly kind: "drm" | "blocked" | "noVideo" | "otherVideo" | "failed" | "local" | "unavailable") {
    super(`the page's sound cannot be had (${kind})`);
    this.name = "PageSoundError";
  }
}
export class YtdlpError extends Error {
  constructor(
    /** network: this PC seems to be offline; unreachable: other sites answer, this address does not. */
    readonly kind: "missing" | "bot" | "unavailable" | "network" | "unreachable" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "YtdlpError";
  }
}

const FIX: Record<ErrorCode, ErrorFix> = {
  noKey: "connect",
  badKey: "connect",
  noCredit: "credit",
  busy: "retry",
  network: "retry",
  unreachable: "retry",
  noAudio: "retry",
  fileMissing: "retry",
  ffmpeg: "retry",
  ytdlp: "settings",
  botCheck: "retry",
  streamFetch: "retry",
  unreadable: "retry",
  diskFull: "retry",
  unavailable: "retry",
  badReply: "settings",
  noSource: "retry",
  cap: "settings",
  confirmPaid: "confirm",
  localAddress: "none",
  liveStream: "none",
  tooLong: "none",
  // what was done is kept (heard words, finished lines): trying again asks the price of what is left
  overBudget: "retry",
  pageDrm: "none",
  pageBlocked: "none",
  pageNoVideo: "none",
  pageOtherVideo: "none",
  pageFailed: "retry",
  pageLocal: "none",
  generic: "retry",
};

/** Map anything a job can throw to a code the window renders in plain words (en or bg). */
export function classifyError(e: unknown): JobError {
  const code = codeOf(e);
  const err: JobError = { code, fix: FIX[code] };
  if (e instanceof ConfirmPaidError && e.estimateUsd !== undefined) {
    err.estimateUsd = e.estimateUsd;
    err.maxUsd = maxUsdFor(e.estimateUsd);
  }
  if (e instanceof ConfirmPaidError && e.ask) err.ask = e.ask;
  if (e instanceof CapError) {
    err.capUsd = e.capUsd;
    err.spentUsd = e.spentUsd;
  }
  if (code === "generic") err.detail = redactSecrets(String((e as Error)?.message ?? e)).slice(0, 300);
  return err;
}

const NETWORK_CODES = /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_\w+)$/;

/** The error and the errors it wraps (cause), nearest first. */
function chainOf(e: unknown): { name?: string }[] {
  const out: { name?: string }[] = [];
  for (let x = e as { name?: string; cause?: unknown } | undefined, n = 0; x && typeof x === "object" && n < 6; x = x.cause as typeof x, n++) out.push(x);
  return out;
}

function codeOf(e: unknown): ErrorCode {
  if (e instanceof NoKeyError) return "noKey";
  if (e instanceof PageSoundError) return e.kind === "drm" ? "pageDrm" : e.kind === "blocked" ? "pageBlocked" : e.kind === "noVideo" ? "pageNoVideo" : e.kind === "otherVideo" ? "pageOtherVideo" : e.kind === "local" ? "pageLocal" : "pageFailed";
  // a page's stream on this PC or the home network (safe-net refused it before any connection), or one that cannot be
  // listened to (live, protected, a manifest form this does not read): plain words, not the generic error
  const chain = chainOf(e);
  if (chain.some((x) => x.name === "RefusedAddressError")) return "localAddress";
  // encrypted so that nobody may read it (DRM): its own plain sentence
  if (chain.some((x) => x.name === "UnsupportedHlsError" && (x as { kind?: string }).kind === "protected")) return "pageDrm";
  if (chain.some((x) => x.name === "UnsupportedHlsError" || x.name === "LiveStreamError")) return "liveStream";
  if (e instanceof DownloadLimitError) return "tooLong";
  if (e instanceof OverBudgetError) return "overBudget";
  if (e instanceof CapError) return "cap";
  if (e instanceof ConfirmPaidError) return "confirmPaid";
  if (e instanceof NoAudioError) return "noAudio";
  if (e instanceof NoSourceError) return "noSource";
  if (e instanceof SourceMissingError) return "fileMissing";
  if (e instanceof FfmpegMissingError) return "ffmpeg";
  if (e instanceof StreamFetchError) return "streamFetch";
  if (e instanceof YtdlpError) return e.kind === "missing" ? "ytdlp" : e.kind === "bot" ? "botCheck" : e.kind === "unavailable" ? "unavailable" : e.kind === "network" ? "network" : e.kind === "unreachable" ? "unreachable" : "generic";
  if (e instanceof ProviderError) {
    if (e.status === 401 || e.status === 403) return "badKey";
    if (e.status === 402) return "noCredit";
    if (e.status === 429) return "busy";
    // a request that ran out of time is the provider being slow, not the person's connection being down
    if (/timed out|timeout/i.test(e.message)) return "busy";
    if (/network error|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|UND_ERR|fetch failed/i.test(e.message)) return "network";
    if (e.status !== undefined && e.status >= 500) return "busy";
    return "generic";
  }
  if (e instanceof ModelReplyError || e instanceof BatchTranslationError) return "badReply";
  // ffmpeg / ffprobe ran and could not make sense of the file
  if (e instanceof ProcessError) return "unreadable";
  const name = (e as Error)?.name;
  if (name === "TimeoutError") return "busy";
  const code = (e as NodeJS.ErrnoException)?.code;
  const causeCode = ((e as { cause?: { code?: string } })?.cause?.code ?? "");
  if (code === "ENOENT") return "fileMissing";
  if (code === "ENOSPC" || code === "EDQUOT") return "diskFull";
  if (NETWORK_CODES.test(String(code)) || NETWORK_CODES.test(causeCode)) return "network";
  if (name === "TypeError" && /fetch failed|Failed to fetch|NetworkError/i.test((e as Error).message)) return "network";
  return "generic";
}

/**
 * Is another model worth offering after a failed translation? Yes when the model refused, answered badly or the
 * provider rejected the request; no when the key or the credit is the problem (another model will not help) or we are
 * offline. It is only OFFERED, with its price: the person decides (never run on its own, never paid twice).
 */
export function offersFallback(e: unknown): boolean {
  if (e instanceof ModelReplyError || e instanceof BatchTranslationError) return true;
  if (e instanceof ProviderError) {
    if (e.status === 401 || e.status === 402 || e.status === 403) return false;
    if (e.status === undefined) return !/network error|timed out|aborted/i.test(e.message);
    return true;
  }
  return false;
}
