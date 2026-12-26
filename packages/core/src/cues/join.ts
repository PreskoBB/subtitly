import { usesNoWordSpaces } from "../lang.js";

const CLOSING = /^[,.;:!?%)\]}»”’…،؛؟۔।॥。｡、，；：！？」』）】]+$/;
/** Chinese and Japanese marks carry their own room: no space after them, nor before an opening one. */
const WIDE_END = /[。｡、，；：！？「『（【」』）】]$/;
const WIDE_START = /^[「『（【]/;
const CONTRACTION = /^['’][a-z]{1,3}$/i;
const OPENING = /^[(\[{«“‘¿¡]+$/;

/** Whether a space belongs between two adjacent ASR tokens. */
export function needsSpace(prev: string, cur: string): boolean {
  const p = prev.trim();
  const c = cur.trim();
  if (p === "" || c === "") return false;
  if (CLOSING.test(c) || CONTRACTION.test(c) || OPENING.test(p)) return false;
  if (WIDE_END.test(p) || WIDE_START.test(c)) return false;
  if (usesNoWordSpaces(p) && usesNoWordSpaces(c)) return false;
  return true;
}

/**
 * Join ASR word tokens into text. Punctuation tokens attach to the previous
 * word, contractions ("'s") too, opening brackets attach to the next word, and
 * scripts written without spaces (CJK, Thai) are joined without spaces.
 */
export function joinWords(tokens: readonly string[]): string {
  let out = "";
  let prev = "";
  for (const raw of tokens) {
    const t = raw.trim();
    if (t === "") continue;
    out = out === "" ? t : out + (needsSpace(prev, t) ? " " : "") + t;
    prev = t;
  }
  return out;
}
