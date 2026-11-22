/**
 * Types for subtitle search: how a video is described (fingerprint + parsed
 * name + ids), what a source returns (Candidate) and the provider contract.
 * Pure data and interfaces: no Node APIs, so it runs in an extension too.
 */

/** What a file name tells us, in the style of guessit. */
export interface ParsedName {
  title: string;
  /** A second title when the name carries two (e.g. a Cyrillic and a Latin one). */
  altTitle?: string;
  year?: number;
  season?: number;
  episode?: number;
  /** Last episode of a multi-episode file (S01E01-E03). */
  episodeEnd?: number;
  episodeTitle?: string;
  /** Date-based episodes ("2024.03.15"), as YYYY-MM-DD. */
  airDate?: string;
  /** "2160p", "1080p", "720p", ... */
  resolution?: string;
  /** Normalised: BluRay, Remux, WEB-DL, WEBRip, HDTV, DVDRip, DVD, CAM, ... */
  source?: string;
  codec?: string;
  audio?: string;
  /** Streaming service tag (AMZN, NF, DSNP, ...). */
  service?: string;
  /** Release group (the part after the last hyphen, or a [Group] tag). */
  group?: string;
  /** EXTENDED, UNRATED, REMASTERED, PROPER, REPACK, ... */
  edition: string[];
  /** Spoken/subtitle language markers found in the name (ISO 639-1), e.g. from ".bul" or "KOREAN". */
  langTags: string[];
  kind: "movie" | "episode";
  /** False for names that say nothing ("video123", "IMG_2034"). */
  reliable: boolean;
  raw: string;
}

/** Everything known about the video when searching. All parts optional; more is better. */
export interface SearchQuery {
  /** OpenSubtitles movie hash (16 hex digits) and the file size in bytes. */
  hash?: string;
  size?: number;
  /** IMDb id ("tt0133093"). For an episode this is the SERIES id. */
  imdbId?: string;
  title?: string;
  year?: number;
  season?: number;
  episode?: number;
  /** Languages wanted, ISO 639-1, most wanted first. Providers that serve no wanted language are skipped. */
  langs: string[];
  /** Video file name (used to match the release). */
  fileName?: string;
  release?: ParsedName;
  /** Frame rate of the video, when known. */
  fps?: number;
  durationSec?: number;
}

export interface Candidate {
  /** Provider id ("stremio-opensubtitles", ...). */
  provider: string;
  providerName: string;
  /** Id inside the provider. */
  id: string;
  /** ISO 639-1 when the source's tag is known, otherwise the source's own tag, lower-cased. */
  lang?: string;
  /** Release or file name as the source shows it. */
  name: string;
  /** The film or series title as the source lists it (for sources searched by title). */
  title?: string;
  /** Page a human can open to see the subtitle. */
  pageUrl?: string;
  /** What download() fetches. */
  downloadUrl: string;
  /** Found through the video's file hash: the file is for exactly this video. */
  fingerprintMatch: boolean;
  /** Found through the IMDb id (and season/episode), not just a title. */
  idMatch: boolean;
  hearingImpaired: boolean;
  machineTranslated: boolean;
  downloads?: number;
  /** 0..10 where the source has a rating. */
  rating?: number;
  fps?: number;
  /** Text encoding the source declares (hint only). */
  encoding?: string;
  format?: string;
  uploader?: string;
  season?: number;
  episode?: number;
  year?: number;
  imdbId?: string;
  /** Parsed from `name`. */
  release?: ParsedName;
  /** Provider scratch data (referer, ids). */
  extra?: Record<string, string>;
}

export interface ProviderContext {
  fetch: typeof fetch;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Overrides the User-Agent a provider would send (only works where the host lets you set it, i.e. Node). */
  userAgent?: string;
}

export interface DownloadedFile {
  bytes: Uint8Array;
  /** File name from Content-Disposition or the URL, when known. */
  fileName?: string;
  contentType?: string;
}

export interface SubtitleProvider {
  id: string;
  name: string;
  homepage: string;
  /** When set, the provider only holds these languages (ISO 639-1). Unset means any language. */
  languages?: readonly string[];
  /** True when the provider can do something with this query (for example it needs an IMDb id). */
  canSearch(q: SearchQuery): boolean;
  search(q: SearchQuery, ctx: ProviderContext): Promise<Candidate[]>;
  download(c: Candidate, ctx: ProviderContext): Promise<DownloadedFile>;
}

export type ProviderStatus = "ok" | "error" | "timeout" | "skipped";

export interface ProviderReport {
  provider: string;
  name: string;
  status: ProviderStatus;
  count: number;
  ms: number;
  /** Why it was skipped, or the error message. */
  detail?: string;
}

export class SearchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly url?: string,
  ) {
    super(message);
    this.name = "SearchError";
  }
}
