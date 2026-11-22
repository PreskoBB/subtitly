import type { Cue } from "../types.js";
import { cleanTags, decodeEntities, stripAssTags } from "./text.js";
import { TIMING_LINE, parseTimecode } from "./timecode.js";

export interface ParseOptions {
  /** Keep cues whose text is empty after clean-up. Default false. */
  keepEmpty?: boolean;
  /** Keep <i>/<b>/<u>. Default true. When false all markup is removed. */
  keepBasicTags?: boolean;
}

/** Normalise a raw file body: BOM, CRLF/CR line ends, NULs. */
export function normalizeNewlines(input: string): string {
  return input.replace(/^﻿/, "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
}

interface RawBlock {
  startMs: number;
  endMs: number;
  lines: string[];
  settings: string;
}

/**
 * Find every timing line and the text that follows it. `strictBlocks` (WebVTT)
 * ends a cue at the first blank line, which keeps NOTE/STYLE blocks out of the
 * text. The SubRip mode instead runs to the next timing line, so files with
 * missing blank lines still parse; a bare-number line right before the next
 * timing line is that cue's index and is dropped.
 */
function collectBlocks(lines: string[], strictBlocks: boolean): RawBlock[] {
  const timingIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (TIMING_LINE.test(lines[i] as string)) timingIdx.push(i);
  }
  const blocks: RawBlock[] = [];
  for (let k = 0; k < timingIdx.length; k++) {
    const at = timingIdx[k] as number;
    const m = TIMING_LINE.exec(lines[at] as string);
    if (!m) continue;
    const startMs = parseTimecode(m[1] as string);
    const endMs = parseTimecode(m[2] as string);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    const next = k + 1 < timingIdx.length ? (timingIdx[k + 1] as number) : lines.length;
    let stop = next;
    // SubRip: a bare-number line right before the next timing line is that cue's index
    if (!strictBlocks && stop > at + 1 && next < lines.length) {
      const prev = (lines[stop - 1] as string).trim();
      if (/^\d+$/.test(prev)) stop -= 1;
    }
    let body = lines.slice(at + 1, stop);
    if (strictBlocks) {
      const blank = body.findIndex((l) => l.trim() === "");
      if (blank !== -1) body = body.slice(0, blank);
    } else {
      // SubRip: drop trailing blanks, collapse blank lines inside the cue
      body = body.filter((l) => l.trim() !== "");
    }
    blocks.push({ startMs, endMs, lines: body, settings: (m[3] as string).trim() });
  }
  return blocks;
}

const VOICE_TAG = /^<v(?:\.[^\s>]*)?\s+([^>]+)>/i;

function finishCue(raw: RawBlock, vtt: boolean, opts: ParseOptions): Omit<Cue, "id"> | null {
  let speaker: string | undefined;
  const textLines: string[] = [];
  for (const rawLine of raw.lines) {
    let line = rawLine;
    if (vtt) {
      const v = VOICE_TAG.exec(line.trim());
      if (v && speaker === undefined) speaker = (v[1] as string).trim();
    }
    line = stripAssTags(line);
    line = line.replace(/ /g, " ");
    textLines.push(line);
  }
  let text = textLines.join("\n");
  text = opts.keepBasicTags === false ? text.replace(/<[^>]*>/g, "") : cleanTags(text);
  text = decodeEntities(vtt ? text : text.replace(/&nbsp;/gi, " "));
  text = text
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => l !== "")
    .join("\n")
    .trim();
  if (text === "" && !opts.keepEmpty) return null;
  const end = Math.max(raw.endMs, raw.startMs);
  const cue: Omit<Cue, "id"> = { start: raw.startMs, end, text };
  if (speaker) cue.speaker = speaker;
  return cue;
}

/** Shared by parseSrt / parseVtt. */
export function parseTimed(input: string, vtt: boolean, opts: ParseOptions = {}): Cue[] {
  const text = normalizeNewlines(input);
  const lines = text.split("\n");
  const blocks = collectBlocks(lines, vtt);
  const cues: Cue[] = [];
  for (const b of blocks) {
    const c = finishCue(b, vtt, opts);
    if (c) cues.push({ id: cues.length + 1, ...c });
  }
  return cues;
}
