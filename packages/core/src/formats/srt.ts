import type { Cue } from "../types.js";
import { type ParseOptions, parseTimed } from "./parse.js";
import { formatSrtTimecode } from "./timecode.js";

/**
 * Tolerant SubRip parser: BOM, CRLF/CR, missing blank lines between cues,
 * missing or wrong index numbers, "." instead of "," in timecodes, HTML-ish
 * tags and ASS override tags such as {\an8}. Cue ids are renumbered 1..N.
 */
export function parseSrt(input: string, opts: ParseOptions = {}): Cue[] {
  return parseTimed(input, false, opts);
}

export interface WriteSrtOptions {
  /** Line ending. Default "\n". */
  eol?: "\n" | "\r\n";
  /** Keep cue.id as the index instead of renumbering 1..N. Default false. */
  keepIds?: boolean;
  /** Skip cues whose text is blank (an empty cue is invalid SubRip). Default true. */
  skipEmpty?: boolean;
}

export function writeSrt(cues: readonly Cue[], opts: WriteSrtOptions = {}): string {
  const eol = opts.eol ?? "\n";
  const skipEmpty = opts.skipEmpty ?? true;
  let n = 0;
  let out = "";
  for (const cue of cues) {
    const text = cue.text.trim();
    if (skipEmpty && text === "") continue;
    n += 1;
    const index = opts.keepIds ? cue.id : n;
    const end = Math.max(cue.end, cue.start);
    out += `${index}${eol}${formatSrtTimecode(cue.start)} --> ${formatSrtTimecode(end)}${eol}`;
    out += `${text.replace(/\n/g, eol)}${eol}${eol}`;
  }
  return out;
}
