/**
 * Subtitles for what's playing (the overlay over any player, see media-session.ts): finds the subtitles for a video
 * the person only watches somewhere (a browser tab, a streaming app), with the product's usual order:
 *   1. what was found or made for this video before (kept on disk: nothing is searched or paid for twice);
 *   2. when the page address could be read and the link path can use it: the page's own subtitles in the wanted
 *      language (yt-dlp, free; the timing is the page's own);
 *   3. the free online search by title (the title parsed from what the player reports). A match by title alone is never
 *      shown by itself: the person first sees which film it matched ("Is that what you're watching?"). Never on a video
 *      platform page (YouTube and the like): a film's subtitles would be the wrong ones there;
 *   4. a paid way only when there is one and only after the person saw the price: translating subtitles found in
 *      another language, or (when the app can fetch the media itself, i.e. a link yt-dlp reads) listening to it;
 *   5. else nothing: the person can search elsewhere or open a subtitle file.
 * It never records or captures any audio of the PC: "from the sound" exists only for a link the app downloads itself.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSubtitles } from "@subtitly/core";
import { EUR_PER_USD, estimateUsd, maxUsdFor } from "./estimate.js";
import type { Job, JobManager } from "./jobs.js";
import { type TimedCue, prepareCues } from "./media-session.js";
import type { Settings } from "./settings.js";
import type { TitleRequest, TitleResponse } from "./title-search.js";
import { overallPercent } from "./vlc-bridge.js";

export interface TitleGuess {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

export interface OverlayVideo {
  /** videoKey() of the session: what offsets and results are remembered by. */
  key: string;
  /** The title as the player reports it (for names and the log). */
  rawTitle: string;
  /** What the title says, best guess first (parsed by the app from the title and the address). */
  guesses: TitleGuess[];
  /** The page address, when it could be read from the browser's address bar. */
  url?: string;
  durationSec?: number;
  /** The page is on a video platform (from the tab title or the address): no subtitle-site search by title there. */
  platform?: string;
}

export interface FoundSubs {
  cues: TimedCue[];
  /** page: the page's own track; online: a subtitle site; made: Subtitly made them (paid); file: the person's file. */
  kind: "page" | "online" | "made" | "file";
  /** Where from, for the person: a site name, "YouTube", a file name. */
  name: string;
  lang: string;
  /** exact: the page's own timing; adjusted/uncertain: a site's file checked (or not) against a reference. */
  timing: "exact" | "adjusted" | "uncertain";
}

export interface PaidOption {
  /** translate: subtitles found in another language; listen: the sound of a link the app downloads itself. */
  route: "translate" | "transcribe";
  estimateUsd: number;
  estimateEur: number;
  /** The most it can come to ("about X, at most Y"): the card shows it, and the yes is given for it (approvedUsd). */
  maxUsd: number;
  maxEur: number;
  /** translate: the language the found subtitles are in. */
  fromLang?: string;
  /** translate of a file found by title: the title it matched, shown with the price ("Found "X (2014)" in English..."). */
  matched?: string;
}

/** Another file the title search saw, for "Wrong subtitles?". */
export interface Alternative {
  id: string;
  name: string;
  site: string;
  lang?: string;
  needsTranslation: boolean;
}

export type FindOutcome =
  | { state: "found"; subs: FoundSubs }
  /** found by title only: shown only after the person says the matched title is what they watch */
  | { state: "confirm"; matched: string; subs: FoundSubs }
  | { state: "paid"; option: PaidOption }
  /** a video platform page whose address cannot be read: no way to tell which video it is */
  | { state: "platform" }
  | { state: "none" };

/** What the app's Home page and tray show about the overlay, and the buttons there (the app's overlay answers). */
export interface OverlayPanel {
  status(): unknown;
  action(name: string): Promise<unknown> | unknown;
}

export interface MediaSessionDeps {
  jobs: Pick<JobManager, "precheck" | "create" | "get" | "subscribe">;
  titleSearch?: { find(req: TitleRequest, signal?: AbortSignal): Promise<TitleResponse> };
  settings: () => Settings;
  /** The app's data folder: results and offsets are kept in <home>/overlay. */
  home?: string;
  log?: (line: string) => void;
  readText?: (path: string) => Promise<string>;
}

interface Pending {
  /** The way a paid result would be made, kept from find() until the person says yes. */
  cues?: { cues: TimedCue[]; lang?: string; title: string };
  url?: string;
  option: PaidOption;
}

interface TitleRun {
  req: TitleRequest;
  resp: TitleResponse;
  rejected: Set<string>;
  /** a title-only match waiting for the person's yes */
  confirm?: { id: string; matched: string; subs: FoundSubs };
}

const MAX_REMEMBERED = 300;
const HASHED = /^[0-9a-f]{32}$/;

/**
 * Privacy: nothing readable is stored about media the person never asked about. What the overlay keeps on disk is keyed
 * by a salted hash of the video key (player + title + length), with a random salt made once per install and kept in
 * <home>/overlay/salt; the log names the player and the state, never a title or an address. Only after the person
 * says yes ("Need subtitles?") does a job keep its title in the history, like any other job.
 */
export class MediaSessionService {
  private offsets: Record<string, number> | undefined;
  private offered: string[] | undefined;
  private readonly pending = new Map<string, Pending>();
  /** the last title search for each video (in memory only): its candidates, the rejected ones, a match waiting for a yes */
  private readonly titleRuns = new Map<string, TitleRun>();
  private salt: Promise<string> | undefined;
  private panelImpl: OverlayPanel | undefined;

  constructor(private readonly d: MediaSessionDeps) {}

  /** The app's overlay registers what its Home panel and tray show (GET /api/overlay, POST /api/overlay/action). */
  attachPanel(p: OverlayPanel): void {
    this.panelImpl = p;
  }

  panelStatus(): unknown {
    return this.panelImpl ? this.panelImpl.status() : { supported: false };
  }

  async panelAction(name: string): Promise<unknown> {
    if (!this.panelImpl) return { supported: false };
    await this.panelImpl.action(name);
    return this.panelImpl.status();
  }

  private dir(): string | undefined {
    return this.d.home ? join(this.d.home, "overlay") : undefined;
  }

  private lang(): string {
    return this.d.settings().subtitleLang;
  }

  private log(line: string): void {
    this.d.log?.(`overlay: ${line}`);
  }

  private async readJson<T>(name: string, fallback: T): Promise<T> {
    const dir = this.dir();
    if (!dir) return fallback;
    try {
      return JSON.parse(await readFile(join(dir, name), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  private async writeJson(name: string, value: unknown): Promise<void> {
    const dir = this.dir();
    if (!dir) return;
    try {
      await mkdir(dir, { recursive: true });
      const f = join(dir, name);
      const tmp = `${f}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(value), "utf8");
      await rename(tmp, f);
    } catch (e) {
      this.log(`could not write ${name} (${errorKind(e)})`);
    }
  }

  /** The per-install random salt (made on first use; in memory only when there is no data folder). */
  private saltOf(): Promise<string> {
    this.salt ??= (async () => {
      const dir = this.dir();
      if (dir) {
        try {
          const v = (await readFile(join(dir, "salt"), "utf8")).trim();
          if (/^[0-9a-f]{64}$/.test(v)) return v;
        } catch {
          /* first use */
        }
      }
      const v = randomBytes(32).toString("hex");
      if (dir) {
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "salt"), v, "utf8");
        } catch (e) {
          this.log(`could not keep the salt (${errorKind(e)})`);
        }
      }
      return v;
    })();
    return this.salt;
  }

  /** What is stored for a video: a salted hash of its key, never the title itself. */
  private async hashed(key: string): Promise<string> {
    return createHash("sha256").update(`${await this.saltOf()}|${key}`).digest("hex").slice(0, 32);
  }

  private resultFile(hash: string, lang: string): string {
    return `result-${createHash("sha256").update(`${hash}|${lang}`).digest("hex").slice(0, 32)}.json`;
  }

  /** The videos the card was shown for, as hashes (anything readable an earlier build wrote is dropped). */
  private async loadOffered(): Promise<string[]> {
    if (!this.offered) {
      const raw = await this.readJson<unknown>("offered.json", []);
      this.offered = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && HASHED.test(x)) : [];
    }
    return this.offered;
  }

  private async loadOffsets(): Promise<Record<string, number>> {
    if (!this.offsets) {
      const raw = await this.readJson<unknown>("offsets.json", {});
      this.offsets = {};
      if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) if (HASHED.test(k) && typeof v === "number" && Number.isFinite(v)) this.offsets[k] = v;
    }
    return this.offsets;
  }

  // ---------------------------------------------------------------------------------------------- remembered things

  /** Was this video offered already (the bubble asks once per video, ever)? */
  async wasOffered(key: string): Promise<boolean> {
    return (await this.loadOffered()).includes(await this.hashed(key));
  }

  async markOffered(key: string): Promise<void> {
    const list = await this.loadOffered();
    const h = await this.hashed(key);
    if (list.includes(h)) return;
    list.push(h);
    while (list.length > MAX_REMEMBERED) list.shift();
    await this.writeJson("offered.json", list);
  }

  /** The person's earlier/later nudge for this video (ms, positive = later), remembered per video. */
  async offset(key: string): Promise<number> {
    const v = (await this.loadOffsets())[await this.hashed(key)];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  }

  async setOffset(key: string, ms: number): Promise<void> {
    const offsets = await this.loadOffsets();
    const h = await this.hashed(key);
    const v = Math.max(-600_000, Math.min(600_000, Math.round(ms)));
    delete offsets[h];
    if (v !== 0) offsets[h] = v;
    const keys = Object.keys(offsets);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete offsets[k];
    await this.writeJson("offsets.json", offsets);
  }

  /** Subtitles found or made for this video before, without searching (shown at once when the person said yes before). */
  known(key: string): Promise<FoundSubs | undefined> {
    return this.remembered(key);
  }

  private async remembered(key: string): Promise<FoundSubs | undefined> {
    const r = await this.readJson<FoundSubs | null>(this.resultFile(await this.hashed(key), this.lang()), null);
    if (!r || !Array.isArray(r.cues) || r.cues.length === 0) return undefined;
    return { ...r, cues: prepareCues(r.cues) };
  }

  private async remember(key: string, subs: FoundSubs): Promise<void> {
    await this.writeJson(this.resultFile(await this.hashed(key), subs.lang), subs);
  }

  /** "Wrong subtitles?": what was remembered for this video goes, and the shown file is not offered again. */
  async forget(key: string): Promise<void> {
    const dir = this.dir();
    if (dir) await rm(join(dir, this.resultFile(await this.hashed(key), this.lang())), { force: true }).catch(() => undefined);
    const run = this.titleRuns.get(key);
    const chosen = run?.resp.chosen?.id;
    if (run && chosen) run.rejected.add(chosen);
    if (run?.confirm) {
      run.rejected.add(run.confirm.id);
      run.confirm = undefined;
    }
  }

  // ---------------------------------------------------------------------------------------------- finding

  /** The free ways, in order. A paid way is only described (with its price), never started here. */
  async find(v: OverlayVideo, onStep?: (step: "page" | "search") => void, signal?: AbortSignal): Promise<FindOutcome> {
    const lang = this.lang();
    const before = await this.remembered(v.key);
    if (before) {
      this.log("reused the subtitles found before for this video");
      return { state: "found", subs: before };
    }

    let paid: Pending | undefined;
    // the page's own subtitles through the link path (free when the page has them in this language)
    if (v.url && /^https?:\/\//i.test(v.url)) {
      onStep?.("page");
      try {
        const pre = await this.d.jobs.precheck({ url: v.url, lang });
        if (pre.route === "existing" || pre.route === "cached") {
          const subs = (await this.runJob({ url: v.url, lang, source: "overlay", title: v.rawTitle }, "page", signal)).subs;
          if (subs) {
            await this.remember(v.key, subs);
            return { state: "found", subs };
          }
        } else if (pre.estimateUsd > 0) {
          paid = { url: v.url, option: this.option(pre.route, pre.estimateUsd) };
        }
      } catch (e) {
        // not a page the link path can read (most streaming sites): the title search goes on
        this.log(`the link path cannot use this page (${errorKind(e)})`);
      }
    }
    if (signal?.aborted) return { state: "none" };

    // a video platform (YouTube and the like): the subtitle sites have films and series, not these videos
    if (v.platform) {
      if (paid) {
        this.pending.set(v.key, paid);
        return { state: "paid", option: paid.option };
      }
      return v.url ? { state: "none" } : { state: "platform" };
    }

    // the free online search by title
    if (this.d.titleSearch) {
      onStep?.("search");
      for (const g of v.guesses.slice(0, 3)) {
        if (signal?.aborted) break;
        const req: TitleRequest = { title: g.title, lang, ...(g.year ? { year: g.year } : {}), ...(g.season !== undefined ? { season: g.season } : {}), ...(g.episode !== undefined ? { episode: g.episode } : {}), ...(v.durationSec ? { durationSec: Math.round(v.durationSec) } : {}) };
        let r: TitleResponse;
        try {
          r = await this.d.titleSearch.find(req, signal);
        } catch (e) {
          this.log(`title search failed (${errorKind(e)})`);
          continue;
        }
        const run: TitleRun = { req, resp: r, rejected: this.titleRuns.get(v.key)?.rejected ?? new Set() };
        this.titleRuns.set(v.key, run);
        const c = r.chosen;
        if (!c || run.rejected.has(c.id)) continue;
        const cues = prepareCues(c.cues);
        if (!cues.length) continue;
        const matched = matchedTitle(r, c.name);
        if (!c.needsTranslation) {
          // a match by title alone: the person sees which film it is before anything shows
          const subs: FoundSubs = { cues, kind: "online", name: c.site, lang: c.lang || lang, timing: c.timing === "in-sync" ? "exact" : c.timing === "adjusted" ? "adjusted" : "uncertain" };
          run.confirm = { id: c.id, matched, subs };
          return { state: "confirm", matched, subs };
        }
        // found in another language: translating it is the cheapest paid way (the price card names the matched title)
        const durationSec = v.durationSec ?? Math.round((cues.at(-1)?.end ?? 0) / 1000);
        const usd = estimateUsd("translate", durationSec, this.models());
        if (!paid || usd <= paid.option.estimateUsd) paid = { cues: { cues, lang: c.lang, title: v.rawTitle }, option: { ...this.option("translate", usd, c.lang), matched } };
        break;
      }
    }

    if (paid) {
      this.pending.set(v.key, paid);
      return { state: "paid", option: paid.option };
    }
    return { state: "none" };
  }

  /** "Yes, show": the title match the person confirmed is shown, and remembered for this video. */
  async confirm(v: OverlayVideo): Promise<FindOutcome> {
    const c = this.titleRuns.get(v.key)?.confirm;
    if (!c) return { state: "none" };
    await this.remember(v.key, c.subs);
    return { state: "found", subs: c.subs };
  }

  /** "No" (or "Wrong subtitles?"): this match is not what the person watches; it is not offered again for this video. */
  async reject(v: OverlayVideo): Promise<void> {
    await this.forget(v.key);
    this.pending.delete(v.key);
  }

  /** Other files the last title search for this video saw (not the rejected ones), best first. */
  alternatives(v: OverlayVideo, max = 3): Alternative[] {
    const run = this.titleRuns.get(v.key);
    if (!run) return [];
    return run.resp.candidates
      .filter((c) => !run.rejected.has(c.id) && c.state !== "failed" && c.id !== run.confirm?.id)
      .slice(0, max)
      .map((c) => ({ id: c.id, name: c.name, site: c.site, ...(c.lang ? { lang: c.lang } : {}), needsTranslation: c.needsTranslation }));
  }

  /** The person picked one of the alternatives: their choice, so it is shown without asking again (or priced). */
  async pick(v: OverlayVideo, id: string, signal?: AbortSignal): Promise<FindOutcome> {
    const run = this.titleRuns.get(v.key);
    if (!run || !this.d.titleSearch) return { state: "none" };
    let r: TitleResponse;
    try {
      r = await this.d.titleSearch.find({ ...run.req, pick: [id] }, signal);
    } catch (e) {
      this.log(`picking another file failed (${errorKind(e)})`);
      return { state: "none" };
    }
    run.resp = r;
    const c = r.chosen;
    const cues = c ? prepareCues(c.cues) : [];
    if (!c || !cues.length) {
      run.rejected.add(id);
      return { state: "none" };
    }
    const lang = this.lang();
    if (!c.needsTranslation) {
      const subs: FoundSubs = { cues, kind: "online", name: c.site, lang: c.lang || lang, timing: c.timing === "in-sync" ? "exact" : c.timing === "adjusted" ? "adjusted" : "uncertain" };
      await this.remember(v.key, subs);
      return { state: "found", subs };
    }
    const durationSec = v.durationSec ?? Math.round((cues.at(-1)?.end ?? 0) / 1000);
    const paid: Pending = { cues: { cues, lang: c.lang, title: v.rawTitle }, option: { ...this.option("translate", estimateUsd("translate", durationSec, this.models()), c.lang), matched: matchedTitle(r, c.name) } };
    this.pending.set(v.key, paid);
    return { state: "paid", option: paid.option };
  }

  private models(): { translationModel: string; transcriptionModel: string; reviewPass: boolean } {
    const s = this.d.settings();
    return { translationModel: s.translationModel, transcriptionModel: s.transcriptionModel, reviewPass: s.reviewPass };
  }

  private option(route: string, usd: number, fromLang?: string): PaidOption {
    const r = route === "transcribe" ? "transcribe" : "translate";
    const max = maxUsdFor(usd);
    return { route: r, estimateUsd: usd, estimateEur: Math.round(usd * EUR_PER_USD * 1000) / 1000, maxUsd: max, maxEur: Math.round(max * EUR_PER_USD * 1000) / 1000, ...(fromLang ? { fromLang } : {}) };
  }

  /**
   * The person saw the price and said yes: make them (one job; a repeated click joins the same job). The job carries the
   * price the person saw (approvedUsd): when the step turns out dearer the job stops before paying, and the card asks
   * again with the new price.
   */
  async makePaid(v: OverlayVideo, onProgress?: (percent: number) => void, signal?: AbortSignal): Promise<FindOutcome> {
    const p = this.pending.get(v.key);
    if (!p) return { state: "none" };
    const lang = this.lang();
    // the yes is for the most it can come to (BUG-213): the card showed "about X, at most Y"
    const approvedUsd = p.option.maxUsd ?? p.option.estimateUsd;
    let r: JobRun = {};
    if (p.cues) r = await this.runJob({ cues: p.cues.cues.map((c, i) => ({ id: i + 1, ...c })), ...(p.cues.lang ? { sourceLang: p.cues.lang } : {}), title: p.cues.title, lang, source: "overlay", confirmPaid: true, approvedUsd }, "made", signal, onProgress);
    else if (p.url) r = await this.runJob({ url: p.url, lang, source: "overlay", confirmPaid: true, approvedUsd, title: v.rawTitle }, "made", signal, onProgress);
    if (r.error === "confirmPaid" && typeof r.estimateUsd === "number" && r.estimateUsd > approvedUsd) {
      // dearer than what the person approved: nothing was paid; ask again with the new price
      p.option = { ...p.option, ...this.option(p.option.route, r.estimateUsd, p.option.fromLang) };
      return { state: "paid", option: p.option };
    }
    if (!r.subs) return { state: "none" };
    this.pending.delete(v.key);
    await this.remember(v.key, r.subs);
    return { state: "found", subs: r.subs };
  }

  /** A subtitle file the person picked: shown at once, and remembered for this video. */
  async useFile(v: OverlayVideo, path: string): Promise<FindOutcome> {
    const text = await (this.d.readText ?? ((p: string) => readFile(p, "utf8")))(path);
    const cues = prepareCues(parseSubtitles(text, path));
    if (!cues.length) return { state: "none" };
    const subs: FoundSubs = { cues, kind: "file", name: path.replace(/^.*[\\/]/, ""), lang: this.lang(), timing: "uncertain" };
    await this.remember(v.key, subs);
    return { state: "found", subs };
  }

  /** Run one job to the end and read the subtitles it saved (subs undefined when it failed or was stopped). */
  private runJob(req: Parameters<JobManager["create"]>[0], kind: FoundSubs["kind"], signal?: AbortSignal, onProgress?: (percent: number) => void): Promise<JobRun> {
    const job = this.d.jobs.create(req);
    return new Promise((resolve) => {
      let done = false;
      const finish = async (j: Job): Promise<void> => {
        if (done) return;
        done = true;
        unsubscribe();
        if (j.state !== "done" || !j.output?.path) {
          this.log(`job ${j.id} ended ${j.state}${j.error ? ` (${j.error.code})` : ""}`);
          resolve({ ...(j.error?.code ? { error: j.error.code } : {}), ...(typeof j.estimateUsd === "number" ? { estimateUsd: j.estimateUsd } : {}) });
          return;
        }
        try {
          const text = await (this.d.readText ?? ((p: string) => readFile(p, "utf8")))(j.output.path);
          const cues = prepareCues(parseSubtitles(text, j.output.path));
          resolve(cues.length ? { subs: { cues, kind, name: kind === "page" ? hostOf(j.input.url) : j.output.onlineSource?.name ?? "Subtitly", lang: j.lang, timing: kind === "made" || kind === "page" ? "exact" : "uncertain" } } : {});
        } catch {
          resolve({});
        }
      };
      const unsubscribe = this.d.jobs.subscribe((j) => {
        if (j.id !== job.id) return;
        onProgress?.(overallPercent(j));
        if (j.state === "done" || j.state === "error" || j.state === "cancelled") void finish(j);
      });
      signal?.addEventListener("abort", () => {
        if (!done) {
          done = true;
          unsubscribe();
          resolve({});
        }
      });
      const now = this.d.jobs.get(job.id) ?? job;
      if (now.state === "done" || now.state === "error" || now.state === "cancelled") void finish(now);
    });
  }
}

interface JobRun {
  subs?: FoundSubs;
  /** the job's error code when it did not finish (confirmPaid: the step costs more than the price that was approved) */
  error?: string;
  estimateUsd?: number;
}

/** "Interstellar (2014)", "Mr. Robot S2E8": what the title search matched, from its identity, else the file's name. */
export function matchedTitle(r: Pick<TitleResponse, "identity" | "query">, fileName: string): string {
  const title = r.identity?.title || r.query?.title || fileName;
  const year = r.identity?.year ?? r.query?.year;
  const ep = r.query?.season !== undefined && r.query?.episode !== undefined ? ` S${r.query.season}E${r.query.episode}` : "";
  return `${title}${ep}${year ? ` (${year})` : ""}`;
}

/** An error as a word for the log (a code or a class): messages can quote the page's address or the title. */
function errorKind(e: unknown): string {
  const x = e as { code?: unknown; name?: unknown } | undefined;
  return typeof x?.code === "string" ? x.code : typeof x?.name === "string" ? x.name : "error";
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
