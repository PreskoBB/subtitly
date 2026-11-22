/**
 * A translated line can still hold a word that mixes Latin and Cyrillic letters (core repairs the look-alike
 * letters it is sure about; "script" issues are the rest). Those lines are asked for once more, alone, and the new
 * text is used only where it is clean. Timing and everything else stay as they were.
 */
import { type Cue, lintCues } from "@subtitly/core";

export interface RetryOutcome {
  cues: Cue[];
  /** Lines that had a mixed-script word. */
  attempted: number;
  /** Of those, lines now clean. */
  fixed: number;
  costUsd?: number;
}

export const scriptIssueIds = (cues: readonly Cue[], lang: string): Set<number> => new Set(lintCues(cues, { lang }).filter((i) => i.kind === "script").map((i) => i.id));

/** `redo` translates just the given lines again and returns them (any timing; only the text is used). */
export async function retryScriptIssues(cues: readonly Cue[], lang: string, redo: (ids: Set<number>) => Promise<{ cues: Cue[]; costUsd?: number }>): Promise<RetryOutcome> {
  const bad = scriptIssueIds(cues, lang);
  if (bad.size === 0) return { cues: [...cues], attempted: 0, fixed: 0 };
  const again = await redo(bad);
  const stillBad = scriptIssueIds(again.cues, lang);
  const text = new Map(again.cues.filter((c) => bad.has(c.id) && !stillBad.has(c.id) && c.text.trim() !== "").map((c) => [c.id, c.text]));
  return {
    cues: cues.map((c) => (text.has(c.id) ? { ...c, text: text.get(c.id) as string } : c)),
    attempted: bad.size,
    fixed: text.size,
    ...(again.costUsd !== undefined ? { costUsd: again.costUsd } : {}),
  };
}
