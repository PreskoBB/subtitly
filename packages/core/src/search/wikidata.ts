import { normalizeTitle } from "./filename.js";
import { getJson } from "./http.js";
import type { TitleMatch } from "./cinemeta.js";
import type { ProviderContext } from "./types.js";

/**
 * Title -> IMDb id through Wikidata, for the titles Cinemeta cannot read: Cinemeta knows the English (and original) names
 * only, so "Матрицата" or "Ο Νονός" find nothing there. Wikidata knows the names a film or a show has in every language,
 * and most of them carry their IMDb id (property P345). Free, no key.
 *
 * What is sent: the title and its language, nothing else (then the ids of the items Wikidata itself answered with, to read
 * their type, IMDb id and year). The User-Agent names Subtitly and its repository, as Wikimedia asks of every client.
 * Short time limits; an answer (or "nothing") is kept per title, so asking again sends nothing.
 */

export const WIKIDATA_API = "https://www.wikidata.org/w/api.php";
export const WIKIDATA_UA = "Subtitly (https://github.com/PreskoBB/subtitly; subtitle search by title)";
const TIMEOUT_MS = 6000;

// what an item must be (P31, "instance of") to stand for a film, a show or an episode
const FILM = new Set(["Q11424", "Q24869", "Q202866", "Q29168811", "Q93204", "Q506240", "Q24862", "Q226730", "Q20650540", "Q17013749"]);
const SERIES = new Set(["Q5398426", "Q1259759", "Q581714", "Q63952888", "Q526877", "Q117467246", "Q15416", "Q7724161"]);
const EPISODE = new Set(["Q21191270", "Q1983062"]);

interface SearchHit {
  id: string;
  label?: string;
  match?: { type?: string; language?: string; text?: string };
  aliases?: string[];
}
interface Claim {
  mainsnak?: { datavalue?: { value?: unknown } };
}
interface Entity {
  claims?: Record<string, Claim[]>;
  labels?: Record<string, { value?: string }>;
}

const cache = new Map<string, { at: number; match: Promise<TitleMatch | undefined> }>();
const CACHE_MS = 6 * 3600_000;

/** For tests: forget every kept answer. */
export function clearWikidataCache(): void {
  cache.clear();
}

const values = (e: Entity, prop: string): unknown[] => (e.claims?.[prop] ?? []).map((c) => c.mainsnak?.datavalue?.value).filter((v) => v !== undefined);
const ids = (e: Entity, prop: string): string[] => values(e, prop).map((v) => (v as { id?: string })?.id ?? "").filter(Boolean);
const yearOf = (e: Entity, prop: string): number | undefined => {
  const years = values(e, prop)
    .map((v) => /^[+-]?(\d{4})-/.exec((v as { time?: string })?.time ?? "")?.[1])
    .filter((y): y is string => Boolean(y))
    .map(Number);
  return years.length ? Math.min(...years) : undefined;
};

/**
 * The IMDb id of a film or a show by a title in `lang` (an ISO 639-1 code: the page's language). `kind` "series" looks
 * for the show (an episode's title is the show's), "movie" for a film. The year, when known, must agree (a film +-1).
 */
export async function lookupWikidata(ctx: ProviderContext, p: { title: string; lang: string; year?: number; kind: "movie" | "series" }): Promise<TitleMatch | undefined> {
  const title = p.title.trim().slice(0, 200);
  const lang = (/^[a-z]{2,3}$/i.exec(p.lang.trim())?.[0] ?? "").toLowerCase();
  if (!title || !lang) return undefined;
  const key = `${lang}|${p.kind}|${p.year ?? ""}|${normalizeTitle(title)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.match;
  const match = ask(ctx, title, lang, p);
  cache.set(key, { at: Date.now(), match });
  // a failure (the site down, a time-out) is not kept: the next search asks again
  match.catch(() => cache.delete(key));
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return match;
}

async function ask(ctx: ProviderContext, title: string, lang: string, p: { year?: number; kind: "movie" | "series" }): Promise<TitleMatch | undefined> {
  const init = { headers: { "user-agent": WIKIDATA_UA }, timeoutMs: TIMEOUT_MS };
  const search = new URLSearchParams({ action: "wbsearchentities", search: title, language: lang, uselang: lang, type: "item", limit: "10", format: "json" });
  const found = await getJson<{ search?: SearchHit[] }>(ctx, `${WIKIDATA_API}?${search}`, "Wikidata search", init);
  const want = normalizeTitle(title);
  const named = (h: SearchHit): boolean => [h.match?.text, h.label, ...(h.aliases ?? [])].some((n) => n && normalizeTitle(n) === want);
  const hits = (found.search ?? []).filter((h) => /^Q\d+$/.test(h.id) && named(h)).slice(0, 8);
  if (hits.length === 0) return undefined;
  const get = new URLSearchParams({ action: "wbgetentities", ids: hits.map((h) => h.id).join("|"), props: "claims|labels", languages: `${lang}|en`, format: "json" });
  const got = await getJson<{ entities?: Record<string, Entity> }>(ctx, `${WIKIDATA_API}?${get}`, "Wikidata items", init);
  let best: { m: TitleMatch; score: number } | undefined;
  hits.forEach((h, i) => {
    const e = got.entities?.[h.id];
    if (!e) return;
    const imdb = values(e, "P345").map(String).find((v) => /^tt\d{6,9}$/.test(v));
    if (!imdb) return;
    const types = ids(e, "P31");
    const isFilm = types.some((t) => FILM.has(t));
    const isSeries = types.some((t) => SERIES.has(t));
    const isEpisode = types.some((t) => EPISODE.has(t));
    if (!isFilm && !isSeries && !isEpisode) return;
    // an episode's page title is the show's: the show is wanted, not one episode that happens to share its name
    if (p.kind === "series" && !isSeries) return;
    const year = isSeries ? (yearOf(e, "P580") ?? yearOf(e, "P577")) : yearOf(e, "P577");
    let score = 100 - i;
    if (p.kind === "movie") score += isFilm ? 50 : isSeries ? 10 : -20;
    if (p.year !== undefined && year !== undefined) {
      const d = p.kind === "movie" ? Math.abs(year - p.year) : Math.max(0, year - p.year);
      if (d > 1) return; // another film of the same name
      score += d === 0 ? 40 : 15;
    }
    const name = e.labels?.en?.value ?? e.labels?.[lang]?.value ?? h.label ?? title;
    const m: TitleMatch = { imdbId: imdb, title: name, type: isSeries ? "series" : "movie", confidence: Math.min(1, score / 190) };
    if (year !== undefined) m.year = year;
    if (!best || score > best.score) best = { m, score };
  });
  return best?.m;
}

/** The languages to ask Wikidata in for a title: the page's language first, then what the title's letters suggest. */
export function wikidataLangs(title: string, pageLang?: string): string[] {
  const out: string[] = [];
  const add = (l: string | undefined): void => {
    const c = (l ?? "").toLowerCase().split(/[-_]/)[0] ?? "";
    if (/^[a-z]{2,3}$/.test(c) && !out.includes(c)) out.push(c);
  };
  add(pageLang);
  if (/\p{Script=Cyrillic}/u.test(title)) ["bg", "ru", "uk"].forEach(add);
  else if (/\p{Script=Greek}/u.test(title)) add("el");
  else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title)) add("ja");
  else if (/\p{Script=Hangul}/u.test(title)) add("ko");
  else if (/\p{Script=Han}/u.test(title)) add("zh");
  else if (/\p{Script=Arabic}/u.test(title)) add("ar");
  else if (/\p{Script=Hebrew}/u.test(title)) add("he");
  return out.filter((l) => l !== "en").slice(0, 2);
}
