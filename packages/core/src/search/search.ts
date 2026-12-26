import { type ExternalExtractor, parseSubtitleFile, pickEntry, unpackSubtitleFiles } from "./archive.js";
import { type CleanOptions, type CleanStats, type LangGuess, cleanCues, detectLanguage, languageAgrees } from "./clean.js";
import { type TitleMatch, fetchMeta, lookupImdb } from "./cinemeta.js";
import { lookupWikidata, wikidataLangs } from "./wikidata.js";
import { SearchTimeoutError } from "./http.js";
import { openSubtitlesLegacy } from "./providers/opensubtitles-legacy.js";
import { subsSabBz } from "./providers/sabbz.js";
import { stremioOpenSubtitles } from "./providers/stremio.js";
import { subsunacs } from "./providers/subsunacs.js";
import { yifySubtitles } from "./providers/yify.js";
import { parseReleaseName } from "./filename.js";
import { type RankedCandidate, rankCandidates } from "./rank.js";
import type { Candidate, ProviderContext, ProviderReport, SearchQuery, SubtitleProvider } from "./types.js";
import type { Cue } from "../types.js";

/** Every provider that was verified to work without an account (2026-10-15), in the order they are tried. */
export function defaultProviders(): SubtitleProvider[] {
  return [stremioOpenSubtitles(), openSubtitlesLegacy(), yifySubtitles(), subsSabBz(), subsunacs()];
}

export interface SearchOptions {
  /** The language the user wants, ISO 639-1. Required: nothing is assumed. */
  targetLang: string;
  /**
   * Languages worth translating from when the target language has nothing, in order.
   * "original" stands for the film's original language (guessed from its production country).
   * Default ["en", "original"].
   */
  sourceLangs?: string[];
  providers?: SubtitleProvider[];
  fetch?: typeof fetch;
  /** Timeout of one HTTP call, ms. Default 12000. */
  timeoutMs?: number;
  /** Timeout of a whole provider search, ms. Default 2.5 x timeoutMs. */
  providerTimeoutMs?: number;
  signal?: AbortSignal;
  userAgent?: string;
  languageFirst?: boolean;
  wantHearingImpaired?: boolean;
  onProgress?: (message: string) => void;
  /**
   * The language of the page the title came from (ISO 639-1). When Cinemeta (English and original names only) finds no
   * IMDb id, Wikidata is asked in this language (and in the one the title's letters suggest): "Матрицата" is The Matrix.
   */
  pageLang?: string;
  /** false: never ask Wikidata (tests that must not touch the network). Default true. */
  wikidata?: boolean;
}

export type SearchOutcome = "found" | "nothing-found" | "sources-unavailable";

export interface VideoIdentity {
  imdbId?: string;
  title?: string;
  year?: number;
  season?: number;
  episode?: number;
  kind: "movie" | "episode";
  /** How the IMDb id was found. */
  via: "fingerprint" | "title" | "provided" | "none";
  /** Original-language guess (ISO 639-1) from the production country. */
  originalLang?: string;
  country?: string;
  /** Set when the file name and the file hash pointed at different titles (the hash wins). */
  conflict?: string;
}

export interface SearchResult {
  /** ISO timestamp of when this search ran: store it with the video to know when to search again. */
  searchedAt: string;
  outcome: SearchOutcome;
  targetLang: string;
  /** Languages searched for: the target first, then the resolved fallbacks. */
  wantedLangs: string[];
  identity: VideoIdentity;
  query: SearchQuery;
  reports: ProviderReport[];
  /** Ranked best first. Empty when nothing was found. */
  candidates: RankedCandidate[];
}

function makeCtx(o: SearchOptions): ProviderContext {
  const ctx: ProviderContext = { fetch: o.fetch ?? ((...a) => globalThis.fetch(...a)), timeoutMs: o.timeoutMs ?? 12_000 };
  if (o.signal) ctx.signal = o.signal;
  if (o.userAgent) ctx.userAgent = o.userAgent;
  return ctx;
}

async function runProvider(p: SubtitleProvider, q: SearchQuery, ctx: ProviderContext, o: SearchOptions, label = p.name): Promise<{ report: ProviderReport; found: Candidate[] }> {
  const t0 = Date.now();
  const ac = new AbortController();
  const limit = o.providerTimeoutMs ?? Math.round(ctx.timeoutMs * 2.5);
  // The abort tells a well-behaved provider to stop; the race makes sure a stuck one cannot hold the whole search.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new SearchTimeoutError(p.id));
    }, limit);
  });
  const signal = o.signal ? AbortSignal.any([o.signal, ac.signal]) : ac.signal;
  try {
    const found = await Promise.race([p.search(q, { ...ctx, signal }), deadline]);
    return { report: { provider: p.id, name: label, status: "ok", count: found.length, ms: Date.now() - t0 }, found };
  } catch (e) {
    const timedOut = (ac.signal.aborted && !o.signal?.aborted) || e instanceof SearchTimeoutError;
    return {
      report: { provider: p.id, name: label, status: timedOut ? "timeout" : "error", count: 0, ms: Date.now() - t0, detail: timedOut ? "no answer in time" : (e as Error).message },
      found: [],
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Fingerprint-matched candidates vote for the title (the hash is exact, so it beats a file name). */
function identityFromHash(found: readonly Candidate[]): Partial<VideoIdentity> | undefined {
  const votes = new Map<string, { n: number; c: Candidate }>();
  for (const c of found) {
    if (!c.fingerprintMatch || !c.imdbId) continue;
    const key = `${c.imdbId}|${c.season ?? ""}|${c.episode ?? ""}`;
    const v = votes.get(key);
    if (v) v.n += 1;
    else votes.set(key, { n: 1, c });
  }
  const top = [...votes.values()].sort((a, b) => b.n - a.n)[0];
  if (!top) return undefined;
  const out: Partial<VideoIdentity> = { imdbId: top.c.imdbId, kind: top.c.season !== undefined ? "episode" : "movie" };
  if (top.c.title) out.title = top.c.title;
  if (top.c.season !== undefined) out.season = top.c.season;
  if (top.c.episode !== undefined) out.episode = top.c.episode;
  if (top.c.year !== undefined) out.year = top.c.year;
  return out;
}

/**
 * Find subtitles for a video, by fingerprint and by name, across the providers,
 * in parallel with time limits. Identification comes first (file hash through
 * OpenSubtitles, else the title through Cinemeta), then every provider that can
 * use what is known is asked at once. Never throws for a failed source: the
 * reports say which sources answered.
 */
export async function searchSubtitles(video: Omit<SearchQuery, "langs">, o: SearchOptions): Promise<SearchResult> {
  const searchedAt = new Date().toISOString();
  const providers = o.providers ?? defaultProviders();
  const ctx = makeCtx(o);
  const say = o.onProgress ?? (() => {});
  const reports: ProviderReport[] = [];
  const sourceLangsRaw = o.sourceLangs ?? ["en", "original"];
  const q: SearchQuery = { ...video, langs: [] };
  const idn: VideoIdentity = { kind: q.season !== undefined || q.episode !== undefined ? "episode" : "movie", via: "none" };
  if (q.title) idn.title = q.title;
  if (q.year !== undefined) idn.year = q.year;
  if (q.season !== undefined) idn.season = q.season;
  if (q.episode !== undefined) idn.episode = q.episode;
  if (q.imdbId) {
    idn.imdbId = q.imdbId;
    idn.via = "provided";
  }

  // Stage 1: identify. The hash goes to the one source that can answer from the hash alone; the title goes to Cinemeta.
  const hashProvider = providers.find((p) => p.id === "opensubtitles-legacy");
  const stage1: Array<Promise<void>> = [];
  let hashFound: Candidate[] = [];
  let hashDone = false;
  if (q.hash && q.size && hashProvider) {
    say("Looking the file up by its hash...");
    stage1.push(
      runProvider(hashProvider, { hash: q.hash, size: q.size, langs: [] }, ctx, o, `${hashProvider.name} [file hash]`).then((r) => {
        reports.push(r.report);
        hashFound = r.found;
        hashDone = r.report.status === "ok";
      }),
    );
  }
  let titleMatch: TitleMatch | undefined;
  let titleError: string | undefined;
  const nameUsable = q.title && (q.season !== undefined || q.year !== undefined || (q.release?.reliable ?? true));
  if (!q.imdbId && nameUsable) {
    say("Looking the title up...");
    stage1.push(
      lookupImdb(ctx, { title: q.title!, altTitle: q.release?.altTitle, year: q.year, kind: q.season !== undefined || q.episode !== undefined ? "series" : "movie" })
        .then((m) => {
          titleMatch = m;
        })
        .catch((e: unknown) => {
          titleError = (e as Error).message;
        }),
    );
  }
  await Promise.all(stage1);
  if (titleError) reports.push({ provider: "cinemeta", name: "Cinemeta (title to IMDb id)", status: "error", count: 0, ms: 0, detail: titleError });
  else if (!q.imdbId && nameUsable) reports.push({ provider: "cinemeta", name: "Cinemeta (title to IMDb id)", status: "ok", count: titleMatch ? 1 : 0, ms: 0 });
  // Cinemeta reads English and original names only: a title in another language (or letters) is asked of Wikidata, in the
  // page's language. Only the title and the language are sent (see wikidata.ts).
  const wdLangs = !q.imdbId && nameUsable && !titleMatch && o.wikidata !== false ? wikidataLangs(q.title!, o.pageLang) : [];
  if (wdLangs.length && !(q.hash && hashFound.some((c) => c.fingerprintMatch))) {
    const t0 = Date.now();
    let wdError: string | undefined;
    for (const lang of wdLangs) {
      try {
        titleMatch = await lookupWikidata(ctx, { title: q.title!, lang, ...(q.year !== undefined ? { year: q.year } : {}), kind: q.season !== undefined || q.episode !== undefined ? "series" : "movie" });
      } catch (e) {
        wdError = (e as Error).message;
      }
      if (titleMatch) break;
    }
    reports.push({ provider: "wikidata", name: "Wikidata (title to IMDb id)", status: titleMatch || !wdError ? "ok" : "error", count: titleMatch ? 1 : 0, ms: Date.now() - t0, ...(wdError && !titleMatch ? { detail: wdError } : {}) });
  }

  const fromHash = identityFromHash(hashFound);
  if (fromHash?.imdbId) {
    // The hash database has wrong attachments (famous test files carry subtitles of unrelated films): the title most
    // fingerprint hits agree on wins, and hits for another title stop counting as exact matches.
    for (const c of hashFound) {
      if (c.fingerprintMatch && c.imdbId && c.imdbId !== fromHash.imdbId) {
        c.fingerprintMatch = false;
        c.idMatch = false;
      }
    }
    if (titleMatch && titleMatch.imdbId !== fromHash.imdbId) idn.conflict = `file name says ${titleMatch.imdbId}, file hash says ${fromHash.imdbId}`;
    Object.assign(idn, fromHash, { via: "fingerprint" });
    q.imdbId = fromHash.imdbId;
    if (fromHash.season !== undefined) q.season = fromHash.season;
    if (fromHash.episode !== undefined) q.episode = fromHash.episode;
    if (fromHash.year !== undefined && q.year === undefined) q.year = fromHash.year;
  } else if (titleMatch) {
    let m = titleMatch;
    if (sourceLangsRaw.includes("original")) m = await fetchMeta(ctx, m);
    q.imdbId = m.imdbId;
    idn.imdbId = m.imdbId;
    idn.via = "title";
    idn.title = m.title;
    if (m.year !== undefined && idn.year === undefined) idn.year = m.year;
    if (m.country) idn.country = m.country;
    if (m.originalLang) idn.originalLang = m.originalLang;
  }
  if (idn.imdbId && !idn.originalLang && sourceLangsRaw.includes("original") && idn.via === "fingerprint") {
    const m = await fetchMeta(ctx, { imdbId: idn.imdbId, title: idn.title ?? "", type: idn.kind === "episode" ? "series" : "movie", confidence: 1 });
    if (m.country) idn.country = m.country;
    if (m.originalLang) idn.originalLang = m.originalLang;
  }

  const wanted: string[] = [o.targetLang];
  for (const l of sourceLangsRaw) {
    const lang = l === "original" ? idn.originalLang : l;
    if (lang && !wanted.includes(lang)) wanted.push(lang);
  }
  q.langs = wanted;

  // Stage 2: every provider that can use what we know, at once.
  say(`Searching ${providers.length} sources...`);
  const jobs: Array<Promise<{ report: ProviderReport; found: Candidate[] }>> = [];
  for (const p of providers) {
    if (p.languages && !p.languages.some((l) => wanted.includes(l))) {
      reports.push({ provider: p.id, name: p.name, status: "skipped", count: 0, ms: 0, detail: `serves ${p.languages.join(", ")} only` });
      continue;
    }
    const pq: SearchQuery = hashDone && p.id === hashProvider?.id ? { ...q, hash: undefined, size: undefined } : q;
    if (!p.canSearch(pq) || (p.id === hashProvider?.id && hashDone && !pq.imdbId && !pq.title)) {
      reports.push({ provider: p.id, name: p.name, status: "skipped", count: 0, ms: 0, detail: "nothing to search with" });
      continue;
    }
    jobs.push(runProvider(p, pq, ctx, o));
  }
  const done = await Promise.all(jobs);
  const all: Candidate[] = [...hashFound];
  for (const d of done) {
    reports.push(d.report);
    all.push(...d.found);
  }

  // Merge duplicates (a file found by hash AND by id keeps its fingerprint flag), drop other languages, rank.
  const merged = new Map<string, Candidate>();
  for (const c of all) {
    // The same OpenSubtitles file shows up through the Stremio add-on and the legacy API: keep one copy (the one with more detail).
    const osId = c.pageUrl ? /opensubtitles\.org\/\w+\/subtitles\/(\d+)/.exec(c.pageUrl)?.[1] : undefined;
    const key = osId ? `os:${osId}` : `${c.provider}:${c.id}`;
    const old = merged.get(key);
    if (!old || (c.fingerprintMatch && !old.fingerprintMatch) || (c.fingerprintMatch === old.fingerprintMatch && c.downloads !== undefined && old.downloads === undefined)) {
      merged.set(key, c.fingerprintMatch || !old ? c : { ...c, fingerprintMatch: old.fingerprintMatch || c.fingerprintMatch });
    }
  }
  const usable = [...merged.values()].filter((c) => c.lang !== undefined && wanted.includes(c.lang));
  const ranked = rankCandidates(usable, q, {
    targetLang: o.targetLang,
    sourceLangs: wanted.slice(1),
    ...(o.languageFirst !== undefined ? { languageFirst: o.languageFirst } : {}),
    ...(o.wantHearingImpaired !== undefined ? { wantHearingImpaired: o.wantHearingImpaired } : {}),
  });

  const attempted = reports.filter((r) => r.status !== "skipped");
  const outcome: SearchOutcome = ranked.length > 0 ? "found" : attempted.length > 0 && attempted.every((r) => r.status === "error" || r.status === "timeout") ? "sources-unavailable" : "nothing-found";
  return { searchedAt, outcome, targetLang: o.targetLang, wantedLangs: wanted, identity: idn, query: q, reports, candidates: ranked };
}

// --------------------------------------------------------------- downloading

export interface FetchedSubtitle {
  candidate: RankedCandidate;
  cues: Cue[];
  /** The file as downloaded (after unpacking), decoded to text. */
  text: string;
  entryName: string;
  /** Language measured from the text; undefined when the file is too short to tell. */
  detected?: LangGuess;
  /** False when the measured language disagrees with the language the source claimed. */
  languageOk: boolean;
  clean: CleanStats;
}

export interface FetchOptions {
  /** Extracts RAR/7z archives (Node supplies one). */
  extract?: ExternalExtractor;
  clean?: CleanOptions;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  userAgent?: string;
  season?: number;
  episode?: number;
  /** The video's own release name, to choose the right file inside a season pack. */
  release?: SearchQuery["release"];
}

/** Download one candidate, unpack it, parse it, clean it, and check its language from the text. */
export async function fetchCandidate(c: RankedCandidate, providers: readonly SubtitleProvider[], o: FetchOptions = {}): Promise<FetchedSubtitle> {
  const p = providers.find((x) => x.id === c.provider);
  if (!p) throw new Error(`unknown provider ${c.provider}`);
  const ctx = makeCtx({ targetLang: "", ...o });
  const file = await p.download(c, ctx);
  const entries = await unpackSubtitleFiles(file, o.extract);
  if (entries.length === 0) throw new Error("the download contained no subtitle file");
  const entry = pickEntry(entries, { season: o.season, episode: o.episode, release: o.release, lang: c.lang }) ?? entries[0]!;
  if (o.episode !== undefined && entries.length > 1) {
    // A season pack must hold the episode we want; never settle for the closest other one.
    const p = parseReleaseName(entry.name);
    const wrongEpisode = p.episode !== undefined && p.episode !== o.episode;
    const wrongSeason = p.season !== undefined && o.season !== undefined && p.season !== o.season;
    if (wrongEpisode || wrongSeason) throw new Error(`the archive has no file for season ${o.season ?? "?"} episode ${o.episode}`);
  }
  const parsed = parseSubtitleFile(entry, { lang: c.lang, ...(c.encoding ? { encoding: c.encoding } : {}) }, c.fps);
  if (parsed.cues.length === 0) throw new Error(`could not read any subtitles from ${entry.name}`);
  const { cues, stats } = cleanCues(parsed.cues, o.clean);
  const detected = detectLanguage(cues.map((x) => x.text).join("\n"));
  const languageOk = languageAgrees(c.lang, detected);
  const out: FetchedSubtitle = { candidate: c, cues, text: parsed.text, entryName: entry.name, languageOk, clean: stats };
  if (detected) out.detected = detected;
  return out;
}
