import type { Cue } from "../types.js";
import { type ParseOptions } from "./parse.js";
import { parseSrt, writeSrt } from "./srt.js";
import { parseVtt, writeVtt } from "./vtt.js";

export { parseSrt, writeSrt, type WriteSrtOptions } from "./srt.js";
export { parseVtt, writeVtt, type WriteVttOptions } from "./vtt.js";
export type { ParseOptions } from "./parse.js";
export { type EncodingHints, decodeSubtitleBytes } from "./encoding.js";
export { formatSrtTimecode, formatVttTimecode, parseTimecode } from "./timecode.js";
export { cleanTags, decodeEntities, plainText, stripAssTags, visibleLength } from "./text.js";

export type SubtitleFormat = "srt" | "vtt";

/** Sniff the format from content: WebVTT starts with "WEBVTT" (after an optional BOM). */
export function detectFormat(input: string): SubtitleFormat {
  return /^﻿?\s*WEBVTT/.test(input) ? "vtt" : "srt";
}

/** Parse SRT or WebVTT, picking the parser from `hint` (a file name or extension) or the content. */
export function parseSubtitles(input: string, hint?: string, opts: ParseOptions = {}): Cue[] {
  const ext = hint?.toLowerCase().split(".").pop();
  const fmt: SubtitleFormat = ext === "vtt" ? "vtt" : ext === "srt" ? "srt" : detectFormat(input);
  return fmt === "vtt" ? parseVtt(input, opts) : parseSrt(input, opts);
}

export function writeSubtitles(cues: readonly Cue[], format: SubtitleFormat): string {
  return format === "vtt" ? writeVtt(cues) : writeSrt(cues);
}
