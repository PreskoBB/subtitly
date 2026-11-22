#!/usr/bin/env node
/**
 * Dev CLI for the Subtitly core:
 *   subtitly translate <in.srt> --to bg --model <id> [--out file]
 *   subtitly transcribe <media> [--asr-model <id>] [--to bg --model <id>]
 *   subtitly tracks <media>
 *   subtitly convert <in> <out>
 *   subtitly fix <in.srt> [--lang bg] [--out file]
 *
 * It prints step timings and the real cost reported by OpenRouter. The API key
 * comes from --key-file, OPENROUTER_API_KEY or secrets/openrouter-key.txt and
 * is never printed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { OpenRouterTranscriber } from "../asr/openrouter-stt.js";
import { type HeardPart, type TranslateSpeechResult, translateSpeech } from "../film.js";
import { ProviderError } from "../errors.js";
import { decodeSubtitleBytes, parseSubtitles, writeSrt, writeVtt } from "../formats/index.js";
import { resolveLocale, setLocale, t } from "../i18n.js";
import { languageName, normalizeLangCode } from "../lang.js";
import { redactSecrets } from "../openrouter.js";
import { lintCues, postProcessCues } from "../postprocess/index.js";
import { type Bible, parseBible } from "../translate/bible.js";
import { DEFAULT_BATCH_SIZE, buildBatchMessages, isTranslatable, planBatches } from "../translate/batch.js";
import { cueBudgets } from "../translate/budget.js";
import type { SchedulerEvent } from "../translate/scheduler.js";
import { type ChatClient, type ChatRequest, type ChatResponse, type ReasoningEffort, summarizeCalls } from "../translate/chat.js";
import { OpenRouterChatClient } from "../translate/openrouter-chat.js";
import { type TranslateResult, translateCues } from "../translate/pipeline.js";
import type { CallRecord, Cue, Usage, Word } from "../types.js";
import { sumUsage } from "../types.js";
import { formatCount, formatDuration, formatUsd } from "../util/format.js";
import { FIND_HELP, runFindCommand } from "./find-cli.js";
import { findSidecarSubtitles, readSubtitleFile } from "./sidecar.js";
import { FileCheckpoint } from "./checkpoint.js";
import { type StepTiming, transcribeMedia } from "./transcribe.js";
import { listSubtitleTracks } from "./probe.js";
import { type LoadedKey, loadOpenRouterKey } from "./key.js";

const VERSION = "0.1.0";
const DEFAULT_ASR_MODEL = "elevenlabs/scribe-v2";
const DEFAULT_MODEL = "openai/gpt-6-luna";

const HELP = `subtitly ${VERSION} - dev CLI for the Subtitly core

Usage
  subtitly translate <in.srt|in.vtt> [--to bg] [--model ${DEFAULT_MODEL}] [--out file]
  subtitly transcribe <media> [--asr-model ${DEFAULT_ASR_MODEL}] [--to bg --model <id>] [--out file]
  subtitly tracks <media>                      list embedded subtitle tracks and sidecar files
  subtitly convert <in> <out>                  SRT <-> WebVTT (by extension)
  subtitly fix <in.srt> [--lang bg] [--out f]  run the post-processor (line breaks, short-cue timing) on a file
${FIND_HELP}

translate options
  --to <lang>            target language code (required)
  --from <lang>          source language code (default: auto)
  --model <id>           OpenRouter model for the batches (default ${DEFAULT_MODEL})
  --bible-model <id>     model for the bible pass (default: --model)
  --out <file>           output file (.srt or .vtt). Default: <name>.<to>.srt next to the input
  --batch-size <n>       cues per batch (default 120)      --context <n>   context cues each side (default 10)
  --concurrency <n>      parallel calls to START with (default 6): a rate limit (429) halves it, waits as the provider
                         asks, and it creeps back up; a 429 never fails the run
  --max-concurrency <n>  most parallel calls it may grow to (default 16)    --rpm <n>   requests a minute the account allows, if known
  --retries <n>          retries for an invalid reply (default 2)
  --reasoning <level>    none|minimal|low|medium|high|xhigh|off (default minimal; off sends nothing)
  --bible-reasoning <l>  thinking for the story notes (default low)
  --temperature <x>      sampling temperature (default 0.3)
  --prompt-version <n>   1 = original prompt (default), 2 = adds idiom/address/pun/name/slur/song/script rules, 3 = v2 without test-clip examples + stronger swear rule
  --review               second call per batch that fixes real errors (returns only the changed lines)
  --review-model <id>    model for the review pass (default: --model)    --review-reasoning <level>   (default: --reasoning)
  --no-clean-source      keep "NAME:" speaker labels in the source cues (default: they are removed before translating)
  --no-budgets           do not give every cue a character budget (duration x --max-cps) or ask for condensed wording
  --no-shorten           do not ask again for lines that came back more than 30% over their budget
  --checkpoint-dir <d>   where finished work is saved (story notes, every finished batch); default next to --out
  --resume               use what the checkpoint folder already holds: a crashed or stopped run continues without paying again
  --max-cost <usd>       stop before a call when this much has been spent (finished batches stay saved)
  --no-bible             skip the bible pass              --bible <file.json>   reuse a saved bible
  --save-bible <file>    write the bible JSON             --no-postprocess      write the raw model output
  --max-chars <n> --max-lines <n> --max-cps <n>    style budget for the post-processor (42 / 2 / 17)
  --dry-run              plan batches and estimate size, call nothing   (--show-prompt prints the first batch prompt)
  --report <file.json>   write a machine-readable run report

transcribe options
  --asr-model <id>       OpenRouter speech model (default ${DEFAULT_ASR_MODEL})
  --language <code>      spoken language (default: auto-detect)
  --no-diarize           do not ask for speaker labels
  --keyterms a,b,c       names/terms to help recognition
  --audio-track <n>      audio stream number (default 0)
  --bitrate <kbps>       Opus bitrate (default 24)
  --first-chunk <sec>    first chunk length (default 300)   --max-chunk <sec>   later chunk cap (default 1800, chunks run in parallel)
  --asr-concurrency <n>  parallel ASR requests (default 4)  --transport multipart|json   (default multipart)
  --workdir <dir>        where the temporary audio goes (default $SUBTITLY_WORK_DIR or ./.subtitly-work)
  --keep-work            keep the encoded audio
  --no-fast-start        decode the whole file before the first ASR request (default: send the first chunk right away)
  --no-early             do not translate the first minutes while the rest is still being heard
  --words-json <file>    save the timed words        --from-words <file>   skip ASR, use saved words (no cost)
  plus every translate option when --to is given

common
  --key-file <file>      file holding the OpenRouter key (else OPENROUTER_API_KEY, else secrets/openrouter-key.txt)
  --base-url <url>       API base URL (default https://openrouter.ai/api/v1)
  --ui-lang en|bg        language of the CLI messages
  -h, --help   -v, --version
`;

class UsageError extends Error {}

function num(v: string | undefined, name: string, fallback?: number): number | undefined {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} expects a number, got "${v}"`);
  return n;
}

const log = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};

/** "foo.en.srt" -> "foo"; "foo.srt" -> "foo". Strips one trailing language token. */
function stemWithoutLang(path: string): string {
  const dir = dirname(path);
  let name = basename(path, extname(path));
  const dot = name.lastIndexOf(".");
  if (dot > 0 && normalizeLangCode(name.slice(dot + 1))) name = name.slice(0, dot);
  return join(dir, name);
}

async function writeCues(path: string, cues: Cue[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const text = extname(path).toLowerCase() === ".vtt" ? writeVtt(cues) : writeSrt(cues);
  await writeFile(path, text, "utf8");
}

async function readCuesFile(path: string): Promise<Cue[]> {
  const ext = extname(path).toLowerCase();
  if (ext === ".srt" || ext === ".vtt") {
    const b = await readFile(path);
    return parseSubtitles(decodeSubtitleBytes(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)), path);
  }
  return readSubtitleFile(path);
}

async function requireKey(values: { "key-file"?: string }, dryRun = false): Promise<LoadedKey | undefined> {
  const k = await loadOpenRouterKey({ keyFile: values["key-file"] });
  if (!k && !dryRun) throw new UsageError(t("error.noKey") + " (set OPENROUTER_API_KEY, pass --key-file, or put the key in secrets/openrouter-key.txt)");
  return k;
}

// ---------------------------------------------------------------------------
// reporting

interface Row {
  step: string;
  wallMs?: number;
  calls?: number;
  usage?: Usage;
  note?: string;
}

function printRows(rows: Row[], total: { wallMs: number; usage: Usage }): void {
  const head = ["step", "wall", "calls", "tokens in / out", "cost"];
  const cells: string[][] = rows.map((r) => [
    r.step,
    r.wallMs !== undefined ? formatDuration(r.wallMs) : "",
    r.calls !== undefined ? String(r.calls) : "",
    r.usage && (r.usage.promptTokens || r.usage.completionTokens) ? `${formatCount(r.usage.promptTokens)} / ${formatCount(r.usage.completionTokens)}` : "",
    r.usage ? formatUsd(r.usage.costUsd) : "",
  ]);
  cells.push([
    t("cli.total"),
    formatDuration(total.wallMs),
    "",
    `${formatCount(total.usage.promptTokens)} / ${formatCount(total.usage.completionTokens)}`,
    formatUsd(total.usage.costUsd),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...cells.map((c) => (c[i] as string).length)));
  const fmt = (c: string[]): string => `  ${c.map((x, i) => x.padEnd(widths[i] as number)).join("  ")}`.trimEnd();
  log(fmt(head));
  for (const c of cells) log(fmt(c));
  for (const r of rows) if (r.note) log(`  ${r.step}: ${r.note}`);
}

function costNote(usage: Usage): string | undefined {
  return usage.costUsd === undefined ? "the provider did not report a cost" : undefined;
}

// ---------------------------------------------------------------------------
// translate

const TRANSLATE_OPTS = {
  to: { type: "string" },
  from: { type: "string" },
  model: { type: "string" },
  "bible-model": { type: "string" },
  out: { type: "string" },
  "batch-size": { type: "string" },
  context: { type: "string" },
  concurrency: { type: "string" },
  "max-concurrency": { type: "string" },
  rpm: { type: "string" },
  retries: { type: "string" },
  reasoning: { type: "string" },
  "bible-reasoning": { type: "string" },
  temperature: { type: "string" },
  "prompt-version": { type: "string" },
  review: { type: "boolean" },
  "review-model": { type: "string" },
  "review-reasoning": { type: "string" },
  "no-bible": { type: "boolean" },
  "no-clean-source": { type: "boolean" },
  "no-budgets": { type: "boolean" },
  "no-shorten": { type: "boolean" },
  "no-early": { type: "boolean" },
  bible: { type: "string" },
  "save-bible": { type: "string" },
  "no-postprocess": { type: "boolean" },
  "max-chars": { type: "string" },
  "max-lines": { type: "string" },
  "max-cps": { type: "string" },
  "checkpoint-dir": { type: "string" },
  resume: { type: "boolean" },
  "max-cost": { type: "string" },
  "dry-run": { type: "boolean" },
  "show-prompt": { type: "boolean" },
  report: { type: "string" },
  "key-file": { type: "string" },
  "base-url": { type: "string" },
  "ui-lang": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

type TranslateValues = Record<keyof typeof TRANSLATE_OPTS, string | boolean | undefined>;

function reasoningOf(v: string | undefined, name = "reasoning"): ReasoningEffort | null | undefined {
  if (v === undefined) return undefined;
  if (v === "off") return null;
  if (["none", "minimal", "low", "medium", "high", "xhigh"].includes(v)) return v as ReasoningEffort;
  throw new UsageError(`--${name} must be none|minimal|low|medium|high|xhigh|off, got "${v}"`);
}

function promptVersionOf(v: string | undefined): 1 | 2 | 3 | undefined {
  if (v === undefined) return undefined;
  if (v === "1" || v === "2" || v === "3") return Number(v) as 1 | 2 | 3;
  throw new UsageError(`--prompt-version must be 1, 2 or 3, got "${v}"`);
}

/** Stops the run before a call when the money already spent has reached the limit (the checkpoints keep what was paid for). */
class CostGuardClient implements ChatClient {
  spent = 0;
  constructor(
    private readonly inner: ChatClient,
    readonly limitUsd: number,
  ) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (this.spent >= this.limitUsd) throw new ProviderError(`cost limit reached: $${this.spent.toFixed(4)} spent of the $${this.limitUsd} given with --max-cost`, { retryable: false });
    const res = await this.inner.chat(req);
    this.spent += res.usage.costUsd ?? 0;
    return res;
  }
}

interface TranslateRun {
  values: Partial<Record<keyof typeof TRANSLATE_OPTS, string | boolean>>;
  title: string;
  /** default output path when --out is not given */
  defaultOut: string;
  /** Source-side steps already run (ASR), for the report. */
  priorRows?: Row[];
  priorUsage?: Usage;
  priorWallMs?: number;
  reportExtra?: Record<string, unknown>;
  /** Folder for this run's checkpoints (story notes, finished batches). */
  checkpointDir: string;
}

/** Everything the translation needs from the command line, shared by "translate" and "transcribe --to". */
async function translateConfig(r: TranslateRun, client: ChatClient, model: string, to: string, from: string) {
  const v = r.values;
  let bible: Bible | false | undefined;
  if (v["no-bible"]) bible = false;
  else if (v.bible) bible = parseBible(await readFile(v.bible as string, "utf8"));
  const style = {
    maxChars: num(v["max-chars"] as string | undefined, "max-chars"),
    maxLines: num(v["max-lines"] as string | undefined, "max-lines"),
    maxCps: num(v["max-cps"] as string | undefined, "max-cps"),
  };
  const opts = {
    client,
    model,
    bibleModel: v["bible-model"] as string | undefined,
    targetLang: to,
    sourceLang: from,
    bible,
    title: r.title,
    batchSize: num(v["batch-size"] as string | undefined, "batch-size"),
    contextSize: num(v.context as string | undefined, "context"),
    concurrency: num(v.concurrency as string | undefined, "concurrency"),
    maxConcurrency: num(v["max-concurrency"] as string | undefined, "max-concurrency"),
    rpm: num(v.rpm as string | undefined, "rpm"),
    maxRetries: num(v.retries as string | undefined, "retries"),
    temperature: num(v.temperature as string | undefined, "temperature"),
    reasoningEffort: reasoningOf(v.reasoning as string | undefined),
    bibleReasoningEffort: reasoningOf(v["bible-reasoning"] as string | undefined, "bible-reasoning"),
    promptVersion: promptVersionOf(v["prompt-version"] as string | undefined),
    cleanSource: v["no-clean-source"] ? false : undefined,
    budgets: v["no-budgets"] ? false : undefined,
    shorten: v["no-shorten"] ? false : undefined,
    review: v.review === true,
    reviewModel: v["review-model"] as string | undefined,
    reviewReasoningEffort: reasoningOf(v["review-reasoning"] as string | undefined, "review-reasoning"),
    postProcess: v["no-postprocess"] ? (false as const) : { ...style },
    onScheduler: (e: SchedulerEvent) => {
      if (e.type === "rate-limited") log(`  rate limit: waiting ${(e.waitMs / 1000).toFixed(1)} s${e.retryAfter ? " (as the provider asked)" : ""}, ${e.parallel} call(s) in parallel from now on${e.rpm ? `, ${e.rpm} requests a minute` : ""}`);
    },
    onProgress: (p: { stage: string; done: number; total: number }) => {
      if (p.stage === "translate" && p.total > 0 && (p.done === p.total || p.done % 5 === 0)) log(`  batches ${p.done}/${p.total}`);
      if (p.stage === "bible" && p.done === 0) log("  reading the story (bible)...");
    },
  };
  return { opts, style };
}

function translateRows(res: TranslateResult, earlyUsage?: Usage, earlyReadyMs?: number): Row[] {
  const groups = summarizeCalls(res.calls);
  const rows: Row[] = [];
  const bible = groups.get("bible");
  if (earlyReadyMs !== undefined && earlyUsage) rows.push({ step: "first minutes (notes + translation)", wallMs: earlyReadyMs, usage: earlyUsage });
  if (bible) rows.push({ step: "bible", wallMs: res.timings.bibleMs, calls: bible.calls, usage: bible.usage, note: res.resumed.bible ? "taken from the checkpoint" : undefined });
  const batch = groups.get("batch");
  const review = groups.get("review");
  const shorten = groups.get("shorten");
  if (batch || res.resumed.batches > 0) {
    const retries = (batch?.calls ?? 0) - (res.batches - res.resumed.batches);
    rows.push({
      step: `translate (${res.batches} batches)`,
      wallMs: res.timings.translateMs,
      calls: batch?.calls ?? 0,
      usage: batch?.usage,
      note: [retries > 0 ? `${retries} extra call(s) from retries/splits` : "", res.resumed.batches > 0 ? `${res.resumed.batches} batch(es) taken from the checkpoint` : ""].filter(Boolean).join("; ") || undefined,
    });
  }
  if (shorten) rows.push({ step: "shorten", calls: shorten.calls, usage: shorten.usage, note: `${res.shortened.over} line(s) over budget, ${res.shortened.improved} came back shorter` });
  if (review) rows.push({ step: "review", calls: review.calls, usage: review.usage, note: `${res.review?.changed.length ?? 0} line(s) changed` });
  return rows;
}

function printScheduler(res: TranslateResult): void {
  const s = res.scheduler;
  if (!s) return;
  log(`  calls in parallel: started with ${s.startParallel}, at most ${s.peakRunning} at once, lowest limit ${s.lowestLimit}, ends at ${s.limit}; ${s.rateLimited} rate limit(s) waited out (${(s.pausedMs / 1000).toFixed(1)} s paused)${s.rpm ? `; ${s.rpm} requests a minute${s.rpmLearned ? " (learned from the provider)" : ""}` : ""}`);
}

async function finishTranslate(r: TranslateRun, res: TranslateResult, ctx: { model: string; to: string; from: string; sourceCount: number; style: { maxChars?: number; maxLines?: number; maxCps?: number }; early?: TranslateSpeechResult["early"]; earlyUsage?: Usage; extraUsage?: Usage }): Promise<void> {
  const v = r.values;
  if (v["save-bible"] && res.bible) await writeFile(v["save-bible"] as string, JSON.stringify(res.bible, null, 2), "utf8");
  const out = (v.out as string | undefined) ?? r.defaultOut;
  await writeCues(resolve(out), res.cues);

  const rows: Row[] = [...(r.priorRows ?? []), ...translateRows(res, ctx.early?.usage, ctx.early?.readyMs)];
  const total = {
    wallMs: (r.priorWallMs ?? 0) + res.timings.totalMs,
    usage: sumUsage([r.priorUsage ?? sumUsage([]), res.usage, ctx.extraUsage ?? sumUsage([])]),
  };
  log();
  printRows(rows, total);
  printScheduler(res);
  const note = costNote(total.usage);
  if (note) log(`  note: ${note}`);
  for (const w of res.warnings) log(`  WARNING: ${w}`);
  const issues = lintCues(res.cues, { ...ctx.style });
  log(`\n${t("cli.wrote", { path: resolve(out) })} (${res.cues.length} cues, ${issues.length} style issue(s))`);
  if (issues.length) {
    const byKind = new Map<string, number>();
    for (const i of issues) byKind.set(i.kind, (byKind.get(i.kind) ?? 0) + 1);
    log(`  issues: ${[...byKind].map(([k, n]) => `${k} x${n}`).join(", ")}`);
  }

  if (v.report) {
    const report = {
      version: VERSION,
      input: r.title,
      output: resolve(out),
      to: ctx.to,
      from: ctx.from,
      model: ctx.model,
      promptVersion: promptVersionOf(v["prompt-version"] as string | undefined) ?? 1,
      reasoning: (v.reasoning as string | undefined) ?? "minimal",
      sourceCleaned: res.sourceCleaned,
      review: res.review ? { model: res.review.model, changed: res.review.changed } : undefined,
      usageByStep: Object.fromEntries([...summarizeCalls(res.calls)].map(([k, g]) => [k, { calls: g.calls, ms: g.ms, usage: g.usage }])),
      cues: res.cues.length,
      translatableCues: res.cues.filter(isTranslatable).length,
      batches: res.batches,
      timings: res.timings,
      usage: total.usage,
      scheduler: res.scheduler,
      resumed: res.resumed,
      shortened: res.shortened,
      early: ctx.early,
      calls: [...res.calls, ...((r.reportExtra?.asrCalls as CallRecord[] | undefined) ?? [])],
      lint: issues,
      warnings: res.warnings,
      bible: res.bible,
      ...Object.fromEntries(Object.entries(r.reportExtra ?? {}).filter(([k]) => k !== "asrCalls")),
    };
    await mkdir(dirname(resolve(v.report as string)), { recursive: true });
    await writeFile(v.report as string, JSON.stringify(report, null, 2), "utf8");
    log(`  report: ${resolve(v.report as string)}`);
  }
}

async function makeClient(v: TranslateRun["values"]): Promise<{ client: ChatClient; key: LoadedKey | undefined; guard?: CostGuardClient }> {
  let key: LoadedKey | undefined;
  let client: ChatClient;
  // OpenRouter, with the person's own key: the only AI provider
  key = await requireKey(v as { "key-file"?: string });
  client = new OpenRouterChatClient({ apiKey: (key as LoadedKey).key, baseUrl: v["base-url"] as string | undefined });
  const limit = num(v["max-cost"] as string | undefined, "max-cost");
  if (limit !== undefined) {
    const guard = new CostGuardClient(client, limit);
    return { client: guard, key, guard };
  }
  return { client, key };
}

/** Where this run keeps its checkpoints: --checkpoint-dir, else next to the output file. */
function checkpointDirFor(values: { "checkpoint-dir"?: string; out?: string }, defaultOut: string): string {
  if (values["checkpoint-dir"]) return resolve(values["checkpoint-dir"]);
  const out = resolve(values.out ?? defaultOut);
  return join(dirname(out), ".subtitly-work", `${basename(out, extname(out))}.checkpoint`);
}

async function runTranslate(r: TranslateRun & { cues: Cue[] }): Promise<void> {
  const v = r.values;
  const to = v.to as string | undefined;
  if (!to) throw new UsageError("--to <language code> is required: the target language is never assumed");
  const model = (v.model as string | undefined) ?? DEFAULT_MODEL;
  const from = (v.from as string | undefined) ?? "auto";
  const batchSize = num(v["batch-size"] as string | undefined, "batch-size", DEFAULT_BATCH_SIZE) as number;
  const contextSize = num(v.context as string | undefined, "context", 10) as number;

  const translatable = r.cues.filter(isTranslatable).length;
  if (v["dry-run"]) {
    const batches = planBatches(r.cues, { batchSize, contextSize });
    log(`Dry run: ${r.cues.length} cues (${translatable} translatable), ${batches.length} batches of about ${batchSize}, context ${contextSize} each side.`);
    const chars = batches.map((b) => b.cues.reduce((n, c) => n + c.text.length, 0));
    log(`Source text: ${formatCount(chars.reduce((a, b) => a + b, 0))} characters (about ${formatCount(Math.round(chars.reduce((a, b) => a + b, 0) / 4))} tokens per pass).`);
    log(`Calls: ${v["no-bible"] ? 0 : 1} bible + ${batches.length} batch, starting with ${v.concurrency ?? 6} at a time.`);
    if (v["show-prompt"] && batches[0]) {
      const budgets = v["no-budgets"] ? undefined : cueBudgets(r.cues, { maxCps: num(v["max-cps"] as string | undefined, "max-cps") });
      const msgs = buildBatchMessages(batches[0], { targetLang: to, sourceLang: from, promptVersion: promptVersionOf(v["prompt-version"] as string | undefined), ...(budgets ? { budgets } : {}) });
      for (const m of msgs) log(`\n--- ${m.role} ---\n${m.content}`);
    }
    return;
  }

  const { client, key, guard } = await makeClient(v);
  const { opts, style } = await translateConfig(r, client, model, to, from);
  const store = new FileCheckpoint(r.checkpointDir);
  const resume = v.resume === true;
  if (resume) {
    const have = await store.list();
    log(have.length ? `Resuming: ${have.length} saved record(s) in ${r.checkpointDir}` : `Resume asked for, but nothing is saved yet in ${r.checkpointDir}`);
  }
  log(`${t("cli.translating", { n: translatable, lang: languageName(to) })} with ${model} (${key?.source})`);
  const res = await translateCues(r.cues, { ...opts, checkpoint: store, resume });
  if (guard) log(`  spent $${guard.spent.toFixed(4)} of the $${guard.limitUsd} limit`);
  await finishTranslate(r, res, { model, to, from, sourceCount: r.cues.length, style });
}

async function cmdTranslate(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: TRANSLATE_OPTS });
  if (values.help) return void log(HELP);
  const input = positionals[0];
  if (!input) throw new UsageError("translate needs an input file: subtitly translate <in.srt> --to bg --model <id>");
  const cues = await readCuesFile(input);
  if (cues.length === 0) throw new UsageError(`No cues found in ${input}`);
  const to = values.to;
  if (!to) throw new UsageError("--to <language code> is required: the target language is never assumed");
  const defaultOut = `${stemWithoutLang(input)}.${to}.srt`;
  await runTranslate({
    cues,
    values: values as Partial<TranslateValues> as TranslateRun["values"],
    title: basename(input),
    defaultOut,
    checkpointDir: checkpointDirFor(values, defaultOut),
  });
}

// ---------------------------------------------------------------------------
// transcribe

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function cmdTranscribe(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...TRANSLATE_OPTS,
      "asr-model": { type: "string" },
      language: { type: "string" },
      "no-diarize": { type: "boolean" },
      keyterms: { type: "string" },
      "audio-track": { type: "string" },
      bitrate: { type: "string" },
      "first-chunk": { type: "string" },
      "max-chunk": { type: "string" },
      "asr-concurrency": { type: "string" },
      transport: { type: "string" },
      workdir: { type: "string" },
      "keep-work": { type: "boolean" },
      "no-fast-start": { type: "boolean" },
      "words-json": { type: "string" },
      "from-words": { type: "string" },
    },
  });
  if (values.help) return void log(HELP);
  const media = positionals[0];
  if (!media) throw new UsageError("transcribe needs a media file: subtitly transcribe <media> [--to bg --model <id>]");
  const translating = values.to !== undefined;
  const asrModel = values["asr-model"] ?? DEFAULT_ASR_MODEL;
  const transport = values.transport ?? "multipart";
  if (transport !== "multipart" && transport !== "json") throw new UsageError("--transport must be multipart or json");

  const wallStart = Date.now();
  const rows: Row[] = [];
  const stem = stemWithoutLang(resolve(media));
  const defaultOut = `${stem}.${values.to}.srt`;
  const checkpointDir = checkpointDirFor(values, defaultOut);
  const first = deferred<HeardPart | undefined>();
  const all = deferred<HeardPart>();
  let asrUsage: Usage = sumUsage([]);
  let asrCalls: CallRecord[] = [];
  let asrReport: Record<string, unknown> = {};
  let asrStartedAt = Date.now();
  const printStep = (s: StepTiming): void => log(`  ${s.name.padEnd(10)} ${formatDuration(s.ms).padStart(9)}  ${s.detail ?? ""}${s.costUsd !== undefined ? `  ${formatUsd(s.costUsd)}` : ""}`);

  // 1. hear the film (or take the words from an earlier run)
  const hearing = (async (): Promise<void> => {
    try {
      if (values["from-words"]) {
        const saved = JSON.parse(await readFile(values["from-words"], "utf8")) as { words: Word[]; language?: string };
        const language = values.language ?? saved.language;
        log(`Loaded ${saved.words.length} words from ${values["from-words"]} (no ASR call)`);
        // the first part is what the first audio chunk would have returned: the words labelled c0:, else the first five minutes
        const firstWords = saved.words.some((w) => w.speaker?.startsWith("c0:")) ? saved.words.filter((w) => w.speaker?.startsWith("c0:")) : saved.words.filter((w) => w.end < 300_000);
        first.resolve(values["no-early"] || firstWords.length === 0 || firstWords.length === saved.words.length ? undefined : { words: firstWords, ...(language ? { language } : {}), untilMs: Math.max(...firstWords.map((w) => w.end)) });
        all.resolve({ words: saved.words, ...(language ? { language } : {}) });
        asrReport = { fromWords: values["from-words"] };
        return;
      }
      const key = await requireKey(values);
      const transcriber = new OpenRouterTranscriber({ apiKey: (key as LoadedKey).key, baseUrl: values["base-url"], transport });
      const workDir = resolve(values.workdir ?? process.env.SUBTITLY_WORK_DIR ?? join(process.cwd(), ".subtitly-work"));
      log(t("step.transcribing"));
      log(`  media: ${resolve(media)}`);
      log(`  model: ${asrModel}, key from ${key?.source}, work dir ${workDir}`);
      asrStartedAt = Date.now();
      const r = await transcribeMedia({
        mediaPath: resolve(media),
        transcriber,
        asrModel,
        language: values.language,
        diarize: !values["no-diarize"],
        keyterms: values.keyterms?.split(",").map((s) => s.trim()).filter(Boolean),
        workDir,
        bitrateKbps: num(values.bitrate, "bitrate"),
        audioStream: num(values["audio-track"], "audio-track"),
        firstChunkSec: num(values["first-chunk"], "first-chunk"),
        maxChunkSec: num(values["max-chunk"], "max-chunk"),
        concurrency: num(values["asr-concurrency"], "asr-concurrency"),
        keepWork: values["keep-work"],
        fastStart: !values["no-fast-start"],
        onStep: printStep,
        onChunk: (c) => {
          log(`  chunk ${c.chunk.index + 1}/${c.total} done (${c.words.length} words, starts at ${formatDuration(c.chunk.startSec * 1000)})`);
          if (c.chunk.index === 0 && c.total >= 2 && translating && !values["no-early"]) first.resolve({ words: c.words, ...(c.language ? { language: c.language } : {}), untilMs: c.chunk.endSec * 1000 });
        },
      });
      first.resolve(undefined); // no-op when the first part was already handed over
      const language = values.language ?? r.language;
      asrUsage = r.usage;
      asrCalls = r.calls;
      const asrStep = r.steps.find((s) => s.name === "asr");
      rows.push({ step: "audio", wallMs: r.steps.find((s) => s.name === "audio")?.ms });
      const rest = r.steps.find((s) => s.name === "audio-rest");
      if (rest) rows.push({ step: "audio (rest, in parallel)", wallMs: rest.ms });
      log(`  first chunk ready after ${formatDuration(r.timeToFirstChunkMs)} (${r.fastStart ? "fast start" : "whole file decoded first"}); ${r.chunks.length} chunk(s): ${r.chunks.map((c) => `${Math.round(c.durationSec)} s`).join(", ")}`);
      rows.push({ step: `asr (${r.chunks.length} chunk${r.chunks.length === 1 ? "" : "s"})`, wallMs: asrStep?.ms, calls: r.calls.length, usage: r.usage });
      asrReport = { asrModel, asrChunks: r.chunks.map((c) => ({ startSec: c.startSec, durationSec: c.durationSec, estBytes: c.estBytes })), timeToFirstChunkMs: r.timeToFirstChunkMs, asrWallMs: asrStep?.ms, asrSteps: r.steps };
      if (values["words-json"]) {
        await writeFile(values["words-json"], JSON.stringify({ model: asrModel, language, durationSec: r.durationSec, words: r.words }, null, 2), "utf8");
        log(`  words: ${resolve(values["words-json"])}`);
      }
      all.resolve({ words: r.words, ...(language ? { language } : {}) });
    } catch (e) {
      first.resolve(undefined);
      all.reject(e);
    }
  })();

  const writeSource = async (cues: Cue[], language: string | undefined): Promise<string> => {
    const srcLang = language ?? "und";
    const srcPath = translating ? `${stem}.${srcLang}.srt` : (values.out ?? `${stem}.${srcLang}.srt`);
    await writeCues(srcPath, cues);
    log(`${t("cli.wrote", { path: srcPath })} (${cues.length} cues, language ${srcLang})`);
    return srcPath;
  };

  if (!translating) {
    const heard = await all.promise;
    await hearing;
    const { buildCues } = await import("../cues/builder.js");
    const cues = buildCues(heard.words, { lang: heard.language });
    await writeSource(cues, heard.language);
    log();
    rows.push({ step: "cues" });
    printRows(rows, { wallMs: Date.now() - wallStart, usage: asrUsage });
    const note = costNote(asrUsage);
    if (note) log(`  note: ${note}`);
    return;
  }

  // 2. translate, starting on the first minutes while the rest is still being heard
  const to = values.to as string;
  const model = values.model ?? DEFAULT_MODEL;
  const { client, key, guard } = await makeClient(values as TranslateRun["values"]);
  const run: TranslateRun = {
    values: values as Partial<TranslateValues> as TranslateRun["values"],
    title: basename(media),
    defaultOut,
    checkpointDir,
    priorRows: rows,
    priorUsage: asrUsage,
    priorWallMs: 0,
    reportExtra: {},
  };
  const from = values.from ?? values.language ?? "auto";
  const { opts, style } = await translateConfig(run, client, model, to, from);
  const store = new FileCheckpoint(checkpointDir);
  const resume = values.resume === true;
  if (resume) {
    const have = await store.list();
    log(have.length ? `Resuming: ${have.length} saved record(s) in ${checkpointDir}` : `Resume asked for, but nothing is saved yet in ${checkpointDir}`);
  }
  const { sourceLang: _ignored, ...translateOnly } = opts;
  void _ignored;
  const tStart = Date.now();
  log(`Translating into ${languageName(to)} with ${model} (${key?.source}), the first minutes as soon as they are heard`);
  const sp = await translateSpeech({
    first: first.promise,
    all: all.promise,
    sourceLang: values.from,
    translate: { ...translateOnly },
    checkpoint: store,
    resume,
    onEarly: (e) => {
      log(`  FIRST MINUTES READY after ${formatDuration(e.readyMs)}: ${e.sourceCues.length} cues up to ${formatDuration(e.untilMs)} translated (${formatUsd(e.usage.costUsd)})`);
      void writeCues(join(checkpointDir, "first-minutes.srt"), e.cues).catch(() => undefined);
    },
  });
  await hearing;
  if (guard) log(`  spent $${guard.spent.toFixed(4)} of the $${guard.limitUsd} limit`);
  const srcPath = await writeSource(sp.sourceCues, sp.language);
  const asrWall = Date.now() - asrStartedAt;
  run.priorWallMs = Math.max(0, Date.now() - wallStart - sp.translation.timings.totalMs);
  run.priorUsage = asrUsage;
  run.reportExtra = {
    ...asrReport,
    asrCalls,
    sourceLanguage: sp.language ?? "und",
    sourceSrt: srcPath,
    wallMs: Date.now() - wallStart,
    hearingWallMs: asrWall,
    timeToFirstLinesMs: sp.early ? sp.early.readyMs : undefined,
    timeAllHeardMs: sp.timings.allHeardMs,
    translateStartedAtMs: tStart - wallStart,
  };
  await finishTranslate(run, sp.translation, { model, to, from, sourceCount: sp.sourceCues.length, style, early: sp.early, extraUsage: sp.early?.usage });
  if (sp.early) log(`  first Bulgarian lines: ${formatDuration(sp.early.readyMs)} after the words of the first part were there (${sp.early.cues} cues, ${sp.early.reused} reused for the final file)${sp.early.error ? ` ERROR: ${sp.early.error}` : ""}`);
}

// ---------------------------------------------------------------------------
// tracks / convert / fix

async function cmdTracks(args: string[]): Promise<void> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const media = positionals[0];
  if (!media) throw new UsageError("tracks needs a media file");
  const tracks = await listSubtitleTracks(resolve(media));
  log(`Embedded subtitle tracks in ${media}: ${tracks.length}`);
  for (const tr of tracks) {
    log(`  #${tr.subIndex} (stream ${tr.index})  ${tr.codec.padEnd(10)} ${(tr.lang ?? "und").padEnd(4)} ${tr.textBased ? "text  " : "bitmap"} ${tr.forced ? "forced " : ""}${tr.hearingImpaired ? "sdh " : ""}${tr.isDefault ? "default " : ""}${tr.title ?? ""}`.trimEnd());
  }
  const side = await findSidecarSubtitles(resolve(media));
  log(`Sidecar files: ${side.length}`);
  for (const s of side) log(`  ${s.lang ?? "und"}  ${s.forced ? "forced " : ""}${s.sdh ? "sdh " : ""}${s.path}`);
}

async function cmdConvert(args: string[]): Promise<void> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const [input, output] = positionals;
  if (!input || !output) throw new UsageError("convert needs <in> <out>");
  const cues = await readCuesFile(input);
  await writeCues(resolve(output), cues);
  log(t("cli.wrote", { path: resolve(output) }) + ` (${cues.length} cues)`);
}

async function cmdFix(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { lang: { type: "string" }, out: { type: "string" }, "max-chars": { type: "string" }, "max-lines": { type: "string" }, "max-cps": { type: "string" } },
  });
  const input = positionals[0];
  if (!input) throw new UsageError("fix needs an input file");
  const cues = await readCuesFile(input);
  const lang = values.lang ?? normalizeLangCode(basename(input, extname(input)).split(".").pop());
  const opts = { lang, maxChars: num(values["max-chars"], "max-chars"), maxLines: num(values["max-lines"], "max-lines"), maxCps: num(values["max-cps"], "max-cps") };
  const before = lintCues(cues, opts).length;
  const fixed = postProcessCues(cues, opts);
  const after = lintCues(fixed, opts).length;
  const out = values.out ?? `${dirname(input)}/${basename(input, extname(input))}.fixed${extname(input) || ".srt"}`;
  await writeCues(resolve(out), fixed);
  log(`${t("cli.wrote", { path: resolve(out) })} (${fixed.length} cues; style issues ${before} -> ${after})`);
}

// ---------------------------------------------------------------------------

async function main(rawArgv: string[]): Promise<number> {
  // --ui-lang is global: take it out before the sub-command parsers (which reject unknown options) see it
  const argv = [...rawArgv];
  const uiIdx = argv.indexOf("--ui-lang");
  if (uiIdx !== -1) {
    const [, value] = argv.splice(uiIdx, 2);
    setLocale(resolveLocale(value));
  } else {
    setLocale(resolveLocale(process.env.SUBTITLY_LANG));
  }
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      log(HELP);
      return 0;
    case "--version":
    case "-v":
    case "version":
      log(VERSION);
      return 0;
    case "translate":
      await cmdTranslate(rest);
      return 0;
    case "transcribe":
      await cmdTranscribe(rest);
      return 0;
    case "tracks":
      await cmdTracks(rest);
      return 0;
    case "convert":
      await cmdConvert(rest);
      return 0;
    case "fix":
      await cmdFix(rest);
      return 0;
    case "find":
      await runFindCommand(rest, { log, usage: (m) => new UsageError(m) });
      return 0;
    default:
      throw new UsageError(`Unknown command "${cmd}". Run "subtitly --help".`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`error: ${redactSecrets(msg)}\n`);
    if (err instanceof UsageError) process.stderr.write('Run "subtitly --help" for usage.\n');
    process.exitCode = err instanceof UsageError ? 2 : 1;
  },
);
