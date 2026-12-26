/**
 * Subtitles for what's playing (the overlay over any player, see media-session.ts): finds the subtitles for a video
 * the person only watches somewhere (a browser tab, a streaming app), with the product's usual order:
 *   1. what was found or made for this video before (kept on disk: nothing is searched or paid for twice);
 *   2. when the page address could be read and the link path can use it: the page's own subtitles in the wanted
 *      language (yt-dlp, free; the timing is the page's own);
 *   3. the free online search by title (the title parsed from what the player reports). A match by title alone is never
 *      shown by itself: the person first sees which film it matched ("Is that what you're watching?"). Never on a video
 *      platform page (YouTube and the like): a film's subtitles would be the wrong ones there;
 *   4. a paid way only after the person saw its price: translating subtitles found in another language, or making them
 *      FROM THE SOUND. The sound is the video's own stream, fetched by the app: through the link path when yt-dlp reads
 *      the page, else found by the desktop app's page reader, which opens the page a second time in its own hidden
 *      window (jobs.ts runPage). Its price comes from the length the player reports, so it can be shown at once, and it
 *      is one click away wherever the person could end up without subtitles (sound());
 *   5. else nothing: the person can search elsewhere or open a subtitle file, and the card says why there is no sound.
 * It never records or captures any audio of the PC: "from the sound" is always the stream the page's player loads.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSubtitles } from "@subtitly/core";
import { EUR_PER_USD, estimateUsd, maxUsdFor, translateUsdForText } from "./estimate.js";
import { type ErrorFix, classifyError } from "./errors.js";
import { type Job, type JobManager, type Msg, type StepId, lengthFits } from "./jobs.js";
import { AUDIO_MAX_SEC } from "./ytdlp.js";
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
  /**
   * The address is the tab in front, but no window is titled after the video (the site names its media itself, or it
   * plays in a tab behind). It is used only where it can be checked: what is found there must be as long as what plays.
   */
  urlGuess?: boolean;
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
  /**
   * The listening is done and paid; this is the price of the translation that is left (the text turned out to cost more
   * than the yes still covered). The lines already made stay over the video; a yes finishes the rest.
   */
  rest?: boolean;
}

/** Another file the title search saw, for "Wrong subtitles?". */
export interface Alternative {
  id: string;
  name: string;
  site: string;
  lang?: string;
  needsTranslation: boolean;
}

/** Why a paid job did not finish, for the card: the job's error code (error.<code>.title / .body) and what helps. */
export interface PaidFailure {
  code: string;
  fix: ErrorFix;
  /** cap: the monthly limit and what is left of it (EUR). */
  capEur?: number;
  leftEur?: number;
}

/** "From the sound" for what plays: its price, what stops it before it starts, or why there is no such way here. */
export type SoundOffer =
  | { state: "ready"; option: PaidOption }
  /** it has a price, but cannot start: no OpenRouter key yet, or the monthly limit has too little left */
  | { state: "blocked"; option: PaidOption; block: "noKey" | "cap"; capEur?: number; leftEur?: number }
  /** the player does not say how long the video is: the page is read first (free), then the price is shown */
  | { state: "measure" }
  | { state: "no"; why: NoSound };

/**
 * noAddress: the page's address could not be read (the tab is not in front, or the browser does not show it);
 * noLength: the player reports no length (a live stream, or a player without a timeline), so there is no price;
 * live: the site says it is live; tooLong: over the longest video Subtitly listens to; platform: a video site whose
 * page the link path could not read; unavailable: this build cannot open pages (no desktop app around the helper).
 */
export type NoSound = "noAddress" | "noLength" | "live" | "tooLong" | "platform" | "unavailable";

/** How far a paid job is, for the card: which step, how far, and the first minutes once they are ready. */
export interface PaidProgress {
  percent: number;
  step?: StepId;
  detail?: Msg;
  /** the step reports how far it is (the sound is fetched and being listened to; batches of a translation) */
  measured?: boolean;
  /** The first minutes are translated while the rest is still being heard: shown over the video at once. */
  partial?: { subs: FoundSubs; untilMs: number; /** where they start, when not at the video's start */ fromMs?: number };
}

export type FindOutcome =
  | { state: "found"; subs: FoundSubs }
  /** a paid job that did not finish: the card says why in plain words, and what to do next */
  | { state: "failed"; failure: PaidFailure }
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
  jobs: Pick<JobManager, "precheck" | "create" | "get" | "subscribe"> & Partial<Pick<JobManager, "cancel" | "canReadPages" | "paidBlock" | "pageLength">>;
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
  /** a link yt-dlp reads: its sound through the link path */
  url?: string;
  /** a page yt-dlp does not read: its sound through the app's page reader (the stream is found in a hidden window) */
  page?: { url: string; durationSec?: number; positionSec?: number };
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
/** a question nobody answered comes back the next time the video starts, until it was ignored this often */
export const MAX_IGNORED = 3;
const ANSWERED = -1;
const HASHED = /^[0-9a-f]{32}$/;

/**
 * Privacy: nothing readable is stored about media the person never asked about. What the overlay keeps on disk is keyed
 * by a salted hash of the video key (player + title + length), with a random salt made once per install and kept in
 * <home>/overlay/salt; the log names the player and the state, never a title or an address. Only after the person
 * says yes ("Need subtitles?") does a job keep its title in the history, like any other job.
 */
export class MediaSessionService {
  private offsets: Record<string, number> | undefined;
  /** per video (as a hash): ANSWERED, or how often its question went by without an answer */
  private asked: Record<string, number> | undefined;
  private readonly pending = new Map<string, Pending>();
  /** the last title search for each video (in memory only): its candidates, the rejected ones, a match waiting for a yes */
  private readonly titleRuns = new Map<string, TitleRun>();
  /** the link path's own way to the sound of a video (yt-dlp reads its page), with its price */
  private readonly linkSound = new Map<string, Pending>();
  /** videos whose site says they are live: nothing to listen to */
  private readonly live = new Set<string>();
  /** videos whose guessed address (the tab in front) turned out to show another video */
  private readonly wrongTab = new Set<string>();
  /** kinds of pages (pageKind) yt-dlp has no extractor for: asking it again would only cost the person 2 to 3 seconds. Until the app ends. */
  private readonly notForYtdlp = new Set<string>();
  /** how long a video is (seconds), found by reading its page, for players that do not say */
  private readonly measured = new Map<string, number>();
  /** the paid job that runs for a video right now (Stop on the card ends it) */
  private readonly running = new Map<string, string>();
  private salt: Promise<string> | undefined;
  /** the app is quitting: a job that ends now was cut off, not finished */
  private quitting = false;
  private unfinishedNote: Promise<void> = Promise.resolve();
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

  /**
   * What became of the question per video, as hashes. Builds up to 0.2.6 kept offered.json: every video the card was
   * ever SHOWN for, so an ignored card never came back. That list says nothing about an answer, so it is dropped.
   */
  private async loadAsked(): Promise<Record<string, number>> {
    if (!this.asked) {
      const raw = await this.readJson<unknown>("answered.json", {});
      const asked: Record<string, number> = {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) if (HASHED.test(k) && typeof v === "number" && Number.isInteger(v)) asked[k] = v;
      const dir = this.dir();
      if (dir) await rm(join(dir, "offered.json"), { force: true }).catch(() => undefined);
      // the app was quit (or crashed) while it made subtitles for these videos: they were answered with a yes and got
      // nothing, so their card comes back
      const cut = await this.readJson<unknown>("unfinished.json", []);
      const hashes = Array.isArray(cut) ? cut.filter((h): h is string => typeof h === "string" && HASHED.test(h)) : [];
      for (const h of hashes) delete asked[h];
      if (!this.asked) {
        this.asked = asked;
        if (hashes.length) {
          await this.writeJson("answered.json", asked);
          await this.writeJson("unfinished.json", []);
        }
      }
    }
    return this.asked;
  }

  /** The videos a paid job runs for right now, on disk: what is still there after a start was cut off. */
  private noteUnfinished(): Promise<void> {
    // one after the other: a job that ends at once must not be overtaken by the note of its start
    this.unfinishedNote = this.unfinishedNote.then(async () => {
      if (!this.quitting) await this.writeJson("unfinished.json", await Promise.all([...this.running.keys()].map((k) => this.hashed(k))));
    });
    return this.unfinishedNote;
  }

  /** The app is quitting: the jobs it stops now stay on the list of unfinished ones. Call it before they are stopped. */
  appQuits(): void {
    this.quitting = true;
  }

  private async setAsked(key: string, value: (before: number) => number): Promise<void> {
    const asked = await this.loadAsked();
    const h = await this.hashed(key);
    const before = asked[h] ?? 0;
    const v = value(before);
    if (v === before) return;
    // written last: the oldest go first when the list is full
    delete asked[h];
    asked[h] = v;
    const keys = Object.keys(asked);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete asked[k];
    await this.writeJson("answered.json", asked);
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

  /** May the card ask about this video by itself: not once the person answered it, nor after it was ignored a few times. */
  async mayAsk(key: string): Promise<boolean> {
    const n = (await this.loadAsked())[await this.hashed(key)] ?? 0;
    return n !== ANSWERED && n < MAX_IGNORED;
  }

  /** The person answered (asked for subtitles, or closed the card): not asked again for this video. */
  async markAnswered(key: string): Promise<void> {
    await this.setAsked(key, () => ANSWERED);
  }

  /** The card went by without an answer: it may come back the next time the video starts (see MAX_IGNORED). */
  async markIgnored(key: string): Promise<void> {
    await this.setAsked(key, (n) => (n === ANSWERED ? n : n + 1));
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
    this.wrongTab.delete(v.key);
    // the page's own subtitles through the link path (free when the page has them in this language)
    if (v.url && /^https?:\/\//i.test(v.url) && !this.notForYtdlp.has(pageKind(v.url))) {
      onStep?.("page");
      try {
        const pre = await this.d.jobs.precheck({ url: v.url, lang });
        // a guessed address counts only when the video the link path sees there is as long as what plays
        const fits = !v.urlGuess || (!!pre.durationSec && !!v.durationSec && lengthFits(pre.durationSec, v.durationSec));
        if (!fits) {
          // a video site's page in front, and another video on it: what plays is in a tab behind
          this.wrongTab.add(v.key);
          this.log("the tab in front shows another video than the one that plays");
        } else if (pre.route === "existing" || pre.route === "cached") {
          const subs = (await this.runJob({ url: v.url, lang, source: "overlay", title: v.rawTitle }, "page", signal)).subs;
          if (subs) {
            await this.remember(v.key, subs);
            return { state: "found", subs };
          }
        } else if (pre.estimateUsd > 0) {
          paid = { url: v.url, option: this.option(pre.route, pre.estimateUsd) };
          // listening through the link path: also the "from the sound" way of every later card for this video
          if (pre.route === "transcribe") this.linkSound.set(v.key, paid);
        }
      } catch (e) {
        // not a page the link path can read (most streaming sites): the title search goes on, and the sound is found
        // by the page reader instead (sound())
        if ((e as { name?: string }).name === "LiveStreamError") this.live.add(v.key);
        if (/unsupported url|no suitable extractor/i.test((e as { message?: string }).message ?? "")) this.notForYtdlp.add(pageKind(v.url));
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
        // (the text is here: when it costs more than the film's length suggests, its own price is the one shown)
        const usd = Math.max(estimateUsd("translate", durationSec, this.models()), translateUsdForText(cues.reduce((n, x) => n + x.text.length, 0), this.models()));
        if (!paid || usd <= paid.option.estimateUsd) paid = { cues: { cues, lang: c.lang, title: v.rawTitle }, option: { ...this.option("translate", usd, c.lang), matched } };
        break;
      }
    }

    if (paid) {
      this.pending.set(v.key, paid);
      return { state: "paid", option: paid.option };
    }
    // no free subtitles and nothing to translate: the card offers the sound with its price (sound()), or says why not
    return { state: "none" };
  }

  // ---------------------------------------------------------------------------------------------- from the sound

  /**
   * "From the sound" for this video: about what it costs and the most it can cost, from the length the player reports,
   * before any page is opened. Blocked: it would not get past the key or the monthly limit, so the card says that
   * instead of offering a price that cannot be paid. No: there is no way to the sound here, and why.
   */
  async sound(v: OverlayVideo): Promise<SoundOffer> {
    let option = this.linkSound.get(v.key)?.option;
    if (!option) {
      if (this.live.has(v.key)) return { state: "no", why: "live" };
      if (!v.url || !/^https?:\/\//i.test(v.url)) return { state: "no", why: "noAddress" };
      // a guessed address: the page reader takes only a stream as long as what plays, so the length must be known
      if (v.urlGuess && (this.wrongTab.has(v.key) || !(v.durationSec && v.durationSec > 0))) return { state: "no", why: "noAddress" };
      if (v.platform) return { state: "no", why: "platform" };
      if (!this.d.jobs.canReadPages?.()) return { state: "no", why: "unavailable" };
      const sec = this.lengthOf(v);
      // the player does not say how long it is: the page can (measureSound), and then there is a price to show
      if (!sec) return this.d.jobs.pageLength ? { state: "measure" } : { state: "no", why: "noLength" };
      if (sec > AUDIO_MAX_SEC) return { state: "no", why: "tooLong" };
      option = this.option("transcribe", estimateUsd("transcribe", sec, this.models()));
    }
    const block = await this.d.jobs.paidBlock?.(option.estimateUsd);
    if (block?.code === "noKey") return { state: "blocked", option, block: "noKey" };
    if (block?.code === "cap") return { state: "blocked", option, block: "cap", capEur: eur(block.capUsd), leftEur: eur(Math.max(0, block.capUsd - block.spentUsd)) };
    return { state: "ready", option };
  }

  /** How long the video is: what the player says, else what its page said when it was read for that. */
  private lengthOf(v: OverlayVideo): number | undefined {
    const sec = v.durationSec && v.durationSec > 0 ? v.durationSec : this.measured.get(v.key);
    return sec && sec > 0 ? sec : undefined;
  }

  /**
   * A player that does not say how long its video is: the page is opened in the app's hidden window (free, nothing is
   * listened to) and its stream measured. After it sound() has a price to show; the person then clicks that price.
   */
  async measureSound(v: OverlayVideo, signal?: AbortSignal): Promise<FindOutcome> {
    if (!v.url || !this.d.jobs.pageLength) return { state: "none" };
    try {
      const sec = await this.d.jobs.pageLength(v.url, signal);
      this.measured.set(v.key, sec);
      this.log("the page said how long the video is");
      return { state: "none" };
    } catch (e) {
      if (signal?.aborted) return { state: "none" };
      const err = classifyError(e);
      this.log(`the page did not say how long the video is (${err.code})`);
      if (err.code === "liveStream") this.live.add(v.key);
      return { state: "failed", failure: { code: err.code, fix: err.fix } };
    }
  }

  /** How the sound of this video is fetched: the link path when it reads the page, else the page reader. */
  private soundWay(v: OverlayVideo, option: PaidOption, positionSec?: number): Pending | undefined {
    const link = this.linkSound.get(v.key);
    if (link) return link;
    if (!v.url) return undefined;
    const sec = this.lengthOf(v);
    return { page: { url: v.url, ...(sec ? { durationSec: sec } : {}), ...(positionSec && positionSec > 0 ? { positionSec } : {}) }, option };
  }

  /**
   * The person clicked the price of "from the sound" (on any card, the Home page or the tray): make them. The yes is
   * for the most it can come to; the first minutes are handed to `on` while the rest is still being made.
   */
  async makeSound(v: OverlayVideo, on?: (p: PaidProgress) => void, positionSec?: number): Promise<FindOutcome> {
    const offer = await this.sound(v);
    if (offer.state === "no" || offer.state === "measure") return { state: "none" };
    if (offer.state === "blocked") return { state: "failed", failure: { code: offer.block, fix: offer.block === "cap" ? "settings" : "connect", ...(offer.capEur !== undefined ? { capEur: offer.capEur } : {}), ...(offer.leftEur !== undefined ? { leftEur: offer.leftEur } : {}) } };
    const way = this.soundWay(v, offer.option, positionSec);
    if (!way) return { state: "none" };
    this.pending.set(v.key, way);
    return this.makePaid(v, on);
  }

  /** Stop the paid job that runs for this video (the card's Stop): what was already heard stays paid, nothing more is. */
  stopPaid(v: OverlayVideo): void {
    const id = this.running.get(v.key);
    if (id) this.d.jobs.cancel?.(id);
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
  async makePaid(v: OverlayVideo, on?: (p: PaidProgress) => void): Promise<FindOutcome> {
    const p = this.pending.get(v.key);
    if (!p) return { state: "none" };
    const lang = this.lang();
    // the yes is for the most it can come to (BUG-213): the card showed "about X, at most Y"
    const approvedUsd = p.option.maxUsd ?? p.option.estimateUsd;
    const common = { lang, source: "overlay" as const, confirmPaid: true, approvedUsd };
    let r: JobRun = {};
    // (read before the note is written: the first look at the list takes what an earlier run left there)
    await this.loadAsked();
    const started = (id: string): void => {
      this.running.set(v.key, id);
      void this.noteUnfinished();
    };
    try {
      if (p.cues) r = await this.runJob({ cues: p.cues.cues.map((c, i) => ({ id: i + 1, ...c })), ...(p.cues.lang ? { sourceLang: p.cues.lang } : {}), title: p.cues.title, ...common }, "made", undefined, on, started);
      else if (p.url) r = await this.runJob({ url: p.url, title: v.rawTitle, ...common }, "made", undefined, on, started);
      else if (p.page) r = await this.runJob({ url: p.page.url, pageSound: { ...(p.page.durationSec ? { durationSec: p.page.durationSec } : {}), ...(p.page.positionSec ? { positionSec: p.page.positionSec } : {}) }, title: v.rawTitle, ...common }, "made", undefined, on, started);
    } finally {
      this.running.delete(v.key);
      await this.noteUnfinished();
    }
    if (r.error === "confirmPaid" && typeof r.estimateUsd === "number" && r.heard && r.estimateUsd > 0) {
      // the film was heard, and the translation of its text costs more than the yes still covered: nothing of it was
      // paid; the person is asked for what is left (the words are kept, so a yes pays for the translation only)
      p.option = { ...this.option("translate", r.estimateUsd), rest: true };
      return { state: "paid", option: p.option };
    }
    if (r.error === "confirmPaid" && typeof r.estimateUsd === "number" && r.estimateUsd > approvedUsd) {
      // dearer than what the person approved: nothing was paid; ask again with the new price
      p.option = { ...p.option, ...this.option(p.option.route, r.estimateUsd, p.option.fromLang) };
      return { state: "paid", option: p.option };
    }
    if (!r.subs) return r.failure ? { state: "failed", failure: r.failure } : { state: "none" };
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

  /**
   * Run one job to the end and read the subtitles it saved (subs undefined when it failed or was stopped). `on` hears
   * how far it is, and gets the first minutes as soon as the job has saved them (job.partial).
   */
  private runJob(req: Parameters<JobManager["create"]>[0], kind: FoundSubs["kind"], signal?: AbortSignal, on?: (p: PaidProgress) => void, started?: (id: string) => void): Promise<JobRun> {
    const job = this.d.jobs.create(req);
    started?.(job.id);
    const read = this.d.readText ?? ((p: string) => readFile(p, "utf8"));
    const subsOf = (j: Job, cues: TimedCue[]): FoundSubs => ({ cues, kind, name: kind === "page" ? hostOf(j.input.url) : j.output?.onlineSource?.name ?? "Subtitly", lang: j.lang, timing: kind === "made" || kind === "page" ? "exact" : "uncertain" });
    return new Promise((resolve) => {
      let done = false;
      let partialAt = 0;
      const finish = async (j: Job): Promise<void> => {
        if (done) return;
        done = true;
        unsubscribe();
        if (j.state !== "done" || !j.output?.path) {
          this.log(`job ${j.id} ended ${j.state}${j.error ? ` (${j.error.code})` : ""}`);
          const e = j.error;
          resolve({
            ...(e?.code ? { error: e.code } : {}),
            ...(typeof j.estimateUsd === "number" ? { estimateUsd: j.estimateUsd } : {}),
            ...(e?.code === "confirmPaid" && e.ask?.where === "heard" ? { heard: true } : {}),
            ...(e && e.code !== "confirmPaid" ? { failure: { code: e.code, fix: e.fix, ...(e.capUsd !== undefined ? { capEur: eur(e.capUsd), leftEur: eur(Math.max(0, e.capUsd - (e.spentUsd ?? e.capUsd))) } : {}) } } : {}),
          });
          return;
        }
        try {
          const cues = prepareCues(parseSubtitles(await read(j.output.path), j.output.path));
          resolve(cues.length ? { subs: subsOf(j, cues) } : {});
        } catch {
          resolve({});
        }
      };
      const unsubscribe = this.d.jobs.subscribe((j) => {
        if (j.id !== job.id) return;
        if (j.state === "done" || j.state === "error" || j.state === "cancelled") return void finish(j);
        const active = j.steps.find((x) => x.state === "active");
        const percent = overallPercent(j);
        on?.({ percent, ...(active ? { step: active.id, ...(active.detail ? { detail: active.detail } : {}), ...(active.progress !== undefined ? { measured: true } : {}) } : {}) });
        // the first minutes were saved while the rest is still being heard: over the video at once
        const part = j.partial;
        if (part && part.at !== partialAt) {
          partialAt = part.at;
          void read(part.path).then(
            (text) => {
              const cues = prepareCues(parseSubtitles(text, part.path));
              if (!done && cues.length) on?.({ percent: overallPercent(j), partial: { subs: subsOf(j, cues), untilMs: part.untilMs, ...(part.fromMs ? { fromMs: part.fromMs } : {}) } });
            },
            () => undefined,
          );
        }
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

/**
 * What kind of page an address is: its site and path with the names and numbers left out ("example.org/watch/tv/*" for
 * every episode there). yt-dlp's extractors go by that; one site can have pages they read and pages they do not.
 */
export function pageKind(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    return [u.hostname.replace(/^www\./, ""), ...parts.map((p, i) => (i === parts.length - 1 || /\d/.test(p) ? "*" : p))].join("/");
  } catch {
    return url;
  }
}

const eur = (usd: number): number => Math.round(usd * EUR_PER_USD * 100) / 100;

interface JobRun {
  subs?: FoundSubs;
  /** why the job did not finish (not for confirmPaid: that is a new price, asked again) */
  failure?: PaidFailure;
  /** the job's error code when it did not finish (confirmPaid: the step costs more than the price that was approved) */
  error?: string;
  estimateUsd?: number;
  /** confirmPaid for words that were heard already: only the translation is left */
  heard?: boolean;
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
