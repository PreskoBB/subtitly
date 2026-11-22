import type { Cue } from "../types.js";
import { type ParseOptions, parseTimed } from "./parse.js";
import { formatVttTimecode } from "./timecode.js";

/**
 * Tolerant WebVTT parser. Skips the header, NOTE/STYLE/REGION blocks, cue
 * identifiers and cue settings; `<v Name>` voice tags become `cue.speaker`;
 * entities are decoded; `<c.xxx>`, `<ruby>`, timestamp tags etc. are removed.
 */
export function parseVtt(input: string, opts: ParseOptions = {}): Cue[] {
  return parseTimed(input, true, opts);
}

export interface WriteVttOptions {
  eol?: "\n" | "\r\n";
  /** Wrap text in <v Speaker> when cue.speaker is set. Default false (players may show or hide it inconsistently). */
  voiceTags?: boolean;
  /** Skip cues whose text is blank. Default true. */
  skipEmpty?: boolean;
  /** Extra header text after "WEBVTT", e.g. "Kind: captions". */
  header?: string;
}

/** Escape &, and < that does not start our own <i>/<b>/<u> tags. */
function escapeVtt(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/<(?!\/?[ibu]>)/gi, "&lt;");
}

export function writeVtt(cues: readonly Cue[], opts: WriteVttOptions = {}): string {
  const eol = opts.eol ?? "\n";
  const skipEmpty = opts.skipEmpty ?? true;
  let out = `WEBVTT${opts.header ? ` ${opts.header}` : ""}${eol}${eol}`;
  for (const cue of cues) {
    let text = escapeVtt(cue.text.trim());
    if (skipEmpty && text === "") continue;
    if (opts.voiceTags && cue.speaker) text = `<v ${cue.speaker.replace(/[<>&\n]/g, " ")}>${text}`;
    const end = Math.max(cue.end, cue.start);
    out += `${formatVttTimecode(cue.start)} --> ${formatVttTimecode(end)}${eol}`;
    // A blank line would end the cue early.
    out += `${text.replace(/\n{2,}/g, "\n").replace(/\n/g, eol)}${eol}${eol}`;
  }
  return out;
}
