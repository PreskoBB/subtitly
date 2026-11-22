import { type CueBuilderOptions, buildCues } from "./cues/builder.js";
import { postProcessCues } from "./postprocess/index.js";
import { endsSentence } from "./postprocess/stopwords.js";
import type { Bible } from "./translate/bible.js";
import type { TranslateCheckpoint } from "./translate/checkpoint.js";
import { type TranslateOptions, type TranslateResult, translateCues } from "./translate/pipeline.js";
import { isTranslatable } from "./translate/batch.js";
import type { Cue, Usage, Word } from "./types.js";
import { sumUsage } from "./types.js";

/**
 * Listening and translating at the same time.
 *
 * A film is heard in two requests: the first minutes (so the first words arrive in seconds) and the rest (one
 * request, so every speaker keeps one label for the rest of the film). As soon as the FIRST part is heard, quick
 * story notes (low reasoning) are made from it and those first minutes are translated, while the rest is still
 * being listened to. When everything is heard, the full story notes are made (they also map the speaker labels of
 * every part to characters, and are told which renderings the first minutes already used) and only the cues that
 * were not translated yet are sent. The first minutes are never paid for twice.
 */

export interface HeardPart {
  words: Word[];
  /** Spoken language as the speech model reports it. */
  language?: string;
  /** Where this part of the film ends (ms): cues are only translated early when they end before it. */
  untilMs?: number;
}

export interface EarlyReady {
  /** Source cues of the first minutes, and their translation (post-processed). */
  sourceCues: Cue[];
  cues: Cue[];
  untilMs: number;
  /** Milliseconds from the start of translateSpeech until these lines were ready. */
  readyMs: number;
  usage: Usage;
  bible: Bible | undefined;
}

export interface TranslateSpeechOptions {
  /** The first part's words as soon as they exist. Resolve with undefined (or leave out) for no early start. */
  first?: Promise<HeardPart | undefined>;
  /** Everything that was said, when the whole film has been heard. */
  all: Promise<HeardPart>;
  /** The translation settings. `bible`, `prefilled`, `onBatch` and `checkpoint` are managed here. */
  translate: Omit<TranslateOptions, "prefilled" | "checkpoint" | "resume" | "sourceLang" | "priorBible">;
  /** The spoken language when known; else the one the speech model reports. */
  sourceLang?: string;
  cue?: CueBuilderOptions;
  checkpoint?: TranslateCheckpoint;
  resume?: boolean;
  /**
   * Cues per batch in the early pass. Default 40: the first minutes go out as several small requests in parallel, so
   * the first lines are ready in the time one small request takes, not one 110-cue request.
   */
  earlyBatchSize?: number;
  /** Fires once, when the first minutes are translated. */
  onEarly?: (e: EarlyReady) => void;
  now?: () => number;
}

export interface TranslateSpeechResult {
  /** The final source cues (the whole film) and the translation of them. */
  sourceCues: Cue[];
  translation: TranslateResult;
  /** Present when the first minutes were translated ahead of the rest. */
  early?: { readyMs: number; untilMs: number; cues: number; reused: number; usage: Usage; error?: string; warnings: string[] };
  language?: string;
  /** Early and main work together. */
  usage: Usage;
  timings: { earlyReadyMs?: number; allHeardMs: number; totalMs: number };
}

/** A checkpoint whose records are all named with a prefix, so two translations can share one folder. */
export function prefixedCheckpoint(store: TranslateCheckpoint | undefined, prefix: string): TranslateCheckpoint | undefined {
  return store ? { load: (n) => store.load(`${prefix}${n}`), save: (n, v) => store.save(`${prefix}${n}`, v) } : undefined;
}

/**
 * The cues of the first heard part. The last cue may be half a sentence that goes on in the next part: when it is
 * right at the end of the part and does not finish a sentence it is left for the full pass. Only that one cue is
 * ever dropped (a transcript without punctuation would otherwise lose everything).
 */
export function firstPartCues(words: readonly Word[], cue?: CueBuilderOptions, untilMs?: number): Cue[] {
  const source = buildCues(words, cue);
  const last = source[source.length - 1];
  if (source.length > 1 && last && untilMs !== undefined && last.end >= untilMs - 1500 && !endsSentence(last.text.split(/\s+/).pop() ?? "")) return source.slice(0, -1);
  return source;
}

const keyOf = (c: Cue): string => `${c.speaker ?? ""}|${(c.speakers ?? []).join(",")}|${c.text}`;

/**
 * Which cues of `full` were already translated by the early pass: the same text and speaker, starting about where
 * the early cue started. Cues near the boundary between the parts may be cut differently once all words are known;
 * those simply are not reused.
 */
export function reuseEarly(full: readonly Cue[], earlySource: readonly Cue[], earlyRaw: readonly Cue[], untilMs: number, toleranceMs = 1500): Map<number, string> {
  const byKey = new Map<string, { start: number; text: string; used: boolean }[]>();
  earlySource.forEach((c, i) => {
    const t = earlyRaw[i];
    if (!t || !isTranslatable(c) || c.end > untilMs || t.text === c.text) return;
    const k = keyOf(c);
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push({ start: c.start, text: t.text, used: false });
  });
  const out = new Map<number, string>();
  for (const c of full) {
    const list = byKey.get(keyOf(c));
    const hit = list?.find((e) => !e.used && Math.abs(e.start - c.start) <= toleranceMs);
    if (hit) {
      hit.used = true;
      out.set(c.id, hit.text);
    }
  }
  return out;
}

export async function translateSpeech(o: TranslateSpeechOptions): Promise<TranslateSpeechResult> {
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  const spoken = (heardLang: string | undefined): string => o.sourceLang ?? heardLang ?? "auto";

  interface EarlyDone {
    source: Cue[];
    raw: Cue[];
    untilMs: number;
    bible: Bible | undefined;
    usage: Usage;
    readyMs: number;
    warnings: string[];
  }
  const startEarly = async (part: HeardPart): Promise<EarlyDone | undefined> => {
    const untilMs = part.untilMs ?? Math.max(0, ...part.words.map((w) => w.end));
    const source = firstPartCues(part.words, { ...o.cue, lang: o.cue?.lang ?? part.language }, untilMs);
    if (source.length === 0 || !source.some(isTranslatable)) return undefined;
    const r = await translateCues(source, {
      ...o.translate,
      sourceLang: spoken(part.language),
      batchSize: o.earlyBatchSize ?? 40,
      postProcess: false,
      ...(o.checkpoint ? { checkpoint: prefixedCheckpoint(o.checkpoint, "early-") } : {}),
      resume: o.resume,
    });
    const done: EarlyDone = { source, raw: r.rawCues, untilMs, bible: r.bible, usage: r.usage, readyMs: now() - t0, warnings: r.warnings };
    o.onEarly?.({
      sourceCues: source,
      cues: o.translate.postProcess === false ? r.rawCues : postProcessCues(r.rawCues, { lang: o.translate.targetLang, ...(o.translate.postProcess ?? {}) }),
      untilMs,
      readyMs: done.readyMs,
      usage: r.usage,
      bible: r.bible,
    });
    return done;
  };

  // the early pass starts the moment the first part is heard, without waiting for the rest
  const earlyP: Promise<{ done?: EarlyDone; error?: string }> = (o.first ?? Promise.resolve(undefined))
    .then(async (part) => (part ? { done: await startEarly(part) } : {}))
    .catch((e: unknown) => {
      if (o.translate.signal?.aborted) throw e;
      return { error: e instanceof Error ? e.message : String(e) };
    });

  const heard = await o.all;
  const allHeardMs = now() - t0;
  const language = heard.language;
  const sourceCues = buildCues(heard.words, { ...o.cue, lang: o.cue?.lang ?? language });
  const early = await earlyP;

  const prefilled = early.done ? reuseEarly(sourceCues, early.done.source, early.done.raw, early.done.untilMs) : new Map<number, string>();
  const translation = await translateCues(sourceCues, {
    ...o.translate,
    sourceLang: spoken(language),
    ...(prefilled.size > 0 ? { prefilled } : {}),
    ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
    resume: o.resume,
    ...(early.done?.bible && o.translate.bible === undefined ? { priorBible: early.done.bible } : {}),
  });

  const usage = sumUsage([translation.usage, early.done?.usage ?? sumUsage([])]);
  return {
    sourceCues,
    translation,
    ...(early.done || early.error
      ? {
          early: {
            readyMs: early.done?.readyMs ?? 0,
            untilMs: early.done?.untilMs ?? 0,
            cues: early.done?.source.length ?? 0,
            reused: prefilled.size,
            usage: early.done?.usage ?? sumUsage([]),
            ...(early.error ? { error: early.error } : {}),
            warnings: early.done?.warnings ?? [],
          },
        }
      : {}),
    ...(language ? { language } : {}),
    usage,
    timings: { ...(early.done ? { earlyReadyMs: early.done.readyMs } : {}), allHeardMs, totalMs: now() - t0 },
  };
}
