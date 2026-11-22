import { ModelReplyError, ProviderError } from "../errors.js";
import { type PostProcessOptions, postProcessCues } from "../postprocess/index.js";
import type { CallRecord, Cue, Usage } from "../types.js";
import { type Bible, type PromptVersion, buildBible, buildTranscript, renderBible } from "./bible.js";
import { type Batch, BatchTranslationError, isTranslatable, planBatches, translateBatch } from "./batch.js";
import { cueBudgets, overBudget } from "./budget.js";
import { type StoredBatch, type StoredBible, type TranslateCheckpoint, fingerprint, loadRecord, saveRecord } from "./checkpoint.js";
import { type ChatClient, type ReasoningEffort, UsageTracker, trackUsage } from "./chat.js";
import { stripSpeakerLabels } from "./preprocess.js";
import { reviewBatch } from "./review.js";
import { RateLimitedChatClient, type SchedulerEvent, type SchedulerStats } from "./scheduler.js";
import { type ShortenItem, shortenLines } from "./shorten.js";

export interface TranslateProgress {
  stage: "bible" | "translate" | "postprocess";
  done: number;
  total: number;
}

export interface TranslateOptions {
  client: ChatClient;
  /** Model for the batches (OpenRouter id, e.g. "openai/gpt-6-luna"). */
  model: string;
  /** Model for the bible pass. Default: same as `model`. */
  bibleModel?: string;
  /** The language to translate into. Required: it comes from the person's settings, never from a default. */
  targetLang: string;
  /** "auto" (default) or a language code. */
  sourceLang?: string;
  /** Provide a ready bible, or `false` to skip the bible pass. Default: build one. */
  bible?: Bible | false;
  /** Quick notes already used for the first minutes: the full bible is told to keep their renderings of names and terms. */
  priorBible?: Bible;
  /**
   * When the bible pass keeps returning unusable JSON: "skip" (default) carries on without it and
   * records a warning; "throw" fails the job. Provider errors (no credit, bad key, network) always throw.
   */
  onBibleFailure?: "skip" | "throw";
  /**
   * When a batch still fails after retries and splitting: "throw" (default) fails the job once the other batches
   * are done and saved; "keep-source" leaves those cues untranslated and records a warning.
   */
  onBatchFailure?: "throw" | "keep-source";
  /** Title or file name, given to the bible pass. */
  title?: string;
  /** Target cues per batch. Default 120: fewer, bigger requests suit a per-minute rate limit. */
  batchSize?: number;
  /** Read-only context cues on each side. Default 10. */
  contextSize?: number;
  /** Parallel calls to START with. Default 6; the rate-limit scheduler halves it on a 429 and creeps back up. */
  concurrency?: number;
  /** Most parallel calls the scheduler may grow to. Default max(16, concurrency). */
  maxConcurrency?: number;
  /** Requests per minute the account may make, when known (the scheduler also learns it from a 429 message). */
  rpm?: number;
  /** `false` calls the client as it is: no rate-limit scheduling (tests, clients that do their own). */
  scheduler?: false;
  /** Called when the scheduler changes the parallel calls or waits out a 429. */
  onScheduler?: (e: SchedulerEvent) => void;
  /** Extra attempts for an invalid reply. Default 2. */
  maxRetries?: number;
  /** Halve a batch that keeps failing. Default true. */
  splitOnFailure?: boolean;
  temperature?: number;
  /** Default "minimal": reasoning multiplies the cost. null sends no reasoning parameter. */
  reasoningEffort?: ReasoningEffort | null;
  /** Reasoning for the story notes. Default "low" (or the batch effort when that is lower). */
  bibleReasoningEffort?: ReasoningEffort | null;
  /** Remove "NAME:" speaker labels from the source cues before batching (two labelled speakers in one cue become dash lines). Default true. */
  cleanSource?: boolean;
  /** 1 = the original prompts (default); 2 = adds the idiom / address / pun / name / slur / song / script rules and the extended bible; 3 = version 2 without test-clip examples and with a stronger swear-strength rule. */
  promptVersion?: PromptVersion;
  /** Give every cue a character budget (what can be read in the time it is on screen) and ask the model to condense to fit. Default true. */
  budgets?: boolean;
  /** After a batch: ask again, alone, for the cues that came back more than 30% over budget. Default true (needs budgets). */
  shorten?: boolean;
  /** Reasoning for the shorten call. Default "low". */
  shortenReasoningEffort?: ReasoningEffort | null;
  /** Run a second call per batch that fixes real errors in the draft (returns only the changed lines). Default false. */
  review?: boolean;
  /** Model for the review pass. Default: the translation model. */
  reviewModel?: string;
  /** Reasoning effort for the review pass. Default: the same as `reasoningEffort`. */
  reviewReasoningEffort?: ReasoningEffort | null;
  /** Post-process the result (line breaking, timing). Default: on with defaults; `false` returns raw model output. */
  postProcess?: PostProcessOptions | false;
  /** Where finished work is kept (story notes, every finished batch) so a crash or restart does not pay again. */
  checkpoint?: TranslateCheckpoint;
  /** Use what the checkpoint already holds. Default true; false still saves, but starts from nothing. */
  resume?: boolean;
  /** Cues that are already translated (by cue id): kept as they are, shown to the model as context only, never sent. */
  prefilled?: ReadonlyMap<number, string>;
  signal?: AbortSignal;
  onProgress?: (p: TranslateProgress) => void;
  /** Called as each batch finishes (completion order), with the raw translated cues. */
  onBatch?: (info: { index: number; total: number; cues: Cue[]; resumed: boolean }) => void;
  /** Clock for timings (tests). */
  now?: () => number;
}

export interface TranslateResult {
  /** Final cues (post-processed unless postProcess === false). Same ids, order and count as the input. */
  cues: Cue[];
  /** Cues straight from the model, before post-processing. */
  rawCues: Cue[];
  bible: Bible | undefined;
  /** Total tokens and real cost over every call (bible, batches, retries). */
  usage: Usage;
  calls: CallRecord[];
  batches: number;
  timings: { bibleMs: number; translateMs: number; totalMs: number; /** from the start of the batches to the first finished one */ firstBatchMs: number };
  /** Things that degraded quality without failing the job (skipped bible, untranslated batches). */
  warnings: string[];
  /** How many source cues had a speaker label removed before translation (0 when `cleanSource` is off). */
  sourceCleaned: number;
  /** Only when `review` was on: the lines the reviewer changed (draft -> fixed). Its calls are tagged "review:*" in `calls`. */
  review?: { model: string; changed: { id: number; before: string; after: string }[] };
  /** Rate-limit behaviour: parallel calls over time, 429s waited out. Absent with `scheduler: false`. */
  scheduler?: SchedulerStats;
  /** What came back from the checkpoint instead of being paid for again. */
  resumed: { bible: boolean; batches: number };
  /** The shorten step: cues found over budget, and how many came back shorter. */
  shortened: { over: number; improved: number };
  /** The character budget of every translatable cue (empty when `budgets` is off). */
  budgetOf: Record<number, number>;
}

/** Reasoning for the story notes: low, unless the batches are asked for even less. */
function bibleEffort(o: TranslateOptions): ReasoningEffort | null | undefined {
  if (o.bibleReasoningEffort !== undefined) return o.bibleReasoningEffort;
  const e = o.reasoningEffort;
  if (e === null) return null;
  if (e === undefined || e === "none" || e === "minimal" || e === "low") return e;
  return "low";
}

/**
 * Translate cues, keeping ids 1:1 with the source: a bible pass over the whole text, then parallel batches with
 * context, the bible and a character budget per cue, a "shorten" retry for cues that still come back too long,
 * then optional post-processing. Cues without letters (♪♪, "...") are passed through.
 *
 * Calls go through a rate-limit scheduler (translate/scheduler.ts), and the story notes and every finished batch are
 * saved to `checkpoint`, so a 429 never fails the job and a crash never loses paid work.
 */
export async function translateCues(sourceCues: readonly Cue[], o: TranslateOptions): Promise<TranslateResult> {
  const cleaned = o.cleanSource === false ? { cues: [...sourceCues], changed: 0 } : stripSpeakerLabels(sourceCues);
  const cues: readonly Cue[] = cleaned.cues;
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  const targetLang = o.targetLang;
  if (!targetLang) throw new Error("translateCues needs targetLang: the target language is never assumed");
  const sourceLang = o.sourceLang ?? "auto";
  const tracker = new UsageTracker();
  const tracked = trackUsage(o.client, tracker, now);
  const sched = o.scheduler === false ? undefined : new RateLimitedChatClient(tracked, { initial: o.concurrency ?? 6, ...(o.maxConcurrency !== undefined ? { max: o.maxConcurrency } : {}), ...(o.rpm !== undefined ? { rpm: o.rpm } : {}), ...(o.onScheduler ? { onEvent: o.onScheduler } : {}) });
  const base: ChatClient = sched ?? tracked;
  let failure: unknown;
  // once a batch has failed for good, no NEW call is started; the ones already running finish and are saved
  const client: ChatClient = {
    chat: async (req) => {
      if (failure !== undefined) throw failure;
      return base.chat(req);
    },
  };
  const warnings: string[] = [];
  const store = o.checkpoint;
  const resume = o.resume !== false;
  const maxCps = (o.postProcess === false ? undefined : o.postProcess?.maxCps) ?? 17;
  const useBudgets = o.budgets !== false;
  const budgets = useBudgets ? cueBudgets(cues, { maxCps, ...(o.postProcess === false ? {} : { maxCharsPerLine: o.postProcess?.maxChars, maxLines: o.postProcess?.maxLines, minDurationMs: o.postProcess?.minDurationMs, maxDurationMs: o.postProcess?.maxDurationMs, minGapMs: o.postProcess?.minGapMs }) }) : undefined;
  const bibleEff = bibleEffort(o);
  const translatable = new Set(cues.filter(isTranslatable).map((c) => c.id));
  let resumedBible = false;

  // 1. bible
  let bible: Bible | undefined;
  let bibleMs = 0;
  if (o.bible && typeof o.bible === "object") {
    bible = o.bible;
  } else if (o.bible !== false && cues.some(isTranslatable)) {
    o.onProgress?.({ stage: "bible", done: 0, total: 1 });
    const tb = now();
    const bibleModel = o.bibleModel ?? o.model;
    const sig = fingerprint("bible", bibleModel, targetLang, sourceLang, o.promptVersion ?? 1, bibleEff ?? null, o.title ?? "", buildTranscript(cues), o.priorBible ? fingerprint(o.priorBible) : null);
    const saved = resume ? await loadRecord<StoredBible>(store, "bible", sig) : undefined;
    if (saved) {
      bible = saved.bible as Bible;
      resumedBible = true;
    } else {
      try {
        bible = await buildBible({
          client,
          model: bibleModel,
          cues,
          targetLang,
          sourceLang,
          title: o.title,
          maxRetries: o.maxRetries,
          reasoningEffort: bibleEff,
          promptVersion: o.promptVersion,
          ...(o.priorBible ? { priorNotes: renderBible(o.priorBible, targetLang, { promptVersion: o.promptVersion }) } : {}),
          signal: o.signal,
        });
        await saveRecord(store, "bible", { v: 1, sig, bible });
      } catch (e) {
        if (!(e instanceof ModelReplyError) || o.onBibleFailure === "throw") throw e;
        warnings.push(`The bible pass failed (${e.message}); translating without it, so gender and ти/Вие consistency may suffer.`);
      }
    }
    bibleMs = now() - tb;
    o.onProgress?.({ stage: "bible", done: 1, total: 1 });
  }

  // 2. batches
  const prefilled = o.prefilled;
  const batches: Batch[] = planBatches(cues, { batchSize: o.batchSize, contextSize: o.contextSize, ...(prefilled && prefilled.size > 0 ? { skip: (c: Cue) => prefilled.has(c.id) } : {}) });
  const translations = new Map<number, string>(prefilled ?? []);
  const reviewChanged: { id: number; before: string; after: string }[] = [];
  const reviewModel = o.reviewModel ?? o.model;
  const optionsSig = fingerprint(o.model, targetLang, sourceLang, o.promptVersion ?? 1, o.reasoningEffort ?? null, o.temperature ?? null, useBudgets, maxCps, o.shorten !== false, !!o.review, bible ? fingerprint(bible) : null);
  let done = 0;
  let resumedBatches = 0;
  let over = 0;
  let improved = 0;
  let firstBatchMs = 0;
  const tt = now();
  o.onProgress?.({ stage: "translate", done: 0, total: batches.length });

  const finish = (batch: Batch, result: Map<number, string>, resumed: boolean): void => {
    for (const [id, text] of result) translations.set(id, text);
    done += 1;
    if (firstBatchMs === 0) firstBatchMs = Math.max(1, now() - tt);
    o.onBatch?.({ index: batch.index, total: batches.length, cues: batch.cues.map((c) => ({ ...c, text: result.get(c.id) ?? c.text })), resumed });
    o.onProgress?.({ stage: "translate", done, total: batches.length });
  };

  const runBatch = async (batch: Batch): Promise<void> => {
    if (o.signal?.aborted) throw new Error("aborted");
    const first = (batch.cues[0] as Cue).id;
    const last = (batch.cues[batch.cues.length - 1] as Cue).id;
    const name = `batch-${first}-${last}`;
    const sig = fingerprint(optionsSig, batch.cues.map((c) => [c.id, c.text, budgets?.get(c.id) ?? 0]));
    const saved = resume ? await loadRecord<StoredBatch>(store, name, sig) : undefined;
    if (saved && batch.cues.every((c) => typeof saved.translations[String(c.id)] === "string")) {
      resumedBatches += 1;
      finish(batch, new Map(batch.cues.map((c) => [c.id, saved.translations[String(c.id)] as string])), true);
      return;
    }
    const prompt = { sourceLang, targetLang, bible, promptVersion: o.promptVersion, ...(budgets ? { budgets, maxCps } : {}) };
    let result: Map<number, string>;
    let failed = false;
    try {
      result = await translateBatch(batch, {
        client,
        model: o.model,
        ...prompt,
        maxRetries: o.maxRetries,
        splitOnFailure: o.splitOnFailure,
        temperature: o.temperature,
        reasoningEffort: o.reasoningEffort,
        signal: o.signal,
      });
    } catch (e) {
      if (!(e instanceof BatchTranslationError) || o.onBatchFailure !== "keep-source") throw e;
      warnings.push(`Batch ${batch.index} (cues ${first}-${last}) could not be translated and was left in the source language.`);
      result = new Map();
      failed = true;
    }
    if (o.review && result.size > 0) {
      try {
        const fixes = await reviewBatch(batch, result, {
          client,
          model: reviewModel,
          sourceLang,
          targetLang,
          bible,
          promptVersion: o.promptVersion,
          reasoningEffort: o.reviewReasoningEffort === undefined ? o.reasoningEffort : o.reviewReasoningEffort,
          signal: o.signal,
        });
        for (const [id, after] of fixes) {
          reviewChanged.push({ id, before: result.get(id) as string, after });
          result.set(id, after);
        }
      } catch (e) {
        if (!(e instanceof ModelReplyError)) throw e;
        warnings.push(`The review of batch ${batch.index} failed (${e.message}); its draft was kept.`);
      }
    }
    if (budgets && o.shorten !== false && result.size > 0) {
      const items: ShortenItem[] = batch.cues.flatMap((cue) => {
        const text = result.get(cue.id);
        const max = budgets.get(cue.id);
        return text !== undefined && max !== undefined && overBudget(text, max) ? [{ cue, draft: text, max }] : [];
      });
      over += items.length;
      if (items.length > 0) {
        try {
          const better = await shortenLines(items, { client, model: o.model, sourceLang, targetLang, bible, promptVersion: o.promptVersion, reasoningEffort: o.shortenReasoningEffort, signal: o.signal }, `shorten:${batch.index}`);
          for (const [id, text] of better) result.set(id, text);
          improved += better.size;
        } catch (e) {
          if (o.signal?.aborted || (e instanceof ProviderError && (e.status === 401 || e.status === 402 || e.status === 403))) throw e;
          warnings.push(`Shortening ${items.length} long line(s) of batch ${batch.index} failed (${e instanceof Error ? e.message : String(e)}); the first translation was kept.`);
        }
      }
    }
    if (!failed) {
      const record: StoredBatch = { v: 1, sig, translations: Object.fromEntries([...result].map(([id, text]) => [String(id), text])) };
      await saveRecord(store, name, record);
    }
    finish(batch, result, false);
  };

  const settled = await Promise.allSettled(
    batches.map((b) =>
      runBatch(b).catch((e: unknown) => {
        if (failure === undefined && !o.signal?.aborted) failure = e;
        throw e;
      }),
    ),
  );
  const firstError = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (firstError) throw failure ?? firstError.reason;
  const translateMs = now() - tt;

  // 3. assemble 1:1
  const rawCues: Cue[] = cues.map((c) => {
    if (!isTranslatable(c)) return { ...c };
    const text = translations.get(c.id);
    return text === undefined ? { ...c } : { ...c, text }; // undefined only after a keep-source batch failure
  });

  // 4. post-process
  let out = rawCues;
  if (o.postProcess !== false) {
    o.onProgress?.({ stage: "postprocess", done: 0, total: 1 });
    out = postProcessCues(rawCues, { lang: targetLang, ...(o.postProcess ?? {}) });
    o.onProgress?.({ stage: "postprocess", done: 1, total: 1 });
  }

  return {
    cues: out,
    rawCues,
    bible,
    usage: tracker.total(),
    calls: tracker.calls,
    batches: batches.length,
    timings: { bibleMs, translateMs, totalMs: now() - t0, firstBatchMs },
    warnings,
    sourceCleaned: cleaned.changed,
    ...(o.review ? { review: { model: reviewModel, changed: reviewChanged.sort((a, b) => a.id - b.id) } } : {}),
    ...(sched ? { scheduler: sched.stats() } : {}),
    resumed: { bible: resumedBible, batches: resumedBatches },
    shortened: { over, improved },
    budgetOf: budgets ? Object.fromEntries([...budgets].filter(([id]) => translatable.has(id))) : {},
  };
}
