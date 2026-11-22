/**
 * Files shared with the VLC scripts (packages/vlc). VLC's Lua has no JSON, no timers and a console flash on every
 * process it starts, so the helper writes plain files the interface script re-reads every couple of seconds:
 *
 *   <home>\vlc\status.tsv   one line per recent file job:
 *                           id TAB state TAB percent TAB finishedAtSeconds TAB videoUri TAB subtitleUri TAB label
 *   <home>\vlc\labels.txt   key=value lines with the menu/dialog texts in the interface language
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stringTable, ht } from "./i18n.js";
import type { Locale } from "./i18n.js";
import type { Job, JobManager, StepId } from "./jobs.js";

/**
 * The key the VLC interface script listens for while a film plays. A function key on purpose: VLC 3 uses F1-F8 for
 * bookmarks and F11 for full screen but leaves F9 free, the Alt+letter keys are Qt menu accelerators (Alt+S opens
 * Tools), and a letter key breaks on a Cyrillic or other non-Latin keyboard layout, while F9 is the same on all of them.
 */
export const VLC_HOTKEY = "F9";

const WEIGHTS: Record<StepId, number> = { find: 0.05, search: 0.05, read: 0.3, translate: 0.55, save: 0.05 };

/** Rough 0..100 for the VLC status line: finished or skipped steps count fully, the active one by its progress. */
export function overallPercent(job: Job): number {
  if (job.state === "done") return 100;
  let p = 0;
  for (const s of job.steps) {
    if (s.state === "done" || s.state === "skipped") p += WEIGHTS[s.id];
    else if (s.state === "active") p += WEIGHTS[s.id] * (s.progress ?? 0.1);
  }
  return Math.max(0, Math.min(99, Math.round(p * 100)));
}

const clean = (s: string): string => s.replace(/[\t\r\n]+/g, " ").trim();

export function jobLabel(job: Job, locale: Locale): string {
  if (job.state === "done") return ht("vlc.loaded", undefined, locale);
  // a paid step waiting for the person's yes is a question in the Subtitly window, not a failure
  if (job.state === "error" && job.error?.code === "confirmPaid") return ht("offer.needsOk", undefined, locale);
  if (job.state === "error") {
    return ht("vlc.failed", { why: ht(`error.${job.error?.code ?? "generic"}.title`, undefined, locale) }, locale);
  }
  const active = job.steps.find((s) => s.state === "active");
  const name = active ? ht(`step.${active.id}`, undefined, locale) : ht("state.queued", undefined, locale);
  return `${name} ${overallPercent(job)}%`;
}

export function statusLines(jobs: readonly Job[], locale: Locale, nowMs: number): string[] {
  const recent = jobs.filter((j) => j.input.kind === "file" && j.input.path && (j.state === "queued" || j.state === "running" || nowMs - (j.finishedAt ?? 0) < 15 * 60_000 && (j.state === "done" || j.state === "error")));
  const lines = recent.slice(0, 20).map((j) =>
    [
      j.id,
      j.state,
      String(overallPercent(j)),
      String(Math.floor((j.finishedAt ?? 0) / 1000)),
      j.videoUri ?? pathToFileURL(j.input.path as string).href,
      j.output ? pathToFileURL(j.output.path).href : "-",
      clean(jobLabel(j, locale)),
    ].join("\t"),
  );
  // another version replaced the file: a second "finished" line with a new id, so the interface script loads it once more
  for (const j of jobs) {
    if (!j.reloadSeq || !j.reloadAt || !j.output || j.input.kind !== "file" || !j.input.path || nowMs - j.reloadAt > 15 * 60_000) continue;
    lines.push([`${j.id}.r${j.reloadSeq}`, "done", "100", String(Math.floor(j.reloadAt / 1000)), j.videoUri ?? pathToFileURL(j.input.path).href, pathToFileURL(j.output.path).href, clean(ht("vlc.loaded", undefined, locale))].join("\t"));
  }
  // the first minutes of a film that is still being made: offered to VLC at once, as a line of its own
  for (const j of jobs) {
    if (!j.partial || j.state === "done" || j.input.kind !== "file" || !j.input.path || nowMs - j.partial.at > 6 * 3_600_000) continue;
    const minutes = Math.max(1, Math.round(j.partial.untilMs / 60_000));
    lines.push([`${j.id}.p`, "done", "100", String(Math.floor(j.partial.at / 1000)), j.videoUri ?? pathToFileURL(j.input.path).href, pathToFileURL(j.partial.path).href, clean(ht("vlc.firstMinutes", { minutes }, locale))].join("\t"));
  }
  return lines;
}

/** Same rule as the Lua side: decode percent escapes, forward slashes, lower case, no file:/// prefix. */
export function normUri(uri: string): string {
  let s = uri.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "//");
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as is */
  }
  return s.replace(/\\/g, "/").toLowerCase();
}

export function matchesVideo(job: Job, uri: string): boolean {
  if (job.input.kind !== "file" || !job.input.path || !uri) return false;
  const key = normUri(uri);
  return normUri(job.videoUri ?? pathToFileURL(job.input.path).href) === key || normUri(pathToFileURL(job.input.path).href) === key;
}

/** One line for the menu extension: id, state, percent, label, subtitle uri, interface script running (1/0). */
export function vlcStatusLine(job: Job, locale: Locale, intfAlive: boolean): string {
  return [job.id, job.state, String(overallPercent(job)), clean(jobLabel(job, locale)), job.output ? pathToFileURL(job.output.path).href : "-", intfAlive ? "1" : "0"].join("\t");
}

export function labelLines(locale: Locale): string[] {
  const table = stringTable(locale);
  return Object.entries(table)
    .filter(([k]) => k.startsWith("vlc."))
    .map(([k, v]) => `${k}=${clean(v.replaceAll("{key}", VLC_HOTKEY))}`);
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    // the reader had the file open for a moment (Windows): write in place instead
    await writeFile(file, text, "utf8");
  }
}

export class VlcBridge {
  private timer: NodeJS.Timeout | undefined;
  private pending = false;

  constructor(
    private readonly dir: string,
    private readonly getLocale: () => Locale,
    private readonly now: () => number = () => Date.now(),
  ) {}

  attach(jobs: JobManager): () => void {
    const off = jobs.subscribe(() => this.schedule(jobs));
    void this.writeStatus(jobs);
    return off;
  }

  private schedule(jobs: JobManager): void {
    if (this.pending) return;
    this.pending = true;
    this.timer = setTimeout(() => {
      this.pending = false;
      void this.writeStatus(jobs);
    }, 400);
    this.timer.unref();
  }

  async writeStatus(jobs: JobManager): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      const lines = statusLines(jobs.list(), this.getLocale(), this.now());
      await writeAtomic(join(this.dir, "status.tsv"), lines.length ? `${lines.join("\n")}\n` : "");
    } catch {
      /* the bridge is best effort */
    }
  }

  /** The interface script touches vlc/intf.alive every ~2 s while it runs. */
  async interfaceAlive(): Promise<boolean> {
    try {
      const t = Number((await readFile(join(this.dir, "intf.alive"), "utf8")).trim());
      return Number.isFinite(t) && this.now() / 1000 - t < 12;
    } catch {
      return false;
    }
  }

  async writeLabels(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      await writeAtomic(join(this.dir, "labels.txt"), `${labelLines(this.getLocale()).join("\n")}\n`);
    } catch {
      /* best effort */
    }
  }
}
