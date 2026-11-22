import { normalizeTitle } from "./filename.js";
import { getJson } from "./http.js";
import { originalLangFromCountries } from "./langs.js";
import type { ProviderContext } from "./types.js";

/**
 * Title -> IMDb id through Stremio's Cinemeta (v3-cinemeta.strem.io): free,
 * no key, JSON. It also knows the production country, which gives a guess of
 * the film's original language.
 */

export const CINEMETA_BASE = "https://v3-cinemeta.strem.io";

export interface TitleMatch {
  imdbId: string;
  title: string;
  year?: number;
  type: "movie" | "series";
  /** How sure the match is, 0..1. */
  confidence: number;
  /** Production countries as Cinemeta lists them (filled by fetchMeta). */
  country?: string;
  /** Guess of the original language from the first production country. */
  originalLang?: string;
}

interface CinemetaMeta {
  id?: string;
  imdb_id?: string;
  name?: string;
  releaseInfo?: string;
  type?: string;
  country?: string;
}

function startYear(info: string | undefined): number | undefined {
  const m = /(\d{4})/.exec(info ?? "");
  return m ? Number(m[1]) : undefined;
}

/** Find the IMDb id of a title. `kind` decides whether movies or series are searched. */
export async function lookupImdb(
  ctx: ProviderContext,
  p: { title: string; altTitle?: string; year?: number; kind: "movie" | "series" },
): Promise<TitleMatch | undefined> {
  for (const query of [p.title, p.altTitle].filter((x): x is string => Boolean(x))) {
    const url = `${CINEMETA_BASE}/catalog/${p.kind}/top/search=${encodeURIComponent(query)}.json`;
    const j = await getJson<{ metas?: CinemetaMeta[] }>(ctx, url, "Cinemeta search");
    const metas = (j.metas ?? []).filter((m) => m.id?.startsWith("tt")).slice(0, 8);
    const want = normalizeTitle(query);
    let best: { m: CinemetaMeta; score: number } | undefined;
    metas.forEach((m, i) => {
      const name = normalizeTitle(m.name ?? "");
      let score = 0;
      if (name === want) score += 100;
      else if (name.startsWith(want) || want.startsWith(name)) score += 45;
      else if (name.includes(want) || want.includes(name)) score += 25;
      const y = startYear(m.releaseInfo);
      if (p.year !== undefined && y !== undefined) {
        const d = p.kind === "movie" ? Math.abs(y - p.year) : Math.max(0, y - p.year);
        score += d === 0 ? 40 : d === 1 ? 15 : -40;
      }
      score += Math.max(0, 8 - i);
      if (!best || score > best.score) best = { m, score };
    });
    if (best && best.score >= 60) {
      const y = startYear(best.m.releaseInfo);
      const out: TitleMatch = {
        imdbId: best.m.id!,
        title: best.m.name ?? query,
        type: p.kind,
        confidence: Math.min(1, best.score / 150),
      };
      if (y !== undefined) out.year = y;
      return out;
    }
  }
  return undefined;
}

/** Fill in the production country and the original-language guess for a match (one extra call). */
export async function fetchMeta(ctx: ProviderContext, match: TitleMatch): Promise<TitleMatch> {
  try {
    const j = await getJson<{ meta?: CinemetaMeta }>(ctx, `${CINEMETA_BASE}/meta/${match.type}/${match.imdbId}.json`, "Cinemeta meta");
    const country = j.meta?.country;
    if (!country) return match;
    const lang = originalLangFromCountries(country);
    return { ...match, country, ...(lang ? { originalLang: lang } : {}) };
  } catch {
    return match;
  }
}
