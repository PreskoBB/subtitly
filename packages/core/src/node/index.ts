/**
 * @subtitly/core/node: everything that needs Node (ffmpeg, files, key
 * loading). The pure pipeline stays in the package root.
 */

export { ProcessError, ProcessTimeoutError, killAllProcesses, killTree, listProcesses, liveProcessCount, run, runChecked, sweepOrphans, type ProcessInfo, type RunOptions, type RunResult, type SweepOptions } from "./proc.js";
export {
  FfmpegMissingError,
  type MediaInfo,
  type StreamInfo,
  type SubtitleTrack,
  convertSubtitleFile,
  extractSubtitleTrack,
  ffmpegPath,
  ffprobePath,
  listSubtitleTracks,
  probeMedia,
} from "./probe.js";
export {
  type PrepareAudioOptions,
  type PreparedAudio,
  cutAudioChunk,
  parseSilenceDetect,
  prepareAudio,
  readAudioFile,
  removeAudio,
} from "./audio.js";
export { type SidecarSubtitle, findSidecarSubtitles, pickSidecar, readSubtitleFile } from "./sidecar.js";
export { FileCache, cacheKey, contentHash, openSubtitlesHash } from "./hash.js";
export { type LoadKeyOptions, type LoadedKey, loadOpenRouterKey } from "./key.js";
export { ASR_BITRATE_KBPS, ASR_MAX_BYTES, ASR_MAX_CHUNK_SEC, type HeardStretch, type StepTiming, type TranscribeMediaOptions, type TranscribeMediaResult, transcribeMedia } from "./transcribe.js";
export { FileCheckpoint } from "./checkpoint.js";
export {
  type FindOptions,
  type FindOutcome,
  type FindResult,
  type FoundSubtitle,
  type TriedCandidate,
  type VideoFacts,
  archiveExtractor,
  defaultOutputPath,
  describeVideo,
  findSubtitles,
  pickBest,
  probeFps,
} from "./find.js";
export {
  type FindByTitleOptions,
  type FindByTitleResult,
  type TitleFound,
  type TitleQuery,
  candidateKey,
  findSubtitlesByTitle,
  pickBestByTitle,
  prepareTitleCandidate,
  titleSearchQuery,
} from "./find-title.js";
export {
  type SpeechActivity,
  type SpeechActivityOptions,
  type SyncOptions,
  type SyncResult,
  dbToActivity,
  extractFrameLevels,
  extractSpeechActivity,
  syncSubtitleToMedia,
} from "./sync.js";
