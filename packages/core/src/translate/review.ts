import { ModelReplyError } from "../errors.js";
import { languageName } from "../lang.js";
import type { Cue } from "../types.js";
import { type Batch, type BatchPromptOptions, promptText, promptV2Rules, promptV3Rules, speakerLabel } from "./batch.js";
import { languageGuidance, renderBible } from "./bible.js";
import { type ChatClient, type ChatMessage, type ReasoningEffort, reasoningAllowance, resolveEffort } from "./chat.js";
import { extractJson } from "./json.js";

// The optional review pass: after a batch is translated, a second call reads the source, the draft and the
// story notes and returns ONLY the lines it corrected. Cheap (one call per batch, a small answer) and it
// cannot lose lines: anything it does not return keeps the draft.

export function buildReviewSystemPrompt(o: BatchPromptOptions): string {
  const target = languageName(o.targetLang);
  const source = o.sourceLang && o.sourceLang !== "auto" ? languageName(o.sourceLang) : "the source language";
  const parts = [
    `You are a senior subtitle editor and a native speaker of ${target}. You receive subtitles in ${source}, a DRAFT translation into ${target} and story notes. Your job is to fix real errors in the draft and nothing else.`,
    "",
    "Fix a line only when it has one of these errors:",
    "1. Wrong or lost meaning, a mistranslation, a confusing word-for-word calque, or a word that does not exist.",
    "2. An idiom, set phrase or slang translated word for word instead of by its meaning.",
    "3. Wrong register for the pair (informal ти or formal Вие and their equivalents) according to the story notes, or inconsistent inside one pair.",
    "4. Wrong gender or number agreement, or a wrong address word (for example \"baby\", \"man\" or \"dude\" said between two men rendered as an endearment for a woman).",
    "5. A name, nickname or glossary term rendered differently from the story notes or from other lines.",
    "6. A pun, wordplay or running gag that was lost where it can be recreated.",
    "7. A speaker-name label left in the dialogue (a name followed by a colon).",
    "8. Wrong script (Latin letters inside words of another script), a typo, or a non-word.",
    "9. Dropped or added content, a slur transliterated instead of translated, or a song line that lost the note it is built on.",
    "",
    "Do NOT change a line that is correct, even if you would word it differently. Do not merge, split or move content between cues. Keep each fix about as long as the draft (subtitle budget: 2 lines of 42 characters).",
    'Answer with ONE JSON object that holds ONLY the cue ids you changed: {"<id>": "<corrected translation>"}. If nothing needs changing, answer {}. No markdown, no commentary.',
  ];
  if (o.promptVersion === 2 || o.promptVersion === 3) {
    const rules = o.promptVersion === 3 ? promptV3Rules(o.targetLang) : promptV2Rules(o.targetLang);
    parts.push("", "House rules the draft was written under (apply them when you fix a line):", ...rules.map((r, i) => `${i + 1}. ${r}`));
  }
  parts.push("", languageGuidance(o.targetLang));
  if (o.bible) parts.push("", "STORY NOTES", renderBible(o.bible, o.targetLang, { promptVersion: o.promptVersion }));
  return parts.join("\n");
}

function sourceLine(cue: Cue, bible: BatchPromptOptions["bible"]): string {
  const o: { id: number; speaker?: string; text: string } = { id: cue.id, text: promptText(cue) };
  const sp = speakerLabel(cue, bible);
  if (sp) o.speaker = sp;
  return JSON.stringify(o);
}

export function buildReviewMessages(
  batch: Pick<Batch, "cues" | "before" | "after">,
  drafts: ReadonlyMap<number, string>,
  o: BatchPromptOptions,
  retryNote?: string,
): ChatMessage[] {
  const ids = batch.cues.map((c) => c.id);
  const user: string[] = [];
  if (batch.before.length) user.push("CONTEXT BEFORE (source only, read-only):", ...batch.before.map((c) => sourceLine(c, o.bible)), "");
  user.push(
    `CHECK THESE ${batch.cues.length} CUES (ids ${ids[0]}..${ids[ids.length - 1]}). Each line has the source ("src") and the draft translation ("draft"):`,
    ...batch.cues.map((c) => {
      const sp = speakerLabel(c, o.bible);
      return JSON.stringify({ id: c.id, ...(sp ? { speaker: sp } : {}), src: promptText(c), draft: drafts.get(c.id) ?? "" });
    }),
    "",
  );
  if (batch.after.length) user.push("CONTEXT AFTER (source only, read-only):", ...batch.after.map((c) => sourceLine(c, o.bible)), "");
  user.push("Return one JSON object with only the ids you corrected ({} if none).");
  if (retryNote) user.push("", `Your previous answer was rejected: ${retryNote} Answer again.`);
  return [
    { role: "system", content: buildReviewSystemPrompt(o) },
    { role: "user", content: user.join("\n") },
  ];
}

/**
 * Check a review reply: an object whose keys are a subset of the batch ids and whose values are non-blank
 * strings. Lines whose "correction" equals the draft are dropped. Throws ModelReplyError otherwise.
 */
export function parseReviewReply(text: string, batchCues: readonly Cue[], drafts: ReadonlyMap<number, string>): Map<number, string> {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (e) {
    throw new ModelReplyError("review reply is not valid JSON", [e instanceof Error ? e.message : "not JSON"]);
  }
  let obj = raw;
  if (Array.isArray(obj)) {
    const m: Record<string, unknown> = {};
    for (const item of obj) {
      if (item && typeof item === "object") {
        const it = item as Record<string, unknown>;
        const id = it.id ?? it.cue ?? it.i;
        const val = it.text ?? it.translation ?? it.t ?? it.fixed;
        if (id !== undefined) m[String(id)] = val;
      }
    }
    obj = m;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw new ModelReplyError("review reply is not an object", ["top level is not an object"]);
  let record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  // tolerate {"changes": {...}} / {"fixes": {...}} wrappers
  if (keys.length === 1 && !/^\d+$/.test(keys[0] as string) && record[keys[0] as string] !== null && typeof record[keys[0] as string] === "object" && !Array.isArray(record[keys[0] as string])) {
    record = record[keys[0] as string] as Record<string, unknown>;
  }
  const want = new Set(batchCues.map((c) => String(c.id)));
  const problems: string[] = [];
  const out = new Map<number, string>();
  for (const [rawKey, v] of Object.entries(record)) {
    const k = rawKey.trim().replace(/^\[|\]$/g, "");
    if (!want.has(k)) {
      problems.push(`unexpected id ${k}`);
      continue;
    }
    const id = Number(k);
    if (typeof v !== "string" || v.trim() === "") {
      problems.push(`id ${k}: value is not a non-empty string`);
      continue;
    }
    const fixed = v.trim();
    if (fixed === (drafts.get(id) ?? "").trim()) continue;
    out.set(id, fixed);
  }
  if (problems.length) throw new ModelReplyError(`review reply invalid: ${problems.join("; ")}`, problems);
  return out;
}

export interface ReviewBatchOptions extends BatchPromptOptions {
  client: ChatClient;
  model: string;
  /** Extra attempts after an invalid reply. Default 1. */
  maxRetries?: number;
  temperature?: number;
  /** Default "minimal"; null sends no reasoning parameter. */
  reasoningEffort?: ReasoningEffort | null;
  signal?: AbortSignal;
}

/**
 * Review one translated batch. Returns only the corrected lines (id -> new text); an empty map means the
 * reviewer found nothing to fix. Throws ModelReplyError when the reviewer keeps answering with something
 * unusable (the caller then keeps the draft).
 */
export async function reviewBatch(batch: Batch, drafts: ReadonlyMap<number, string>, o: ReviewBatchOptions, label = `review:${batch.index}`): Promise<Map<number, string>> {
  const retries = o.maxRetries ?? 1;
  let note: string | undefined;
  let last: ModelReplyError | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const effort = resolveEffort(o.reasoningEffort);
    const res = await o.client.chat({
      model: o.model,
      messages: buildReviewMessages(batch, drafts, o, note),
      json: true,
      temperature: o.temperature ?? 0.2,
      maxTokens: Math.min(12_000, Math.max(4096, batch.cues.length * 60)) + reasoningAllowance(effort),
      reasoningEffort: effort,
      signal: o.signal,
      tag: attempt === 0 ? label : `${label}:retry${attempt}`,
    });
    try {
      return parseReviewReply(res.text, batch.cues, drafts);
    } catch (e) {
      if (!(e instanceof ModelReplyError)) throw e;
      last = e;
      note = `${e.problems.join("; ")}.`;
    }
  }
  throw last ?? new ModelReplyError("review failed", []);
}
