import { ModelReplyError } from "../errors.js";
import { languageName } from "../lang.js";
import type { Cue } from "../types.js";
import { type BatchPromptOptions, parseBatchReply, promptText, speakerLabel } from "./batch.js";
import { languageGuidance, renderBible } from "./bible.js";
import { type ChatClient, type ChatMessage, type ReasoningEffort, reasoningAllowance, resolveEffort } from "./chat.js";
import { readableLength } from "./budget.js";

/**
 * The "shorten" retry: a translation that came back more than ~30% over its character budget is asked for once more,
 * alone, with the budget as a hard limit. Only the offending cues are sent. A cue the editor cannot shorten keeps
 * its draft, and a failed call never fails the job.
 */

export interface ShortenItem {
  cue: Cue;
  draft: string;
  max: number;
}

export interface ShortenOptions extends BatchPromptOptions {
  client: ChatClient;
  model: string;
  /** Cues per call. Default 60. */
  chunkSize?: number;
  /** Default "low". null sends no reasoning parameter. */
  reasoningEffort?: ReasoningEffort | null;
  temperature?: number;
  signal?: AbortSignal;
}

export function buildShortenSystemPrompt(o: BatchPromptOptions): string {
  const target = languageName(o.targetLang);
  const parts = [
    `You are a senior subtitle editor and a native speaker of ${target}. Each line below is a ${target} subtitle that is TOO LONG to be read in the time its cue is on screen. Rewrite every line so that it has at most "max" characters (spaces and punctuation count).`,
    "",
    "Rules:",
    `1. Keep the meaning, the speaker's voice and register (formal or informal address, gender agreement, the strength of a swear) and every name. Cut filler words, repeated words, softeners and asides; use shorter words and tighter constructions, the way a professional subtitler condenses fast speech. Never drop a whole sentence unless it only repeats the cue before it. Never answer with an empty line.`,
    '2. Do not add line breaks (a later step wraps the lines). Keep a leading "- " on dialogue lines when the draft has them.',
    '3. Answer with ONE JSON object only: {"<id>": "<shorter translation>"}, one key per requested id as a string, values are plain strings. No markdown, no commentary.',
    "",
    languageGuidance(o.targetLang),
  ];
  if (o.bible) parts.push("", "STORY NOTES", renderBible(o.bible, o.targetLang, { promptVersion: o.promptVersion }));
  return parts.join("\n");
}

export function buildShortenMessages(items: readonly ShortenItem[], o: BatchPromptOptions, retryNote?: string): ChatMessage[] {
  const lines = items.map(({ cue, draft, max }) => {
    const sp = speakerLabel(cue, o.bible);
    return JSON.stringify({ id: cue.id, ...(sp ? { speaker: sp } : {}), src: promptText(cue), draft, max });
  });
  const user = [`SHORTEN THESE ${items.length} LINES (ids ${items.map((i) => i.cue.id).join(", ")}):`, ...lines, "", `Return one JSON object with exactly these ${items.length} keys: ${items.map((i) => `"${i.cue.id}"`).join(", ")}.`];
  if (retryNote) user.push("", `Your previous answer was rejected: ${retryNote} Answer again with the complete JSON object.`);
  return [
    { role: "system", content: buildShortenSystemPrompt(o) },
    { role: "user", content: user.join("\n") },
  ];
}

/** Returns the lines that came back shorter (id -> new text). Lines that did not improve, and calls that failed, are left out. */
export async function shortenLines(items: readonly ShortenItem[], o: ShortenOptions, label = "shorten"): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const size = Math.max(1, o.chunkSize ?? 60);
  const effort = resolveEffort(o.reasoningEffort === undefined ? "low" : o.reasoningEffort);
  for (let at = 0; at < items.length; at += size) {
    const chunk = items.slice(at, at + size);
    let note: string | undefined;
    for (let attempt = 0; attempt <= 1; attempt++) {
      const res = await o.client.chat({
        model: o.model,
        messages: buildShortenMessages(chunk, o, note),
        json: true,
        temperature: o.temperature ?? 0.2,
        maxTokens: Math.min(8000, Math.max(2048, chunk.length * 100)) + reasoningAllowance(effort),
        reasoningEffort: effort,
        signal: o.signal,
        tag: attempt === 0 ? `${label}:${at}` : `${label}:${at}:retry${attempt}`,
      });
      try {
        const got = parseBatchReply(
          res.text,
          chunk.map((i) => i.cue),
        );
        for (const item of chunk) {
          const next = got.get(item.cue.id);
          if (next && readableLength(next) < readableLength(item.draft)) out.set(item.cue.id, next);
        }
        break;
      } catch (e) {
        if (!(e instanceof ModelReplyError)) throw e;
        note = `${e.problems.join("; ")}.`;
      }
    }
  }
  return out;
}
