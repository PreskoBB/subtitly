import { ModelReplyError } from "../errors.js";
import { plainText } from "../formats/text.js";
import { languageName } from "../lang.js";
import { CLOSING_MARKS, SENTENCE_MARKS } from "../postprocess/stopwords.js";
import type { Cue } from "../types.js";
import { type Bible, type PromptVersion, languageGuidance, renderBible } from "./bible.js";
import { type ChatClient, type ChatMessage, type ReasoningEffort, reasoningAllowance, resolveEffort } from "./chat.js";
import { extractJson } from "./json.js";

// ---------------------------------------------------------------------------
// planning

export interface Batch {
  index: number;
  /** Cues to translate in this batch. */
  cues: Cue[];
  /** Read-only context before / after (from the full cue list, so untranslatable cues count too). */
  before: Cue[];
  after: Cue[];
}

export interface PlanOptions {
  /** Target cues per batch. Default 120. */
  batchSize?: number;
  /** Read-only context cues on each side. Default 10. */
  contextSize?: number;
  /** Cues that are already translated: they stay in the context of their neighbours but are not in any batch. */
  skip?: (cue: Cue) => boolean;
}

/** Cues per batch unless told otherwise: fewer, bigger requests are kinder to a per-minute rate limit. */
export const DEFAULT_BATCH_SIZE = 120;

/** A cue worth sending to the model: it contains at least one letter. "♪♪", "...", "-" are passed through. */
export function isTranslatable(cue: Cue): boolean {
  return /\p{L}/u.test(plainText(cue.text));
}

const SENTENCE_END = new RegExp(`[${SENTENCE_MARKS}][${CLOSING_MARKS}]*$`);

function endsSentenceText(text: string): boolean {
  return SENTENCE_END.test(plainText(text).trim());
}

/**
 * Split the translatable cues into batches of about `batchSize`, preferring to
 * end a batch where a sentence ends (or after a long silence) so sentences do
 * not straddle batches; the last batch absorbs a small remainder.
 */
export function planBatches(cues: readonly Cue[], opts: PlanOptions = {}): Batch[] {
  const size = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const ctx = Math.max(0, opts.contextSize ?? 10);
  const positions: number[] = [];
  cues.forEach((c, i) => {
    if (isTranslatable(c) && !opts.skip?.(c)) positions.push(i);
  });
  const batches: Batch[] = [];
  const slack = Math.floor(size * 0.2);
  let start = 0;
  while (start < positions.length) {
    const remaining = positions.length - start;
    let end: number;
    if (remaining <= size + slack) {
      end = positions.length;
    } else {
      end = start + size;
      let bestEnd = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let e = Math.max(start + 1, start + size - slack); e <= Math.min(positions.length - 1, start + size + slack); e++) {
        const lastCue = cues[positions[e - 1] as number] as Cue;
        const nextCue = cues[positions[e] as number] as Cue;
        const boundary = endsSentenceText(lastCue.text) || nextCue.start - lastCue.end >= 1500;
        if (boundary && Math.abs(e - (start + size)) < bestDist) {
          bestDist = Math.abs(e - (start + size));
          bestEnd = e;
        }
      }
      if (bestEnd !== -1) end = bestEnd;
    }
    const first = positions[start] as number;
    const last = positions[end - 1] as number;
    batches.push({
      index: batches.length,
      cues: positions.slice(start, end).map((p) => cues[p] as Cue),
      before: cues.slice(Math.max(0, first - ctx), first),
      after: cues.slice(last + 1, last + 1 + ctx),
    });
    start = end;
  }
  return batches;
}

// ---------------------------------------------------------------------------
// prompt

export interface BatchPromptOptions {
  sourceLang?: string;
  targetLang: string;
  bible?: Bible;
  /** Character budget per cue id (see budget.ts): sent as "max" with every cue, and the prompt asks to condense to fit. */
  budgets?: ReadonlyMap<number, number>;
  /** The reading speed the budgets were made for, named in the prompt. Default 17. */
  maxCps?: number;
  /** 1 = the original prompt (default, unchanged); 2 = adds the idiom/address/pun/name/slur/song/script rules; 3 = the same rules without examples from the test clips and with a stronger swear-strength rule. */
  promptVersion?: PromptVersion;
}

function genderTag(g: string): string {
  return g === "male" ? "m" : g === "female" ? "f" : g === "plural" ? "pl" : "?";
}

/** Speaker as shown to the model: character name and gender when the bible knows it. */
export function speakerLabel(cue: Cue, bible?: Bible): string | undefined {
  const ids = cue.speakers && cue.speakers.length ? cue.speakers : cue.speaker ? [cue.speaker] : [];
  if (ids.length === 0) return undefined;
  return ids
    .map((id) => {
      const name = bible?.speakerMap[id];
      if (!name) return id;
      const ch = bible?.characters.find((c) => c.name === name);
      return ch ? `${name} (${genderTag(ch.gender)})` : name;
    })
    .join(" / ");
}

/** Text as the model sees it: one line, except dash dialogue (and ♪ lines) which keep their line structure. */
export function promptText(cue: Cue): string {
  const lines = plainText(cue.text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const keep = lines.length > 1 && (lines.every((l) => /^[-‐-―]/.test(l)) || lines.some((l) => /[♪♫]/.test(l)));
  return keep ? lines.join("\n") : lines.join(" ");
}

function cueLine(cue: Cue, bible?: Bible, budgets?: ReadonlyMap<number, number>): string {
  const o: { id: number; speaker?: string; text: string; max?: number } = { id: cue.id, text: promptText(cue) };
  const sp = speakerLabel(cue, bible);
  if (sp) o.speaker = sp;
  const max = budgets?.get(cue.id);
  if (max !== undefined) o.max = max;
  return JSON.stringify(o);
}

/**
 * The extra rules of prompt version 2 (idioms, address words, puns, names, speaker labels, profanity,
 * songs, script, formality). Bulgarian examples when the target is Bulgarian, generic wording otherwise.
 */
export function promptV2Rules(targetLang: string): string[] {
  const bg = targetLang.toLowerCase().split(/[-_]/)[0] === "bg";
  const target = languageName(targetLang);
  return [
    `Idioms and slang: translate set phrases, idioms and slang by their MEANING, never word for word. Use ${target}'s own equivalent expression${bg ? ' ("break a leg" -> "успех" or "на добър час", never "счупи си крак")' : ""}. Street and prison slang is read in context (a "shoe program" in a prison rant means a strict lockdown). If you are unsure what a slang term means, infer it from the scene and translate that meaning, not the words.`,
    `Address words follow speaker and listener (gender, relationship, number). "baby", "honey", "man", "dude", "pal" between two men are friendly address${bg ? ' ("братле", "пич"), never "скъпа"' : ", never an endearment meant for a woman"}. Addressing a group takes the plural (${bg ? '"вие", plural verbs' : "plural pronouns and verb forms"}).`,
    `Formality follows the pair, from the story notes, and stays the same for the whole film (an employee speaking to the boss stays formal${bg ? "; Spanish usted and French vous -> Вие" : ""}).`,
    "Puns, wordplay and running gags are recreated in the target language so the joke still works, and always the same way. If a character mishears or scrambles a word, scramble the translated word in the same way. A made-up nickname or joke name keeps ONE rendering throughout.",
    `Names stay names: people, animals (including racehorses), places and brands. Transliterate them as the story notes say${bg ? "" : " (or keep them in the source spelling if the target script is the same)"}; do not translate their meaning unless the joke needs it. Same rendering every time.`,
    'Drop speaker-name prefixes written into the dialogue line ("MR. PINK:", "[governor]"). Two speakers in one cue -> "- line\\n- line". Keep non-speech notes such as [screams] translated.',
    `Profanity and slurs: keep the force and the character's voice; do not sanitise and do not escalate. Translate slurs by function: rough in-group address -> a natural rough address${bg ? ' ("брат", "пич", "копеле")' : ""}; aggression or contempt -> an insult of equal force that is natural in ${target}. Never transliterate an English slur.`,
    `Songs: keep lyrics singable where possible (rhythm, rhyme). Keep solfege note names${bg ? " (До, Ре, Ми, Фа, Сол, Ла, Си)" : " as the target language writes them"} and never drop the note a line is built on.`,
    bg
      ? "Script and spelling: write Cyrillic only (except acronyms and brands normally written in Latin) and use Bulgarian quotes „…“. Re-read for typos before answering."
      : `Script and spelling: write only in ${target}'s own script (except acronyms and brands normally written otherwise) with its normal quotation marks. Re-read for typos before answering.`,
  ];
}

/**
 * Prompt version 3: the same rules as version 2 with no example taken from the test clips (no named scenes,
 * lines, names or slang), and a stronger profanity rule (match each swear's strength).
 */
export function promptV3Rules(targetLang: string): string[] {
  const bg = targetLang.toLowerCase().split(/[-_]/)[0] === "bg";
  const target = languageName(targetLang);
  return [
    `Idioms and slang: translate set phrases, idioms and slang by their MEANING, never word for word. Use ${target}'s own equivalent expression. Slang is read in context: if you are unsure what a slang term means, infer it from the scene and translate that meaning, not the words.`,
    `Address words follow speaker and listener (gender, relationship, number). "baby", "honey", "man", "dude", "pal" between two men are friendly address${bg ? ' ("братле", "пич")' : ""}, never an endearment meant for a woman. Addressing a group takes the plural (${bg ? '"вие", plural verbs' : "plural pronouns and verb forms"}).`,
    `Formality follows the pair, from the story notes, and stays the same for the whole film: people address a superior, a stranger or an official formally. Where the source language has a formal and an informal "you" (tú/usted, tu/vous, du/Sie), keep that distinction in ${target}${bg ? " (ти / Вие)" : ""}.`,
    "Puns, wordplay and running gags are recreated in the target language so the joke still works, and always the same way. If a character mishears, mispronounces or deliberately scrambles a word, distort the translated word in the same way. A made-up nickname or joke name keeps ONE rendering throughout.",
    "Names stay names: people, animals, places and brands. Transliterate them as the story notes say; do not translate their meaning unless the joke needs it. Same rendering every time.",
    'Drop speaker-name prefixes written into the dialogue line (a name followed by a colon, or a name in brackets). Two speakers in one cue -> "- line\\n- line". Keep non-speech notes such as [screams] translated.',
    `Profanity and slurs: match the strength of every swear. A strong swear in the source (the "fuck" family, "shit", "asshole", "bitch", "bastard" and their equivalents in other languages) stays strong in ${target}: use an equally strong swear that is natural for the speaker${bg ? ' (for example "мамка му", "шибан", "майната ти")' : ""}, and never soften it to a mild one${bg ? ' like "по дяволите"' : ""} unless the source itself is mild ("hell", "damn", "crap"). Do not escalate a mild swear, do not drop a swear, and do not add one that is not there. Translate slurs by function: a rough in-group address -> a natural rough address${bg ? ' ("брат", "пич")' : ""}; aggression or contempt -> an insult of equal force that is natural in ${target}. Never transliterate or copy an English slur.`,
    `Songs: keep lyrics singable where possible (rhythm, rhyme, similar syllable count). If a lyric is built on a pattern or wordplay (a sound-alike word per line, letters, notes, counting), rebuild the pattern in ${target} with words that fit instead of translating the meaning literally. Keep bare syllables, notes and sound effects as they are.`,
    bg
      ? "Script and spelling: write Cyrillic only (except acronyms and brands normally written in Latin) and use Bulgarian quotes „…“. Re-read for typos before answering."
      : `Script and spelling: write only in ${target}'s own script (except acronyms and brands normally written otherwise) with its normal quotation marks. Re-read for typos before answering.`,
  ];
}

export function buildSystemPrompt(o: BatchPromptOptions): string {
  const target = languageName(o.targetLang);
  const source = o.sourceLang && o.sourceLang !== "auto" ? languageName(o.sourceLang) : "the source language (auto-detect it)";
  const extra = o.promptVersion === 3 ? promptV3Rules(o.targetLang) : o.promptVersion === 2 ? promptV2Rules(o.targetLang) : [];
  const rules = [
    "Translate the MEANING in context. Sentences often span several cues: read the neighbouring cues, but keep each cue's content inside its own cue. Do not move words between cues, merge cues or split them. Every cue id you are asked for must appear in your answer exactly once.",
    "Sound like real speech: natural word order and idiom, no word-for-word calques, no stiff bookish register unless the speaker is formal. Match the tone (slang, swearing, humour) of the source.",
    "Use the character genders, ways of addressing each other, name spellings and glossary from the story notes below, and stay consistent with them.",
    o.budgets
      ? `Subtitle budget: every cue to translate has "max", the most characters its translation may use (spaces and punctuation count): what a viewer can read in the time the cue is on screen, at about ${o.maxCps ?? 17} characters per second, and never more than 2 lines of 42. Stay within it. When the natural translation is longer, condense it the way a professional subtitler does with fast speech: cut filler, repeats, softeners and asides, use shorter words and tighter phrasing, and keep the meaning, the names and the tone. Never drop a whole sentence and never leave a cue empty. A later step re-wraps lines, so do not add line breaks yourself, except to keep a two-speaker dialogue as "- First line\\n- Second line" when the source cue has it.`
      : "Subtitle budget: roughly 2 lines of 42 characters per cue at most. A later step re-wraps lines, so do not add line breaks yourself, except to keep a two-speaker dialogue as \"- First line\\n- Second line\" when the source cue has it. Where the target language runs longer, condense, but never drop meaning or add explanations.",
    "Keep ♪ marks and translate song lyrics; keep non-speech notes such as [Music] or (laughs) in the same bracket style, translated. Keep numbers, units and proper nouns correct.",
    "Cues marked as context are read-only. Never include them in the answer.",
    ...extra,
    'Answer with ONE JSON object only: {"<id>": "<translation>", ...}, one key per requested cue id as a string, values are plain strings. No markdown, no commentary, no extra keys.',
  ];
  const parts = [
    `You are an expert subtitle translator. Translate subtitles from ${source} into natural, spoken ${target}, the way a native speaker would say it in a film or video.`,
    "",
    "Rules:",
    ...rules.map((r, i) => `${i + 1}. ${r}`),
    "",
    languageGuidance(o.targetLang),
  ];
  if (o.bible) {
    parts.push("", "STORY NOTES", renderBible(o.bible, o.targetLang, { promptVersion: o.promptVersion }));
  }
  return parts.join("\n");
}

export function buildBatchMessages(batch: Pick<Batch, "cues" | "before" | "after">, o: BatchPromptOptions, retryNote?: string): ChatMessage[] {
  const ids = batch.cues.map((c) => c.id);
  const user: string[] = [];
  if (batch.before.length) {
    user.push("CONTEXT BEFORE (read-only, do not translate):", ...batch.before.map((c) => cueLine(c, o.bible)), "");
  }
  user.push(`TRANSLATE THESE ${batch.cues.length} CUES (ids ${ids[0]}..${ids[ids.length - 1]}):`, ...batch.cues.map((c) => cueLine(c, o.bible, o.budgets)), "");
  if (batch.after.length) {
    user.push("CONTEXT AFTER (read-only, do not translate):", ...batch.after.map((c) => cueLine(c, o.bible)), "");
  }
  user.push(
    `Return one JSON object with exactly these ${ids.length} keys: ${ids.map((i) => `"${i}"`).join(", ")}.`,
  );
  if (retryNote) user.push("", `Your previous answer was rejected: ${retryNote} Answer again with the complete JSON object.`);
  return [
    { role: "system", content: buildSystemPrompt(o) },
    { role: "user", content: user.join("\n") },
  ];
}

// ---------------------------------------------------------------------------
// validation

/**
 * Check a batch reply against the exact set of requested ids. Throws
 * ModelReplyError (with `problems`) on bad JSON, missing/extra ids or
 * non-string / blank values.
 */
export function parseBatchReply(text: string, expected: readonly Cue[]): Map<number, string> {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (e) {
    throw new ModelReplyError("batch reply is not valid JSON", [e instanceof Error ? e.message : "not JSON"]);
  }
  let obj = raw;
  // Accept {"translations": {...}} or [{"id":..,"text":..}] wrappers; the ids still have to be exact.
  if (Array.isArray(obj)) {
    const m: Record<string, unknown> = {};
    for (const item of obj) {
      if (item && typeof item === "object") {
        const it = item as Record<string, unknown>;
        const id = it.id ?? it.cue ?? it.i;
        const val = it.text ?? it.translation ?? it.t;
        if (id !== undefined) m[String(id)] = val;
      }
    }
    obj = m;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ModelReplyError("batch reply is not an object", ["top level is not an object"]);
  }
  let record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && record[keys[0] as string] !== null && typeof record[keys[0] as string] === "object" && !Array.isArray(record[keys[0] as string]) && !/^\d+$/.test(keys[0] as string)) {
    record = record[keys[0] as string] as Record<string, unknown>;
  }

  const want = new Set(expected.map((c) => String(c.id)));
  const got = new Map<string, unknown>();
  for (const [k, v] of Object.entries(record)) got.set(k.trim().replace(/^\[|\]$/g, ""), v);

  const problems: string[] = [];
  const missing = [...want].filter((id) => !got.has(id));
  const extra = [...got.keys()].filter((id) => !want.has(id));
  if (missing.length) problems.push(`missing ids: ${summarize(missing)}`);
  if (extra.length) problems.push(`unexpected ids: ${summarize(extra)}`);

  const out = new Map<number, string>();
  for (const cue of expected) {
    const v = got.get(String(cue.id));
    if (v === undefined) continue;
    let s: string | undefined;
    if (typeof v === "string") s = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) s = (v as string[]).join("\n");
    if (s === undefined) {
      problems.push(`id ${cue.id}: value is not a string`);
      continue;
    }
    if (s.trim() === "" && plainText(cue.text).trim() !== "") {
      problems.push(`id ${cue.id}: empty translation`);
      continue;
    }
    out.set(cue.id, s.trim());
  }
  if (problems.length) throw new ModelReplyError(`batch reply invalid: ${problems.join("; ")}`, problems);
  return out;
}

function summarize(ids: string[]): string {
  return ids.length <= 8 ? ids.join(",") : `${ids.slice(0, 8).join(",")} (+${ids.length - 8} more)`;
}

// ---------------------------------------------------------------------------
// the call, with retry and split

export class BatchTranslationError extends Error {
  constructor(
    message: string,
    readonly batchIndex: number,
    readonly problems: string[],
  ) {
    super(message);
    this.name = "BatchTranslationError";
  }
}

export interface TranslateBatchOptions extends BatchPromptOptions {
  client: ChatClient;
  model: string;
  /** Extra attempts after an invalid reply. Default 2. */
  maxRetries?: number;
  /** After the retries are used up, halve the batch and try each half. Default true. */
  splitOnFailure?: boolean;
  /** How many times a failing batch may be halved. Default 3. */
  maxSplitDepth?: number;
  temperature?: number;
  /** Default "minimal"; null sends no reasoning parameter. */
  reasoningEffort?: ReasoningEffort | null;
  signal?: AbortSignal;
}

/**
 * Translate one batch. Invalid replies (bad JSON, id set not exact) are
 * retried with the rejection reason added to the prompt; when the retries are
 * exhausted the batch is halved so one stubborn cue cannot sink 80 others.
 */
export async function translateBatch(batch: Batch, o: TranslateBatchOptions, depth = 0, label = `batch:${batch.index}`): Promise<Map<number, string>> {
  const retries = o.maxRetries ?? 2;
  let note: string | undefined;
  let lastProblems: string[] = [];
  for (let attempt = 0; attempt <= retries; attempt++) {
    const messages = buildBatchMessages(batch, o, note);
    const res = await o.client.chat({
      model: o.model,
      messages,
      json: true,
      temperature: o.temperature ?? 0.3,
      maxTokens: Math.min(12_000, Math.max(4096, batch.cues.length * 120)) + reasoningAllowance(resolveEffort(o.reasoningEffort)),
      reasoningEffort: resolveEffort(o.reasoningEffort),
      signal: o.signal,
      tag: attempt === 0 ? label : `${label}:retry${attempt}`,
    });
    try {
      return parseBatchReply(res.text, batch.cues);
    } catch (e) {
      if (!(e instanceof ModelReplyError)) throw e;
      lastProblems = e.problems;
      note = `${e.problems.join("; ")}.`;
      if (res.finishReason === "length") note += " The answer was cut off: keep translations concise.";
    }
  }
  const canSplit = (o.splitOnFailure ?? true) && batch.cues.length > 1 && depth < (o.maxSplitDepth ?? 3);
  if (canSplit) {
    const mid = Math.ceil(batch.cues.length / 2);
    const left: Batch = { ...batch, cues: batch.cues.slice(0, mid), after: [...batch.cues.slice(mid), ...batch.after].slice(0, batch.after.length || 10) };
    const right: Batch = { ...batch, cues: batch.cues.slice(mid), before: [...batch.before, ...batch.cues.slice(0, mid)].slice(-(batch.before.length || 10)) };
    const [a, b] = await Promise.all([translateBatch(left, o, depth + 1, `${label}.a`), translateBatch(right, o, depth + 1, `${label}.b`)]);
    return new Map([...a, ...b]);
  }
  throw new BatchTranslationError(`batch ${batch.index} failed after ${retries + 1} attempts: ${lastProblems.join("; ")}`, batch.index, lastProblems);
}
