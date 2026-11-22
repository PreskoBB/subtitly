import { join } from "node:path";
import { alignToReference, usableReference } from "../search/ref-align.js";
import { type RankedCandidate } from "../search/rank.js";
import { type FetchedSubtitle, type SearchOptions, type SearchResult, defaultProviders, fetchCandidate, searchSubtitles } from "../search/search.js";
import type { SearchQuery, SubtitleProvider } from "../search/types.js";
import { writeSrt } from "../formats/index.js";
import type { Cue } from "../types.js";
import { type FindOutcome, type FoundSubtitle, type TriedCandidate, archiveExtractor } from "./find.js";
import type { SyncResult } from "./sync.js";

/**
 * findSubtitlesByTitle(): the same free search as findSubtitles(), for a video that is not a file on this PC (a web
 * page's video). All that is known is what the page says: a title, a year, a season and an episode. The sources are
 * asked by title (series: through Cinemeta to the IMDb id, then exactly that season and episode), the answers are
 * ranked and cleaned like for a file, and the language is measured from the text.
 *
 * There is no audio to check the timing against. If the page has ANY subtitle track, `reference`, its on/off pattern
 * is matched against the found file (shift + frame-rate ratio, see search/ref-align.ts). Without one, the timing is
 * reported as unchecked and the caller shows the earlier / later buttons.
 */

export interface TitleQuery {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  /** When the page names it (JSON-LD, a link): skips the title lookup. For an episode this is the SERIES id. */
  imdbId?: string;
  /** Length of the page's video, seconds: a subtitle whose last line is far past it belongs to something else. */
  durationSec?: number;
}

export interface FindByTitleOptions extends Omit<SearchOptions, "providers"> {
  providers?: SubtitleProvider[];
  /** Where temporary files (archive extraction) go. Default $SUBTITLY_WORK_DIR or ./.subtitly-work. */
  workDir?: string;
  /** How many candidates may be downloaded. Default 4. */
  maxDownloads?: number;
  /** false (default): stop at the first file that is good enough. true: download up to maxDownloads (the version picker). */
  fetchAll?: boolean;
  /** Download only these candidates ("provider:id"), whatever their rank. */
  only?: readonly string[];
  stripHearingImpaired?: boolean;
  /** The page's own subtitle track (any language): the found file is timed against it. */
  reference?: readonly Cue[];
  env?: NodeJS.ProcessEnv;
}

/** A subtitle that was downloaded and read, with how its timing was settled. */
export interface TitleFound extends FoundSubtitle {
  /** "provider:id" of the candidate. */
  key: string;
  /** What the timing was checked against: the page's own track, or nothing. */
  timingBasis: "reference" | "none";
  /** The last line is plausible for the page's video length (true when the length is not known). */
  coverageOk: boolean;
}

export interface FindByTitleResult {
  searchedAt: string;
  outcome: FindOutcome;
  query: TitleQuery & { kind: "movie" | "episode" };
  search: SearchResult;
  /** Everything that was downloaded and is usable, best first. */
  found: TitleFound[];
  best?: TitleFound;
  tried: TriedCandidate[];
}

export const candidateKey = (c: { provider: string; id: string }): string => `${c.provider}:${c.id}`;

/** Last line against the video length: a different episode, a different cut, or a part of a pack shows up here. */
const COVERAGE_RANGE: readonly [number, number] = [0.5, 1.25];

function accepted(f: TitleFound): boolean {
  return Boolean(f.sync && (f.sync.applied || f.sync.alreadyInSync));
}

/**
 * Which downloaded file to use: a file in the target language before one that needs translating, a plausible length
 * before an implausible one, a file whose timing matches the page's track before one that could not be checked; ties
 * keep the search ranking.
 */
export function pickBestByTitle(usable: readonly TitleFound[], opts: { languageFirst?: boolean } = {}): TitleFound | undefined {
  const languageFirst = opts.languageFirst ?? true;
  const key = (f: TitleFound): number[] => [languageFirst && f.needsTranslation ? 1 : 0, f.coverageOk ? 0 : 1, accepted(f) ? 0 : 1];
  const rank = new Map(usable.map((f, i) => [f, i]));
  return [...usable].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number);
    return (rank.get(a) as number) - (rank.get(b) as number);
  })[0];
}

function workDirOf(o: FindByTitleOptions): string {
  return o.workDir ?? o.env?.SUBTITLY_WORK_DIR ?? process.env.SUBTITLY_WORK_DIR ?? join(process.cwd(), ".subtitly-work");
}

export function titleSearchQuery(q: TitleQuery): Omit<SearchQuery, "langs"> {
  const out: Omit<SearchQuery, "langs"> = { title: q.title.trim() };
  if (q.year !== undefined) out.year = q.year;
  if (q.season !== undefined) out.season = q.season;
  if (q.episode !== undefined) out.episode = q.episode;
  if (q.imdbId) out.imdbId = q.imdbId;
  if (q.durationSec) out.durationSec = q.durationSec;
  return out;
}

/** Download, clean and time one candidate. Throws for a file that cannot be used; the message says why. */
export async function prepareTitleCandidate(
  c: RankedCandidate,
  search: Pick<SearchResult, "query">,
  providers: readonly SubtitleProvider[],
  o: Pick<FindByTitleOptions, "targetLang" | "reference" | "stripHearingImpaired" | "fetch" | "timeoutMs" | "userAgent" | "signal" | "workDir" | "env"> & { durationSec?: number },
): Promise<TitleFound> {
  const env = o.env ?? process.env;
  const got: FetchedSubtitle = await fetchCandidate(c, providers, {
    extract: archiveExtractor(workDirOf(o), env),
    ...(o.stripHearingImpaired ? { clean: { stripHearingImpaired: true } } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.userAgent ? { userAgent: o.userAgent } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
    ...(search.query.season !== undefined ? { season: search.query.season } : {}),
    ...(search.query.episode !== undefined ? { episode: search.query.episode } : {}),
  });
  if (!got.languageOk) throw new Error(`labelled ${c.lang} but the text reads as ${got.detected?.lang}`);
  if (got.cues.length < 8) throw new Error(`only ${got.cues.length} subtitle lines`);
  const lang = got.detected && got.detected.confidence >= 0.25 ? got.detected.lang : (c.lang ?? o.targetLang);
  const found: TitleFound = {
    key: candidateKey(c),
    candidate: c,
    source: { provider: c.provider, providerName: c.providerName, ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}), downloadUrl: c.downloadUrl, name: c.name, ...(c.uploader ? { uploader: c.uploader } : {}) },
    lang,
    languageMeasured: Boolean(got.detected && got.detected.confidence >= 0.25),
    needsTranslation: lang !== o.targetLang,
    cues: got.cues,
    srt: "",
    clean: got.clean,
    timingUncertain: true,
    timingBasis: "none",
    coverageOk: true,
  };
  if (o.durationSec && o.durationSec > 0) {
    const last = got.cues[got.cues.length - 1]!.end / 1000;
    found.coverage = last / o.durationSec;
    found.coverageOk = found.coverage >= COVERAGE_RANGE[0] && found.coverage <= COVERAGE_RANGE[1];
  }
  if (o.reference && usableReference(o.reference)) {
    const al = alignToReference(o.reference, got.cues);
    // the shape of a SyncResult, so everything that reads a found file's sync (the app, the CLI) reads this one too
    const sync: SyncResult = { cues: al.cues, estimate: al.estimate, applied: al.applied, alreadyInSync: al.alreadyInSync, timingUncertain: al.timingUncertain, analysisMs: 0, analysedSec: 0 };
    found.sync = sync;
    found.cues = al.cues;
    found.timingUncertain = al.timingUncertain;
    found.timingBasis = "reference";
  } else {
    found.syncSkipped = "no subtitle track on the page to time it against";
  }
  found.srt = writeSrt(found.cues);
  return found;
}

/**
 * Find the best existing human-made subtitle for a video known only by its title. Never throws for a source that is
 * down or a file that will not parse: `tried` and `search.reports` say what happened.
 */
export async function findSubtitlesByTitle(q: TitleQuery, o: FindByTitleOptions): Promise<FindByTitleResult> {
  const say = o.onProgress ?? (() => {});
  const providers = o.providers ?? defaultProviders();
  const query = titleSearchQuery(q);
  const search = await searchSubtitles(query, { ...o, providers });
  const kind = search.query.season !== undefined || search.query.episode !== undefined ? "episode" : "movie";
  const tried: TriedCandidate[] = [];
  const result: FindByTitleResult = { searchedAt: search.searchedAt, outcome: search.outcome, query: { ...q, kind }, search, found: [], tried };
  const wanted = o.only ? search.candidates.filter((c) => o.only!.includes(candidateKey(c))) : search.candidates;
  if (wanted.length === 0) return result;

  const maxDownloads = o.only ? o.only.length : (o.maxDownloads ?? 4);
  const prep = (c: RankedCandidate): Promise<TitleFound | undefined> => {
    say(`Downloading ${c.providerName}: ${c.name.slice(0, 70)}`);
    return prepareTitleCandidate(c, search, providers, { ...o, ...(q.durationSec ? { durationSec: q.durationSec } : {}) }).then(
      (f) => {
        tried.push({ provider: c.provider, name: c.name, ...(c.lang ? { lang: c.lang } : {}), ok: true });
        return f;
      },
      (e: unknown) => {
        if (o.signal?.aborted) throw e;
        tried.push({ provider: c.provider, name: c.name, ...(c.lang ? { lang: c.lang } : {}), ok: false, reason: (e as Error).message });
        return undefined;
      },
    );
  };

  const usable: TitleFound[] = [];
  if (o.fetchAll || o.only) {
    // the version picker: several files at once, four at a time
    const list = wanted.slice(0, maxDownloads);
    let next = 0;
    const slots: Array<TitleFound | undefined> = [];
    await Promise.all(
      Array.from({ length: Math.min(4, list.length) }, async () => {
        for (let i = next++; i < list.length; i = next++) slots[i] = await prep(list[i]!);
      }),
    );
    usable.push(...slots.filter((f): f is TitleFound => Boolean(f)));
  } else {
    let downloads = 0;
    for (const c of wanted) {
      if (downloads >= maxDownloads) break;
      downloads += 1;
      const f = await prep(c);
      if (!f) continue;
      usable.push(f);
      // Candidates arrive best first, so nothing later beats a target-language file that is the right length and, when
      // there is a page track to check against, in time with it. Without a reference nothing can check any candidate:
      // take the top-ranked one. A file that needs translating ends the search too: the target-language ones come first.
      const good = !f.needsTranslation && f.coverageOk && (f.timingBasis === "none" || accepted(f));
      if (good || (f.needsTranslation && o.languageFirst !== false)) break;
    }
  }
  if (usable.length === 0) {
    result.outcome = "no-usable-file";
    return result;
  }
  result.found = usable;
  result.best = pickBestByTitle(usable, o.languageFirst === undefined ? {} : { languageFirst: o.languageFirst });
  result.outcome = "found";
  return result;
}
