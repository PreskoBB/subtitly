/**
 * The browser extension's "find by title": the free subtitle search for a video that is a page, not a file. Core does
 * the searching (findSubtitlesByTitle); this turns its answer into the JSON the extension shows, remembers what it
 * downloaded for a while so "Use this" and "Try the next one" are instant, and never throws for a site that is down.
 */
import { createHash } from "node:crypto";
import { type Cue, type RankedCandidate, SAME_RELEASE_SCORE, type TrackVerdict, defaultProviders, normalizeLangCode, verifyTrack } from "@subtitly/core";
import { type FindByTitleOptions, type FindByTitleResult, type TitleFound, type TitleQuery, candidateKey, findSubtitlesByTitle, pickBestByTitle, prepareTitleCandidate } from "@subtitly/core/node";

export interface TitleSearchDeps {
  find(q: TitleQuery, o: FindByTitleOptions): Promise<FindByTitleResult>;
  /** One more candidate of an earlier search, downloaded and timed (the search is not repeated). */
  prepare(c: RankedCandidate, search: FindByTitleResult["search"], o: Parameters<typeof prepareTitleCandidate>[3]): Promise<TitleFound>;
}

export const realTitleSearch: TitleSearchDeps = {
  find: (q, o) => findSubtitlesByTitle(q, o),
  prepare: (c, search, o) => prepareTitleCandidate(c, search, defaultProviders(), o),
};

export interface TitleRequest {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  /** An IMDb id the page itself names for this video (exact, so the name lookup is skipped). */
  imdbId?: string;
  lang: string;
  /** The language the page is written in (its <html lang>): a title in it that Cinemeta cannot read is asked of Wikidata. */
  pageLang?: string;
  sourceLangs?: string[];
  durationSec?: number;
  /** The page's own subtitle track as [start, end, characters] in ms, any language: the timing reference. */
  reference?: Array<[number, number, number]>;
  /** Candidate ids ("provider:id") to hand back as the chosen one, in order of preference. Empty: let the search choose. */
  pick?: string[];
  /** Download this many of the best candidates so the list can show a two-line preview of each (0: just find the best). */
  previews?: number;
}

export type TimingKind = "in-sync" | "adjusted" | "uncertain";

export interface CandidateOut {
  id: string;
  site: string;
  name: string;
  lang?: string;
  pageUrl?: string;
  /** The file is for exactly this episode / film, a season pack the episode was taken from, or another match. */
  fit: "episode" | "pack" | "film" | "other";
  needsTranslation: boolean;
  hearingImpaired: boolean;
  machineTranslated: boolean;
  downloads?: number;
  /** ready: downloaded and read. failed: could not be used (reason). pending: not downloaded (yet). */
  state: "ready" | "failed" | "pending";
  reason?: string;
  timing?: TimingKind;
  timingBasis?: "reference" | "none";
  offsetMs?: number;
  confidence?: number;
  preview?: string;
  lines?: number;
  chosen?: boolean;
}

export interface ChosenOut {
  id: string;
  lang: string;
  languageMeasured: boolean;
  needsTranslation: boolean;
  site: string;
  name: string;
  pageUrl?: string;
  timing: TimingKind;
  timingBasis: "reference" | "none";
  timingUncertain: boolean;
  offsetMs?: number;
  ratio?: number;
  confidence?: number;
  cues: Array<{ start: number; end: number; text: string }>;
}

export interface TitleResponse {
  outcome: "found" | "nothing-found" | "sources-unavailable" | "no-usable-file" | "disabled";
  searchedAt?: string;
  lang: string;
  query: { title: string; year?: number; season?: number; episode?: number; kind: "movie" | "episode" };
  identity?: { imdbId?: string; title?: string; year?: number };
  sources: Array<{ name: string; status: string; count: number }>;
  candidates: CandidateOut[];
  chosen?: ChosenOut;
}

const MAX_CANDIDATES = 14;

/** What the page's own subtitle track is checked with: the track itself, in full (the words are compared too). */
export interface TrackToVerify {
  lang?: string;
  cues: Cue[];
}

export interface TrackCheckResponse extends TrackVerdict {
  /** Where the best-fitting file came from, for the popup's details. */
  against?: { site: string; name: string; lang?: string };
}

/** Two lines from the middle of the subtitles, so a version can be judged at a glance. */
export function previewOf(cues: readonly Cue[]): string {
  if (cues.length === 0) return "";
  const from = Math.floor(cues.length / 2);
  return cues
    .slice(from, from + 3)
    .flatMap((c) => c.text.split("\n"))
    .map((l) => l.replace(/<[^>]+>/g, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("\n");
}

const timingOf = (f: TitleFound): TimingKind => (f.sync?.alreadyInSync ? "in-sync" : f.sync?.applied ? "adjusted" : "uncertain");

function fitOf(c: RankedCandidate, kind: "movie" | "episode"): CandidateOut["fit"] {
  if (kind === "movie") return c.releaseMatch >= SAME_RELEASE_SCORE ? "other" : "film";
  return c.episode !== undefined ? "episode" : "pack";
}

/** The search is cheap to repeat but a download is not: what was fetched for one question stays for a few minutes. */
export class TitleSearchService {
  private readonly last = new Map<string, { at: number; result: FindByTitleResult; found: Map<string, TitleFound>; failed: Map<string, string> }>();

  constructor(
    private readonly deps: TitleSearchDeps,
    private readonly env: { workDir: () => string; env: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => number; ttlMs?: number },
  ) {}

  private now(): number {
    return (this.env.now ?? Date.now)();
  }

  private signature(r: TitleRequest): string {
    const ref = r.reference?.length ? createHash("sha1").update(JSON.stringify([r.reference.length, r.reference[0], r.reference[r.reference.length - 1], r.reference[Math.floor(r.reference.length / 2)]])).digest("hex").slice(0, 10) : "";
    return `${r.title.toLowerCase()}|${r.imdbId ?? ""}|${r.year ?? ""}|${r.season ?? ""}|${r.episode ?? ""}|${r.lang}|${(r.sourceLangs ?? []).join(",")}|${ref}`;
  }

  private prune(): void {
    const ttl = this.env.ttlMs ?? 15 * 60_000;
    for (const [k, v] of this.last) if (this.now() - v.at > ttl) this.last.delete(k);
    while (this.last.size > 12) this.last.delete(this.last.keys().next().value as string);
  }

  /** The files the sites hold for a title, downloaded once and kept for a few minutes: the pool a page track is checked against. */
  private readonly pools = new Map<string, { at: number; result: FindByTitleResult; found: TitleFound[] }>();

  /**
   * Is the subtitle track that came with the page really for this video? Free (no model, no account): the human-made
   * files the subtitle sites hold for exactly this title / season / episode are compared with it by timing and, in the same
   * language, by wording (core verifyTrack). The same search serves every track of the page.
   */
  async verify(req: TitleRequest, track: TrackToVerify, signal?: AbortSignal): Promise<TrackCheckResponse> {
    const ttl = this.env.ttlMs ?? 15 * 60_000;
    for (const [k, v] of this.pools) if (this.now() - v.at > ttl) this.pools.delete(k);
    while (this.pools.size > 6) this.pools.delete(this.pools.keys().next().value as string);
    const sig = this.signature({ ...req, reference: undefined });
    let entry = this.pools.get(sig);
    if (!entry) {
      const q: TitleQuery = { title: req.title, ...(req.imdbId ? { imdbId: req.imdbId } : {}), ...(req.year ? { year: req.year } : {}), ...(req.season !== undefined ? { season: req.season } : {}), ...(req.episode !== undefined ? { episode: req.episode } : {}), ...(req.durationSec ? { durationSec: req.durationSec } : {}) };
      const result = await this.deps.find(q, {
        targetLang: req.lang,
        ...(req.sourceLangs ? { sourceLangs: req.sourceLangs } : {}),
        ...(req.pageLang ? { pageLang: req.pageLang } : {}),
        workDir: this.env.workDir(),
        env: this.env.env,
        ...(this.env.fetch ? { fetch: this.env.fetch } : {}),
        ...(signal ? { signal } : {}),
        fetchAll: true,
        maxDownloads: 5,
      });
      entry = { at: this.now(), result, found: result.found };
      this.pools.set(sig, entry);
    }
    const kind = entry.result.query.kind;
    const meta = new Map(entry.result.search.candidates.map((c) => [candidateKey(c), c]));
    const verdict = verifyTrack(
      track.cues,
      track.lang,
      entry.found.map((f) => {
        const c = meta.get(f.key);
        return { key: f.key, lang: f.lang, cues: f.cues, exact: c ? fitOf(c, kind) === "episode" || fitOf(c, kind) === "film" : false };
      }),
    );
    const src = verdict.best ? entry.found.find((f) => f.key === verdict.best?.key) : undefined;
    return { ...verdict, ...(src ? { against: { site: src.source.providerName, name: src.source.name, ...(src.lang ? { lang: src.lang } : {}) } } : {}) };
  }

  async find(req: TitleRequest, signal?: AbortSignal): Promise<TitleResponse> {
    this.prune();
    const sig = this.signature(req);
    const reference: Cue[] | undefined = req.reference?.length ? req.reference.map(([start, end, chars], i) => ({ id: i + 1, start, end, text: "x".repeat(Math.max(1, Math.min(300, chars))) })) : undefined;
    const q: TitleQuery = { title: req.title, ...(req.imdbId ? { imdbId: req.imdbId } : {}), ...(req.year ? { year: req.year } : {}), ...(req.season !== undefined ? { season: req.season } : {}), ...(req.episode !== undefined ? { episode: req.episode } : {}), ...(req.durationSec ? { durationSec: req.durationSec } : {}) };
    const opts: FindByTitleOptions = {
      targetLang: req.lang,
      ...(req.sourceLangs ? { sourceLangs: req.sourceLangs } : {}),
      ...(req.pageLang ? { pageLang: req.pageLang } : {}),
      workDir: this.env.workDir(),
      env: this.env.env,
      ...(this.env.fetch ? { fetch: this.env.fetch } : {}),
      ...(reference ? { reference } : {}),
      ...(signal ? { signal } : {}),
    };

    const previews = req.previews ?? 0;
    const wantPicked = (req.pick ?? []).filter(Boolean);
    let entry = this.last.get(sig);
    // search when nothing is remembered, or when the list wants previews and not enough of the files were downloaded yet
    const short = entry && previews > 0 && entry.found.size + entry.failed.size < Math.min(previews, entry.result.search.candidates.length);
    if (!entry || short) {
      const result = await this.deps.find(q, { ...opts, ...(previews > 0 ? { fetchAll: true, maxDownloads: previews } : {}) });
      const found = new Map(entry?.found ?? []);
      for (const f of result.found) found.set(f.key, f);
      const failed = new Map(entry?.failed ?? []);
      for (const t of result.tried) {
        if (t.ok) continue;
        const c = result.search.candidates.find((x) => x.provider === t.provider && x.name === t.name);
        if (c) failed.set(candidateKey(c), t.reason ?? "could not be used");
      }
      entry = { at: this.now(), result, found, failed };
      this.last.set(sig, entry);
    }

    // the person (or "try the next one") asked for particular files: use what was downloaded, fetch the rest
    let chosen: TitleFound | undefined;
    for (const key of wantPicked) {
      let f = entry.found.get(key);
      if (!f && !entry.failed.has(key)) {
        const c = entry.result.search.candidates.find((x) => candidateKey(x) === key);
        if (c) {
          try {
            f = await this.deps.prepare(c, entry.result.search, { ...opts, ...(q.durationSec ? { durationSec: q.durationSec } : {}) });
          } catch {
            // the link may have gone stale (Subs.Sab.bz links carry a session): ask the sites again for just this file
            const again = await this.deps.find(q, { ...opts, only: [key] });
            f = again.found[0];
            if (!f) entry.failed.set(key, again.tried.find((t) => !t.ok)?.reason ?? "could not be downloaded");
          }
          if (f) entry.found.set(key, f);
        }
      }
      if (f) {
        chosen = f;
        break;
      }
    }
    // in the search's own order, so ties go to the better-ranked file
    if (!wantPicked.length) chosen = pickBestByTitle(entry.result.search.candidates.map((c) => entry!.found.get(candidateKey(c))).filter((f): f is TitleFound => Boolean(f)));

    return this.respond(req, entry.result, entry.found, entry.failed, chosen);
  }

  private respond(req: TitleRequest, r: FindByTitleResult, found: Map<string, TitleFound>, failed: Map<string, string>, chosen: TitleFound | undefined): TitleResponse {
    const kind = r.query.kind;
    const candidates: CandidateOut[] = r.search.candidates.slice(0, MAX_CANDIDATES).map((c) => {
      const key = candidateKey(c);
      const f = found.get(key);
      const lang = f?.lang ?? c.lang;
      const out: CandidateOut = {
        id: key,
        site: c.providerName,
        name: c.name,
        ...(lang ? { lang } : {}),
        ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}),
        fit: fitOf(c, kind),
        needsTranslation: f ? f.needsTranslation : Boolean(lang && lang !== req.lang),
        hearingImpaired: c.hearingImpaired,
        machineTranslated: c.machineTranslated,
        ...(c.downloads !== undefined ? { downloads: c.downloads } : {}),
        state: f ? "ready" : failed.has(key) ? "failed" : "pending",
      };
      if (failed.has(key)) out.reason = failed.get(key) as string;
      if (f) {
        out.timing = timingOf(f);
        out.timingBasis = f.timingBasis;
        if (f.sync) {
          out.offsetMs = Math.round(f.sync.estimate.offsetMs);
          out.confidence = Math.round(f.sync.estimate.confidence * 100) / 100;
        }
        out.preview = previewOf(f.cues);
        out.lines = f.cues.length;
      }
      if (chosen && chosen.key === key) out.chosen = true;
      return out;
    });
    const idn = r.search.identity;
    const resp: TitleResponse = {
      outcome: r.outcome,
      searchedAt: r.searchedAt,
      lang: req.lang,
      query: { title: req.title, ...(req.year ? { year: req.year } : {}), ...(req.season !== undefined ? { season: req.season } : {}), ...(req.episode !== undefined ? { episode: req.episode } : {}), kind },
      identity: { ...(idn.imdbId ? { imdbId: idn.imdbId } : {}), ...(idn.title ? { title: idn.title } : {}), ...(idn.year ? { year: idn.year } : {}) },
      sources: r.search.reports.filter((x) => x.status !== "skipped").map((x) => ({ name: x.name, status: x.status, count: x.count })),
      candidates,
    };
    if (!chosen && (req.pick?.length ?? 0) > 0) resp.outcome = "no-usable-file";
    if (chosen) {
      resp.outcome = "found";
      resp.chosen = {
        id: chosen.key,
        lang: chosen.lang,
        languageMeasured: chosen.languageMeasured,
        needsTranslation: chosen.needsTranslation,
        site: chosen.source.providerName,
        name: chosen.source.name,
        ...(chosen.source.pageUrl ? { pageUrl: chosen.source.pageUrl } : {}),
        timing: timingOf(chosen),
        timingBasis: chosen.timingBasis,
        timingUncertain: chosen.timingUncertain,
        ...(chosen.sync ? { offsetMs: Math.round(chosen.sync.estimate.offsetMs), ratio: chosen.sync.estimate.ratio, confidence: Math.round(chosen.sync.estimate.confidence * 100) / 100 } : {}),
        cues: chosen.cues.map((c) => ({ start: c.start, end: c.end, text: c.text })),
      };
    }
    return resp;
  }
}

/** The page's track as the extension sends it: [{start, end, text}], bounded. undefined when it is not a usable list. */
export function parseTrackToVerify(raw: unknown): TrackToVerify | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.cues)) return undefined;
  const cues: Cue[] = [];
  for (const row of o.cues.slice(0, 8000)) {
    if (!row || typeof row !== "object") continue;
    const c = row as Record<string, unknown>;
    const start = c.start;
    const end = c.end;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 8 * 3600_000) continue;
    cues.push({ id: cues.length + 1, start: Math.round(start), end: Math.round(end), text: typeof c.text === "string" ? c.text.slice(0, 400) : "" });
  }
  if (cues.length === 0) return undefined;
  const lang = normalizeLangCode(typeof o.lang === "string" ? o.lang : undefined);
  return { cues, ...(lang ? { lang } : {}) };
}

/** Clean what the extension sent: bounded sizes, plain numbers, a real language code. */
export function parseTitleRequest(body: Record<string, unknown>, defaultLang: string): TitleRequest | undefined {
  const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (!title) return undefined;
  const int = (v: unknown, lo: number, hi: number): number | undefined => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
    return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
  };
  const lang = normalizeLangCode(typeof body.lang === "string" ? body.lang : undefined) ?? defaultLang;
  const out: TitleRequest = { title, lang };
  const pageLang = normalizeLangCode(typeof body.pageLang === "string" ? body.pageLang.split(/[-_]/)[0] : undefined);
  if (pageLang) out.pageLang = pageLang;
  const year = int(body.year, 1880, 2100);
  const season = int(body.season, 0, 99);
  const episode = int(body.episode, 0, 999);
  if (year !== undefined) out.year = year;
  if (typeof body.imdbId === "string" && /^tt\d{6,9}$/.test(body.imdbId.trim())) out.imdbId = body.imdbId.trim();
  if (season !== undefined) out.season = season;
  if (episode !== undefined) out.episode = episode;
  if (Array.isArray(body.sourceLangs)) {
    const list = body.sourceLangs.map((l) => (l === "original" ? "original" : normalizeLangCode(String(l)))).filter((l): l is string => Boolean(l));
    if (list.length) out.sourceLangs = list.slice(0, 5);
  }
  const dur = typeof body.durationSec === "number" && Number.isFinite(body.durationSec) && body.durationSec > 30 && body.durationSec < 6 * 3600 ? Math.round(body.durationSec) : undefined;
  if (dur) out.durationSec = dur;
  if (Array.isArray(body.reference)) {
    const ref: Array<[number, number, number]> = [];
    for (const row of body.reference.slice(0, 8000)) {
      if (!Array.isArray(row)) continue;
      const [s, e, n] = row as unknown[];
      if (typeof s === "number" && typeof e === "number" && Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e > s && e < 8 * 3600_000) ref.push([Math.round(s), Math.round(e), typeof n === "number" && n > 0 ? Math.min(300, Math.round(n)) : 20]);
    }
    if (ref.length) out.reference = ref;
  }
  if (Array.isArray(body.pick)) out.pick = body.pick.filter((p): p is string => typeof p === "string" && p.length < 200).slice(0, 6);
  const previews = int(body.previews, 0, 12);
  if (previews) out.previews = previews;
  return out;
}
