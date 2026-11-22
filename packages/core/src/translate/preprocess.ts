import type { Cue } from "../types.js";

// Deterministic clean-up of the SOURCE cues before they are batched: fan transcripts and some SDH tracks
// write the speaker into the line ("Mr. Pink: Hey, Nice Guy." / "MR. WHITE: Where is Joe?"). A model may
// keep such a label in the translation, so it is removed here instead of only asking the prompt to do it.

/** "(?:Mr|MR|Mrs|MRS|...)": the words in Title Case and in capitals (regex modifiers are not available everywhere). */
const alt = (words: string[]): string => `(?:${words.flatMap((w) => [w, w.toUpperCase()]).join("|")})`;
const HONORIFIC = alt(["Mr", "Mrs", "Ms", "Miss", "Mister", "Madam", "Dr", "Prof", "Sr", "Sra", "Srta", "Mme", "Mlle", "Herr", "Frau", "Capt", "Det", "Sgt", "Lt", "Col", "Gen"]);
const WORD = "\\p{Lu}[\\p{L}'’\\-]*";
/** Abbreviations whose full stop is not a sentence end ("Mr. White: ..." must not start at "White:"). */
const ABBREV = alt(["Mr", "Mrs", "Ms", "Dr", "Prof", "Sr", "Sra", "Srta", "Mme", "Mlle", "St", "Jr", "Capt", "Det", "Sgt", "Lt", "Col", "Gen"]).replace(")", "|vs|etc)");

/**
 * A label: optional honorific, then 1-3 capitalised words (Title Case or ALL CAPS), then a colon followed by
 * whitespace. It must start the text, follow a line break, or follow the end of a sentence.
 */
const LABEL_RE = new RegExp(
  `(?:^|(?<=[.!?…]["'”’)\\]]?[ \\t])(?<!\\b${ABBREV}\\.[ \\t]))(?<label>(?:${HONORIFIC}\\.?[ \\t]+)?${WORD}(?:[ \\t]+${WORD}){0,2}):(?=\\s|$)[ \\t]*`,
  "gu",
);
const HONORIFIC_RE = new RegExp(`^${HONORIFIC}\\b`, "u");

/** Words that look like a label but are notes, headings or editorial markers. */
const NOT_A_SPEAKER = new Set([
  "note", "notes", "warning", "caution", "attention", "important", "remember", "reminder", "tip", "hint", "example",
  "disclaimer", "translation", "translator", "subtitles", "subtitle", "captions", "caption", "edit", "edited", "update",
  "fyi", "ps", "nb", "re", "fwd", "source", "sources", "quote", "question", "answer", "summary", "result", "results",
  "step", "chapter", "scene", "episode", "part", "music", "sfx", "sound", "title", "lyrics", "tv", "ad", "ok", "id",
  "sponsored", "advertisement", "breaking", "news", "today", "tonight", "total", "price", "cost", "time", "date",
]);

const DASH_RE = /^[-‐–—―]\s*/;

interface LabelHit {
  index: number;
  end: number;
  key: string;
  label: string;
}

function findLabels(line: string): LabelHit[] {
  const hits: LabelHit[] = [];
  for (const m of line.matchAll(LABEL_RE)) {
    const label = m.groups?.label;
    if (!label) continue;
    const key = label.toLowerCase().replace(/\s+/g, " ");
    const first = key.split(" ")[0] ?? key;
    if (NOT_A_SPEAKER.has(key) || NOT_A_SPEAKER.has(first.replace(/['’]s$/, ""))) continue;
    if (label.replace(/[^\p{L}]/gu, "").length < 2) continue;
    hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, key, label });
  }
  return hits;
}

function isAllCaps(label: string): boolean {
  const letters = label.replace(/[^\p{L}]/gu, "");
  return letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

/**
 * Remove leading "NAME:" speaker labels from the source cues and turn two labelled speakers in one cue
 * into dash lines ("- line\n- line"). A label counts when it has an honorific ("Mr. Pink:"), is written in
 * capitals ("PINK:"), or a Title Case name that appears as a label at least twice in the file
 * ("Notes", "Warning", times like "10:30" and ordinary sentences with a colon are left alone).
 * Returns new cue objects (same ids, order and count); cues without a label are returned unchanged.
 */
export function stripSpeakerLabels(cues: readonly Cue[]): { cues: Cue[]; changed: number } {
  // pass 1: count how often each candidate label is used across the file
  const counts = new Map<string, number>();
  for (const c of cues) {
    for (const line of c.text.split("\n")) {
      const rest = line.replace(DASH_RE, "");
      for (const h of findLabels(rest)) counts.set(h.key, (counts.get(h.key) ?? 0) + 1);
    }
  }
  const accepted = (h: LabelHit): boolean => HONORIFIC_RE.test(h.label) || isAllCaps(h.label) || (counts.get(h.key) ?? 0) >= 2;

  let changed = 0;
  const out = cues.map((c): Cue => {
    const turns: string[] = [];
    let stripped = 0;
    let open = false; // a turn is open, so an unlabelled, undashed line continues it
    for (const rawLine of c.text.split("\n")) {
      const dash = DASH_RE.test(rawLine);
      const rest = rawLine.replace(DASH_RE, "");
      const hits = findLabels(rest).filter(accepted);
      if (hits.length === 0) {
        if (dash || !open) turns.push(rest.trim());
        else turns[turns.length - 1] = `${turns[turns.length - 1]}\n${rest.trim()}`;
        open = true;
        continue;
      }
      stripped += hits.length;
      const before = rest.slice(0, (hits[0] as LabelHit).index).trim();
      if (before) {
        if (dash || !open) turns.push(before);
        else turns[turns.length - 1] = `${turns[turns.length - 1]}\n${before}`;
      }
      hits.forEach((h, k) => {
        const stop = hits[k + 1]?.index ?? rest.length;
        turns.push(rest.slice(h.end, stop).trim());
      });
      open = true;
    }
    if (stripped === 0) return c;
    const parts = turns.filter((t) => /\p{L}/u.test(t));
    if (parts.length === 0) return c; // nothing but a label: keep the original
    changed += 1;
    return { ...c, text: parts.length >= 2 ? parts.map((t) => `- ${t.replace(/\n/g, " ")}`).join("\n") : (parts[0] as string) };
  });
  return { cues: out, changed };
}
