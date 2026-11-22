import { normalizeTitle } from "./filename.js";
import type { Candidate, ParsedName, SearchQuery } from "./types.js";

/**
 * Ranking of search candidates. The order of importance (as specified):
 *   1. exact fingerprint (file hash) match
 *   2. release-name match (group, source, resolution, codec, edition)
 *   3. wanted language (the user's target language, then the fallback languages)
 *   4. not hearing-impaired
 *   5. downloads and rating
 * With `languageFirst` (the default) the language tier is applied before 1 and 2
 * when SORTING, because a subtitle in the wanted language that can be synced
 * costs nothing, while any other language costs a translation. Pass
 * `languageFirst: false` to sort exactly in the order above.
 */

export interface RankOptions {
  /** The language the user wants (ISO 639-1). No default: the caller's settings decide. */
  targetLang: string;
  /** Languages worth translating from, in order of preference (already resolved, no placeholders). */
  sourceLangs: readonly string[];
  languageFirst?: boolean;
  /** Prefer hearing-impaired files (default: avoid them). */
  wantHearingImpaired?: boolean;
}

/** releaseMatch (0..100) from which a file counts as "the same release" as the video. */
export const SAME_RELEASE_SCORE = 70;

export type LangTier = "target" | "source" | "other" | "machine";

export interface RankedCandidate extends Candidate {
  /** Higher is better; sorting is by this number. */
  score: number;
  /** 0..100 similarity of the subtitle's release name to the video's. */
  releaseMatch: number;
  tier: LangTier;
  /** Position in sourceLangs for tier "source" (0 = best), else -1. */
  sourceRank: number;
  /** Plain-language notes on why it ranks where it does. */
  reasons: string[];
}

const FAMILY: Record<string, string> = {
  bluray: "bluray", remux: "bluray", "web-dl": "web", webrip: "web", hdtv: "tv", dvdrip: "dvd", dvd: "dvd", hdrip: "hd", cam: "cam",
};
const CUT_WORDS = new Set(["extended", "unrated", "uncut", "directorscut", "directorcut", "theatrical", "imax", "finalcut"]);

/** How alike two release names are, 0..100, with the reasons. */
export function releaseSimilarity(want: ParsedName | undefined, have: ParsedName | undefined): { score: number; reasons: string[] } {
  if (!want || !have) return { score: 0, reasons: [] };
  let score = 0;
  const reasons: string[] = [];
  if (want.group && have.group) {
    if (want.group.toLowerCase() === have.group.toLowerCase()) {
      score += 45;
      reasons.push(`same release group ${have.group}`);
    } else score -= 5;
  }
  if (want.source && have.source) {
    if (FAMILY[want.source.toLowerCase()] === FAMILY[have.source.toLowerCase()]) {
      score += 20;
      reasons.push(`same source ${have.source}`);
    } else score -= 10;
  }
  if (want.resolution && have.resolution) {
    if (want.resolution === have.resolution) {
      score += 10;
      reasons.push(`same resolution ${have.resolution}`);
    } else score -= 3;
  }
  if (want.codec && have.codec && want.codec === have.codec) score += 8;
  if (want.service && have.service && want.service === have.service) score += 5;
  const cut = (p: ParsedName): string => p.edition.filter((e) => CUT_WORDS.has(e)).sort().join("+");
  if (cut(want) === cut(have)) {
    if (cut(want)) {
      score += 7;
      reasons.push(`same cut (${cut(want)})`);
    }
  } else {
    score -= 15;
    reasons.push("different cut or edition");
  }
  return { score: Math.max(0, Math.min(100, score)), reasons };
}

/** Why a candidate cannot be a subtitle for this video, if it cannot. */
export function rejectReason(c: Candidate, q: SearchQuery): string | undefined {
  if (c.fingerprintMatch) return undefined;
  if (q.imdbId && c.imdbId && q.imdbId !== c.imdbId) return "different IMDb title";
  if (q.season !== undefined && q.episode !== undefined) {
    if (c.episode !== undefined && c.episode !== q.episode) return "different episode";
    if (c.season !== undefined && c.season !== q.season) return "different season";
    // A site's own episode field is wrong now and then (a "S02E09" file filed under episode 8): the name in the file says more.
    const r = c.release;
    if (r?.episode !== undefined && !(q.episode >= r.episode && q.episode <= (r.episodeEnd ?? r.episode))) return "the file name is for another episode";
    if (r?.season !== undefined && r.season !== q.season) return "the file name is for another season";
  } else if (c.season !== undefined && c.episode !== undefined) return "episode file for a movie";
  if (q.year !== undefined && c.year !== undefined && q.season === undefined && Math.abs(c.year - q.year) > 1) return "different year";
  if (!c.idMatch && q.title && c.title) {
    const a = normalizeTitle(q.title);
    const b = normalizeTitle(c.title);
    if (a && b && a !== b && !b.startsWith(a) && !a.startsWith(b) && !b.includes(a) && !a.includes(b)) return "different title";
  }
  // A file no id ties to this video: a site's text search answers with whatever shares a word with the query (a page's
  // slogan or a news headline brought a Korean drama and a French film). Its name (the site's title for it, else the
  // title in its file name) must say the searched title. A name in another writing system cannot be compared, so it is
  // not held against the file (a Cyrillic title and a Latin file name of the same film).
  if (!c.idMatch && !(q.imdbId && c.imdbId === q.imdbId) && q.title) {
    const wants = [q.title, q.release?.altTitle].filter((x): x is string => Boolean(x));
    const names = [c.title, c.release?.title].filter((x): x is string => Boolean(x));
    const comparable = names.filter((n) => wants.some((w) => scriptOf(w) === scriptOf(n)));
    if (comparable.length > 0 && !comparable.some((n) => wants.some((w) => titlesAgree(w, n)))) return "its name is another title";
  }
  return undefined;
}

/** The writing system of a title's letters ("" without letters). */
export function scriptOf(s: string): string {
  if (/\p{Script=Latin}/u.test(s)) return "latin";
  if (/\p{Script=Cyrillic}/u.test(s)) return "cyrillic";
  if (/\p{Script=Greek}/u.test(s)) return "greek";
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s)) return "cjk";
  return /\p{L}/u.test(s) ? "other" : "";
}

/**
 * Is a file's name (`name`) for the searched title (`want`)? Equal; or the name starts with the title ("Mr Robot - 02 -
 * Complete Season", "Doom at Your Service E13 - Who Are You") or holds it as whole words making up half of it; or the
 * title holds the name as whole words making up half of the TITLE: one word of a nine-word headline ("Trump") is no
 * match, and neither is a word inside another word ("Up" in "Breaking Bad").
 */
export function titlesAgree(want: string, name: string): boolean {
  const x = normalizeTitle(want);
  const y = normalizeTitle(name);
  if (!x || !y) return false;
  if (x === y) return true;
  const words = (s: string): number => s.split(" ").length;
  // a one-word title must be most of the name ("Severance - 01x01" yes; "Ad" in "Ad Vitam" no: BUG-205), and not a
  // two-letter word at the start of a longer name
  if (words(x) === 1) return ` ${y} `.includes(` ${x} `) && x.length >= 3 && words(y) <= 2;
  if (` ${y} `.includes(` ${x} `)) return y.startsWith(`${x} `) || words(x) * 2 >= words(y);
  if (` ${x} `.includes(` ${y} `)) return words(y) * 2 >= words(x);
  return false;
}

/** Rank candidates for a video. Candidates that cannot belong to this video are dropped. */
export function rankCandidates(candidates: readonly Candidate[], q: SearchQuery, opts: RankOptions): RankedCandidate[] {
  const languageFirst = opts.languageFirst ?? true;
  const out: RankedCandidate[] = [];
  for (const c of candidates) {
    if (rejectReason(c, q)) continue;
    const reasons: string[] = [];
    let tier: LangTier = "other";
    let sourceRank = -1;
    if (c.machineTranslated) tier = "machine";
    else if (c.lang === opts.targetLang) tier = "target";
    else {
      const i = c.lang ? opts.sourceLangs.indexOf(c.lang) : -1;
      if (i >= 0) {
        tier = "source";
        sourceRank = i;
      }
    }
    const sim = releaseSimilarity(q.release, c.release);
    let releaseMatch = sim.score;
    reasons.push(...sim.reasons);
    if (q.fps && c.fps && Math.abs(q.fps - c.fps) < 0.02) {
      releaseMatch = Math.min(100, releaseMatch + 6);
      reasons.push(`same frame rate ${c.fps}`);
    }
    if (c.fingerprintMatch) reasons.unshift("exact file hash match");
    else if (c.idMatch) reasons.push("matched by IMDb id");
    // Scope: a file for exactly this episode beats a season pack; a movie file beats a trilogy or collection pack.
    let scope = 0;
    if (q.season !== undefined && q.episode !== undefined) {
      if (c.season === q.season && c.episode === q.episode) {
        scope = 1;
        reasons.push("exact episode");
      } else if (c.episode === undefined) reasons.push("season pack");
    } else if (/trilog|collection|saga|anthology|box ?set|duology|quadrilogy|complete series|\bpack\b/i.test(`${c.title ?? ""} ${c.name}`)) {
      scope = -1;
      reasons.push("multi-film pack");
    }
    const hiPenalty = c.hearingImpaired !== Boolean(opts.wantHearingImpaired);
    if (c.hearingImpaired) reasons.push("hearing-impaired version");
    const pop = Math.min(49, Math.log10((c.downloads ?? 0) + 1) * 8 + (c.rating ?? 0) * 0.9);
    const tierPoints = tier === "target" ? 3 : tier === "source" ? 2 - Math.min(sourceRank, 9) * 0.0005 : tier === "other" ? 1 : 0;
    // Magnitudes keep the sort lexicographic: tier (if languageFirst) > fingerprint > scope > release > language > hearing-impaired > popularity.
    const tierTerm = languageFirst ? tierPoints * 1e12 : tier === "machine" ? -1e11 : tierPoints * 1e5;
    const score = tierTerm + (c.fingerprintMatch ? 1e10 : 0) + scope * 3e9 + releaseMatch * 1e7 + (hiPenalty ? 0 : 1000) + pop;
    if (tier === "machine") reasons.push("machine-translated");
    out.push({ ...c, score, releaseMatch, tier, sourceRank, reasons });
  }
  return out.sort((a, b) => b.score - a.score || (b.downloads ?? 0) - (a.downloads ?? 0));
}
