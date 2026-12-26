import { cleanTags, stripAssTags, visibleLength } from "../formats/text.js";
import type { Cue } from "../types.js";
import { type LineBreakOptions, formatCueText } from "./linebreak.js";
import { type TimingOptions, TIMING_DEFAULTS, cps, normalizeTiming, stripUndefined } from "./timing.js";
import { fixMixedScript, mixedScriptWords } from "./script.js";

export { breakLines, formatCueText, type LineBreakOptions } from "./linebreak.js";
export { fixMixedScript, mixedScriptWords, usesCyrillicScript } from "./script.js";
export { type TimingOptions, TIMING_DEFAULTS, cps, normalizeTiming, readingChars } from "./timing.js";
export { danglingWeight, endsSentence, startingWeight, startsWithConjunction } from "./stopwords.js";

export interface PostProcessOptions extends LineBreakOptions, TimingOptions {
  /** Skip the re-timing step (text clean-up and line breaking only). Default false. */
  keepTiming?: boolean;
}

/** Text clean-up for translated cue text: stray tags, ASS blocks, spacing before punctuation. */
export function tidyText(text: string, lang?: string): string {
  let t = stripAssTags(text);
  t = cleanTags(t);
  t = t
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter((l) => l !== "")
    .join("\n");
  // markdown emphasis models sometimes leave behind
  t = t.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|\s)\*(\S[^*]*?)\*(?=\s|$|[.,!?])/g, "$1$2");
  if (!(lang ?? "").toLowerCase().startsWith("fr")) {
    t = t.replace(/ +([,.;:!?…])(?!\.)/g, "$1");
  }
  return fixMixedScript(t, lang);
}

/**
 * Post-process translated cues. Ids, order, count and speakers are untouched
 * (translation is 1:1 with the source); text is cleaned and laid out, timing is
 * normalised (short cues extended into the following gap, minimum gap kept; cues the
 * source shows at the same time stay on screen together).
 */
export function postProcessCues(cues: readonly Cue[], opts: PostProcessOptions = {}): Cue[] {
  const lb: LineBreakOptions = { maxChars: opts.maxChars, maxLines: opts.maxLines, lang: opts.lang };
  const formatted = cues.map((c) => ({ ...c, text: formatCueText(tidyText(c.text, opts.lang), lb) }));
  return opts.keepTiming ? formatted : normalizeTiming(formatted, { keepOverlaps: true, ...stripUndefined(opts) });
}

export type LintKind = "empty" | "lines" | "line-length" | "cps" | "short" | "long" | "overlap" | "gap" | "script";

export interface LintIssue {
  id: number;
  kind: LintKind;
  detail: string;
}

/** Hard-check cues against the style budget. Used by tests and the translation bake-off. */
export function lintCues(cues: readonly Cue[], opts: PostProcessOptions = {}): LintIssue[] {
  const maxChars = opts.maxChars ?? 42;
  const maxLines = opts.maxLines ?? 2;
  const o = { ...TIMING_DEFAULTS, ...stripUndefined(opts) };
  const issues: LintIssue[] = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i] as Cue;
    const lines = c.text.split("\n");
    if (c.text.trim() === "") {
      issues.push({ id: c.id, kind: "empty", detail: "empty text" });
      continue;
    }
    if (lines.length > maxLines) issues.push({ id: c.id, kind: "lines", detail: `${lines.length} lines` });
    const mixed = mixedScriptWords(c.text, opts.lang);
    if (mixed.length) issues.push({ id: c.id, kind: "script", detail: `mixed Latin/Cyrillic: ${mixed.join(", ")}` });
    const widest = Math.max(...lines.map((l) => visibleLength(l)));
    if (widest > maxChars) issues.push({ id: c.id, kind: "line-length", detail: `${widest} chars` });
    const rate = cps(c);
    if (rate > o.maxCps * 1.25) issues.push({ id: c.id, kind: "cps", detail: `${rate.toFixed(1)} cps` });
    const dur = c.end - c.start;
    if (dur < o.minDurationMs * 0.7) issues.push({ id: c.id, kind: "short", detail: `${dur} ms` });
    if (dur > o.maxDurationMs * 1.15) issues.push({ id: c.id, kind: "long", detail: `${dur} ms` });
    const next = cues[i + 1];
    if (next) {
      if (next.start < c.end) issues.push({ id: c.id, kind: "overlap", detail: `${c.end - next.start} ms` });
      else if (next.start - c.end < o.minGapMs * 0.5) issues.push({ id: c.id, kind: "gap", detail: `${next.start - c.end} ms` });
    }
  }
  return issues;
}

