/**
 * The "Need subtitles?" bubble over VLC. VLC's own on-screen text cannot be clicked, so when a film opens in VLC and
 * has no subtitles in the person's language, the VLC interface script tells this app (POST /api/vlc/offer) and the app
 * shows a small window of its own (the Desktop does that, never taking focus from VLC). Clicking it starts the job the
 * VLC menu entry would start; the finished subtitles then load into the running film through the existing bridge.
 *
 * Rules: off when the setting is off; at most once for each film, ever (remembered on disk); never for a film that
 * already has subtitles in the wanted language (next to it, inside it, or made before) or a job in progress; no sound.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Desktop } from "./desktop.js";
import { type Job, type JobManager, fileUriToPath } from "./jobs.js";
import type { Settings } from "./settings.js";
import { matchesVideo, normUri, overallPercent } from "./vlc-bridge.js";

export type OfferState = "asking" | "working" | "done" | "failed" | "gone";

export interface OfferView {
  id: string;
  state: OfferState;
  percent: number;
  /** The film's name, for the page's tooltip. */
  title: string;
  /** failed because the paid step needs the person's OK in the main window */
  needsOk: boolean;
}

interface Offer {
  id: string;
  path: string;
  uri: string;
  title: string;
  state: OfferState;
  jobId?: string;
  at: number;
  needsOk: boolean;
}

export interface OfferDeps {
  jobs: JobManager;
  settings: () => Settings;
  desktop: Pick<Desktop, "showOffer" | "hideOffer">;
  /** Where the "offered already" list is kept; left out in tests that need no disk. */
  home?: string;
  now?: () => number;
  /** Is there a file at this path? (tests) */
  fileExists?: (path: string) => Promise<boolean>;
}

export interface OfferInput {
  uri?: string;
  /** The film's window in screen pixels, when VLC's window could be found (otherwise the bubble goes to the screen's corner). */
  hint?: { x: number; y: number; w: number; h: number };
}

export type OfferOutcome = { shown: true; id: string } | { shown: false; reason: "off" | "not-a-file" | "not-a-video" | "missing" | "already-offered" | "has-subtitles" | "has-job" | "busy" | "unsupported" | "error" };

/** Songs and audiobooks play in VLC too: only films are offered subtitles (by extension, so it works in any VLC language). */
const VIDEO_FILE = /\.(mp4|mkv|avi|mov|m4v|webm|wmv|ts|m2ts|mts|mpg|mpeg|flv|ogv|3gp|vob|divx|asf|rm|rmvb)$/i;

const FORGET_AFTER = 500;
/** An offer nobody answered is gone after this (the page fades after about 8 s on its own). */
const ASK_TTL_MS = 14_000;

export class OfferManager {
  private readonly offers = new Map<string, Offer>();
  private offered: string[] | undefined;
  private busy = false;

  constructor(private readonly d: OfferDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private file(): string | undefined {
    return this.d.home ? join(this.d.home, "offered.json") : undefined;
  }

  private async loadOffered(): Promise<string[]> {
    if (this.offered) return this.offered;
    const f = this.file();
    let list: string[] = [];
    if (f) {
      try {
        const v = JSON.parse(await readFile(f, "utf8")) as unknown;
        if (Array.isArray(v)) list = v.filter((x): x is string => typeof x === "string");
      } catch {
        /* none yet */
      }
    }
    this.offered = list;
    return list;
  }

  private async remember(key: string): Promise<void> {
    const list = await this.loadOffered();
    list.push(key);
    while (list.length > FORGET_AFTER) list.shift();
    const f = this.file();
    if (!f || !this.d.home) return;
    try {
      await mkdir(this.d.home, { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(list), "utf8");
      await rename(tmp, f);
    } catch {
      /* best effort: worst case the film is offered once more after a restart */
    }
  }

  /** A film opened in VLC. Decides whether to show the bubble and, if so, asks the desktop to show it. */
  async offer(input: OfferInput): Promise<OfferOutcome> {
    const s = this.d.settings();
    if (!s.vlcOffer) return { shown: false, reason: "off" };
    if (!this.d.desktop.showOffer) return { shown: false, reason: "unsupported" };
    const uri = (input.uri ?? "").trim();
    const path = uri ? fileUriToPath(uri) : undefined;
    if (!path) return { shown: false, reason: "not-a-file" };
    if (!VIDEO_FILE.test(path)) return { shown: false, reason: "not-a-video" };
    const key = normUri(uri);
    const offered = await this.loadOffered();
    if (offered.includes(key) || [...this.offers.values()].some((o) => normUri(o.uri) === key && o.state !== "gone")) return { shown: false, reason: "already-offered" };
    if (this.busy) return { shown: false, reason: "busy" };
    this.busy = true;
    try {
      if (!(await (this.d.fileExists ?? defaultExists)(path))) return { shown: false, reason: "missing" };
      // a job for this film (running, or finished lately) means the person is already served
      if (this.d.jobs.list().some((j) => matchesVideo(j, uri) && (j.state === "running" || j.state === "queued" || j.state === "done"))) return { shown: false, reason: "has-job" };
      let pre;
      try {
        pre = await this.d.jobs.precheck({ path, lang: s.subtitleLang });
      } catch {
        return { shown: false, reason: "error" };
      }
      if (pre.route === "existing" || pre.route === "cached" || pre.activeJobId) return { shown: false, reason: "has-subtitles" };
      const offer: Offer = { id: randomUUID().slice(0, 8), path, uri, title: pre.title, state: "asking", at: this.now(), needsOk: false };
      this.offers.set(offer.id, offer);
      await this.remember(key);
      this.d.desktop.showOffer({ id: offer.id, title: offer.title, ...(input.hint ? { hint: input.hint } : {}) });
      return { shown: true, id: offer.id };
    } catch {
      return { shown: false, reason: "error" };
    } finally {
      this.busy = false;
    }
  }

  private job(o: Offer): Job | undefined {
    return o.jobId ? this.d.jobs.get(o.jobId) : undefined;
  }

  /** What the bubble shows now. */
  view(id: string): OfferView | undefined {
    const o = this.offers.get(id);
    if (!o) return undefined;
    if (o.state === "asking" && this.now() - o.at > ASK_TTL_MS) this.end(o);
    const job = this.job(o);
    if (job && (o.state === "working" || o.state === "asking")) {
      if (job.state === "done") o.state = "done";
      else if (job.state === "error") {
        o.state = "failed";
        o.needsOk = job.error?.code === "confirmPaid";
      } else if (job.state === "cancelled") o.state = "failed";
    }
    return { id: o.id, state: o.state, percent: job ? overallPercent(job) : 0, title: o.title, needsOk: o.needsOk };
  }

  /** The bubble was clicked: start the job (the same one the VLC menu entry starts). */
  accept(id: string): OfferView | undefined {
    const o = this.offers.get(id);
    if (!o || o.state !== "asking") return o ? this.view(id) : undefined;
    const job = this.d.jobs.create({ path: o.path, uri: o.uri, source: "vlc" });
    o.jobId = job.id;
    o.state = "working";
    return this.view(id);
  }

  /** The "x", or the bubble faded: gone, and not offered again for this film. */
  dismiss(id: string): void {
    const o = this.offers.get(id);
    if (o) this.end(o);
  }

  private end(o: Offer): void {
    if (o.state === "gone") return;
    o.state = "gone";
    this.d.desktop.hideOffer?.(o.id);
  }
}

async function defaultExists(path: string): Promise<boolean> {
  const { stat } = await import("node:fs/promises");
  return stat(path).then((s) => s.isFile(), () => false);
}
