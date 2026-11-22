/**
 * Online subtitle search: identify a video (file hash, file name, IMDb id),
 * ask the free sources in parallel, rank the answers and fetch the best one.
 * Pure, no Node APIs; the Node side (hashing the file, RAR extraction, syncing
 * to the audio) is in "@subtitly/core/node".
 */
export * from "./types.js";
export * from "./langs.js";
export { parseReleaseName, normalizeTitle } from "./filename.js";
export { http, getJson, htmlText, BROWSER_UA, SearchTimeoutError, type HttpInit, type HttpResult } from "./http.js";
export {
  type ArchiveEntry,
  type ArchiveKind,
  type ExternalExtractor,
  gunzip,
  isSubtitleName,
  parseAss,
  parseMicroDvd,
  parseSubtitleFile,
  pickEntry,
  readZip,
  sniffArchive,
  unpackSubtitleFiles,
} from "./archive.js";
export { type CleanOptions, type CleanStats, type LangGuess, cleanCues, detectLanguage, languageAgrees } from "./clean.js";
export { CINEMETA_BASE, type TitleMatch, fetchMeta, lookupImdb } from "./cinemeta.js";
export { WIKIDATA_API, WIKIDATA_UA, clearWikidataCache, lookupWikidata, wikidataLangs } from "./wikidata.js";
export { stremioOpenSubtitles } from "./providers/stremio.js";
export { OS_LEGACY_TEST_AGENT, openSubtitlesLegacy } from "./providers/opensubtitles-legacy.js";
export { yifySubtitles } from "./providers/yify.js";
export { subsunacs } from "./providers/subsunacs.js";
export { subsSabBz } from "./providers/sabbz.js";
export { type LangTier, type RankOptions, type RankedCandidate, SAME_RELEASE_SCORE, rankCandidates, rejectReason, releaseSimilarity } from "./rank.js";
export {
  type FetchOptions,
  type FetchedSubtitle,
  type SearchOptions,
  type SearchOutcome,
  type SearchResult,
  type VideoIdentity,
  defaultProviders,
  fetchCandidate,
  searchSubtitles,
} from "./search.js";
export {
  FPS_RATIOS,
  FPS_RATIOS_EXTENDED,
  type AlignOptions,
  type RatioHypothesis,
  type SyncEstimate,
  type WindowOffset,
  applySync,
  cueSignal,
  estimateSync,
  transformCues,
} from "./align.js";
export { type ReferenceAlignOptions, type ReferenceAlignment, alignToReference, usableReference } from "./ref-align.js";
export { MATCH_CONFIDENCE, MIN_TEXT_OVERLAP, MISMATCH_BELOW, type TrackCheckResult, type TrackVerdict, type VerifyCandidate, textOverlap, verifyTrack } from "./verify-track.js";
export { type SpeechWindow, type StreamSyncResult, type WindowSync, TRUSTED_CONFIDENCE, syncToSpeechWindows, windowStarts } from "./stream-sync.js";
