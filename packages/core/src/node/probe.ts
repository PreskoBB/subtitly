import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { decodeSubtitleBytes, parseSubtitles } from "../formats/index.js";
import { normalizeLangCode } from "../lang.js";
import type { Cue } from "../types.js";
import { ProcessError, run, runChecked } from "./proc.js";

/** Resolve the ffmpeg/ffprobe executables: explicit env var, else whatever is on PATH. */
export function ffmpegPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFMPEG_PATH || "ffmpeg";
}
export function ffprobePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFPROBE_PATH || "ffprobe";
}

export class FfmpegMissingError extends Error {
  constructor(binary: string) {
    super(`${binary} was not found. Install ffmpeg or set FFMPEG_PATH / FFPROBE_PATH.`);
    this.name = "FfmpegMissingError";
  }
}

export interface StreamInfo {
  /** Absolute stream index in the file. */
  index: number;
  codec: string;
  type: "video" | "audio" | "subtitle" | "other";
  /** ISO 639-1 when the tag is known, else the raw tag. */
  lang?: string;
  rawLang?: string;
  title?: string;
  isDefault: boolean;
  forced: boolean;
  hearingImpaired: boolean;
  channels?: number;
  sampleRate?: number;
}

export interface MediaInfo {
  path: string;
  durationSec: number;
  formatName: string;
  streams: StreamInfo[];
  audio: StreamInfo[];
  subtitles: StreamInfo[];
  hasVideo: boolean;
}

interface FfprobeStream {
  index?: number;
  codec_name?: string;
  codec_type?: string;
  channels?: number;
  sample_rate?: string;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
}

/** Run ffprobe and describe the streams. */
export async function probeMedia(path: string, env: NodeJS.ProcessEnv = process.env): Promise<MediaInfo> {
  const bin = ffprobePath(env);
  let res;
  try {
    res = await runChecked(bin, ["-v", "error", "-show_format", "-show_streams", "-of", "json", path], { binaryStdout: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new FfmpegMissingError(bin);
    throw e;
  }
  const j = JSON.parse(res.stdout.toString("utf8")) as { format?: { duration?: string; format_name?: string }; streams?: FfprobeStream[] };
  const streams: StreamInfo[] = (j.streams ?? []).map((s, i) => {
    const tags = lowerKeys(s.tags ?? {});
    const raw = tags.language;
    const norm = normalizeLangCode(raw);
    const type = s.codec_type === "video" || s.codec_type === "audio" || s.codec_type === "subtitle" ? s.codec_type : "other";
    const info: StreamInfo = {
      index: s.index ?? i,
      codec: s.codec_name ?? "unknown",
      type,
      isDefault: s.disposition?.default === 1,
      forced: s.disposition?.forced === 1,
      hearingImpaired: s.disposition?.hearing_impaired === 1 || /\b(sdh|hearing|cc)\b/i.test(tags.title ?? ""),
    };
    if (norm ?? raw) info.lang = norm ?? raw;
    if (raw && raw !== "und") info.rawLang = raw;
    if (tags.title) info.title = tags.title;
    if (s.channels) info.channels = s.channels;
    if (s.sample_rate) info.sampleRate = Number(s.sample_rate);
    return info;
  });
  return {
    path,
    durationSec: Number(j.format?.duration ?? 0),
    formatName: j.format?.format_name ?? "",
    streams,
    audio: streams.filter((s) => s.type === "audio"),
    subtitles: streams.filter((s) => s.type === "subtitle"),
    hasVideo: streams.some((s) => s.type === "video" && !/^(mjpeg|png|bmp)$/.test(s.codec)),
  };
}

function lowerKeys(o: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) out[k.toLowerCase()] = v;
  return out;
}

const TEXT_CODECS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "microdvd", "subviewer", "subviewer1", "sami", "realtext", "jacosub", "stl", "vplayer", "mpl2", "eia_608"]);

export interface SubtitleTrack extends StreamInfo {
  /** Position among the subtitle streams (the N in `-map 0:s:N`). */
  subIndex: number;
  /** False for bitmap formats (PGS, VobSub, DVB) which cannot be read as text. */
  textBased: boolean;
}

/** List the subtitle tracks of a media file, flagging which ones can be extracted as text. */
export async function listSubtitleTracks(path: string, env: NodeJS.ProcessEnv = process.env): Promise<SubtitleTrack[]> {
  const info = await probeMedia(path, env);
  return info.subtitles.map((s, subIndex) => ({ ...s, subIndex, textBased: TEXT_CODECS.has(s.codec) }));
}

/** Extract one embedded text track as cues (converted to SubRip by ffmpeg, then parsed). */
export async function extractSubtitleTrack(path: string, track: Pick<SubtitleTrack, "subIndex" | "textBased" | "codec">, env: NodeJS.ProcessEnv = process.env): Promise<Cue[]> {
  if (!track.textBased) throw new Error(`subtitle track ${track.subIndex} is a bitmap format (${track.codec}) and cannot be read as text`);
  const res = await runChecked(
    ffmpegPath(env),
    ["-hide_banner", "-nostdin", "-v", "error", "-i", path, "-map", `0:s:${track.subIndex}`, "-f", "srt", "pipe:1"],
    { binaryStdout: true },
  );
  return parseSubtitles(decodeSubtitleBytes(res.stdout), "x.srt");
}

/** Convert a standalone subtitle file ffmpeg understands (ass, ssa, sub, sbv...) into cues. */
export async function convertSubtitleFile(path: string, env: NodeJS.ProcessEnv = process.env): Promise<Cue[]> {
  const convert = async (file: string): Promise<Cue[]> => {
    const res = await runChecked(ffmpegPath(env), ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-f", "srt", "pipe:1"], { binaryStdout: true });
    return parseSubtitles(decodeSubtitleBytes(res.stdout), "x.srt");
  };
  const text = await oldEncodingText(path);
  if (text === undefined) return convert(path);
  // ffmpeg reads only UTF-8 and stops at the first accented letter of anything else: give it the same file in UTF-8
  const dir = await mkdtemp(join(tmpdir(), "subtitly-sub-"));
  try {
    const copy = join(dir, `file${extname(path)}`);
    await writeFile(copy, text, "utf8");
    return await convert(copy);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The text of a subtitle file saved in an old 8-bit encoding; undefined when ffmpeg can read the file as it is (UTF-8, UTF-16, or pictures: VobSub is a .sub too). */
async function oldEncodingText(path: string): Promise<string | undefined> {
  const bytes = await readFile(path).catch(() => undefined);
  if (!bytes || bytes.includes(0)) return undefined;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return undefined;
  } catch {
    return decodeSubtitleBytes(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }
}

export { ProcessError, run };
