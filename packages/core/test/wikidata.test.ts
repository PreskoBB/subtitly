import { beforeEach, describe, expect, it } from "vitest";
import { type ProviderContext, WIKIDATA_UA, clearWikidataCache, lookupWikidata, searchSubtitles, wikidataLangs } from "../src/index.js";

/**
 * Wikidata as the second title -> IMDb id lookup, for titles Cinemeta (English and original names only) cannot read.
 * The answers below are trimmed copies of what Wikidata really answered (2026-11-21) for these titles.
 */
interface Asked {
  url: URL;
  ua: string;
}
const item = (id: string, imdb: string | undefined, types: string[], date: { prop: "P577" | "P580"; time: string } | undefined, labels: Record<string, string>) => ({
  id,
  labels: Object.fromEntries(Object.entries(labels).map(([l, v]) => [l, { value: v }])),
  claims: {
    P31: types.map((t) => ({ mainsnak: { datavalue: { value: { id: t } } } })),
    ...(imdb ? { P345: [{ mainsnak: { datavalue: { value: imdb } } }] } : {}),
    ...(date ? { [date.prop]: [{ mainsnak: { datavalue: { value: { time: date.time } } } }] } : {}),
  },
});
const WORLD: Record<string, { search: Array<{ id: string; label: string; match: { type: string; language: string; text: string } }>; items: ReturnType<typeof item>[] }> = {
  "bg|Матрицата": {
    search: [
      { id: "Q83495", label: "Матрицата", match: { type: "label", language: "bg", text: "Матрицата" } },
      { id: "Q2085", label: "Матрицата (саундтрак)", match: { type: "label", language: "bg", text: "Матрицата (саундтрак)" } },
    ],
    items: [item("Q83495", "tt0133093", ["Q11424"], { prop: "P577", time: "+1999-03-31T00:00:00Z" }, { bg: "Матрицата", en: "The Matrix" }), item("Q2085", undefined, ["Q482994"], undefined, { bg: "Матрицата (саундтрак)" })],
  },
  "bg|Приятели": {
    search: [
      { id: "Q24873", label: "Приятели", match: { type: "label", language: "bg", text: "Приятели" } },
      { id: "Q999001", label: "Приятели", match: { type: "label", language: "bg", text: "Приятели" } },
    ],
    // a film of the same name, and the show
    items: [item("Q999001", "tt0210000", ["Q11424"], { prop: "P577", time: "+1971-01-01T00:00:00Z" }, { bg: "Приятели" }), item("Q24873", "tt0108778", ["Q5398426"], { prop: "P580", time: "+1994-09-22T00:00:00Z" }, { bg: "Приятели", en: "Friends" })],
  },
};
function ctxOf(asked: Asked[]): ProviderContext {
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({ url, ua: String((init?.headers as Record<string, string>)?.["user-agent"] ?? "") });
    const p = url.searchParams;
    const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    if (p.get("action") === "wbsearchentities") return json({ search: WORLD[`${p.get("language")}|${p.get("search")}`]?.search ?? [] });
    if (p.get("action") === "wbgetentities") {
      const want = new Set((p.get("ids") ?? "").split("|"));
      const all = Object.values(WORLD).flatMap((w) => w.items);
      return json({ entities: Object.fromEntries(all.filter((i) => want.has(i.id)).map((i) => [i.id, i])) });
    }
    if (url.hostname === "v3-cinemeta.strem.io") return json({ metas: [] }); // Cinemeta knows no Bulgarian names
    return new Response("[]", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, timeoutMs: 5000 };
}

describe("Wikidata: a title in another language -> the IMDb id", () => {
  beforeEach(() => clearWikidataCache());

  it("a Bulgarian title of a known film resolves to its tt id; only the title and the language are sent, with Subtitly's User-Agent", async () => {
    const asked: Asked[] = [];
    const m = await lookupWikidata(ctxOf(asked), { title: "Матрицата", lang: "bg", kind: "movie" });
    expect(m).toMatchObject({ imdbId: "tt0133093", year: 1999, type: "movie", title: "The Matrix" });
    expect(asked[0]!.url.origin + asked[0]!.url.pathname).toBe("https://www.wikidata.org/w/api.php");
    expect([...asked[0]!.url.searchParams.keys()].sort()).toEqual(["action", "format", "language", "limit", "search", "type", "uselang"]);
    expect(asked[0]!.url.searchParams.get("search")).toBe("Матрицата");
    expect(asked.every((a) => a.ua === WIKIDATA_UA)).toBe(true);
    expect(WIKIDATA_UA).toMatch(/^Subtitly \(https:\/\/github\.com\/PreskoBB\/subtitly/);
    // kept: asking again sends nothing
    await lookupWikidata(ctxOf(asked), { title: "Матрицата", lang: "bg", kind: "movie" });
    expect(asked).toHaveLength(2);
  });

  it("a nonsense title gives nothing (and a soundtrack of the same name is no film)", async () => {
    const asked: Asked[] = [];
    expect(await lookupWikidata(ctxOf(asked), { title: "Хрумбалабум зъзъ", lang: "bg", kind: "movie" })).toBeUndefined();
    expect(asked).toHaveLength(1); // no second question when nothing was named so
  });

  it("a show's title resolves to the series, not to a film of the same name; the year must agree", async () => {
    const asked: Asked[] = [];
    expect(await lookupWikidata(ctxOf(asked), { title: "Приятели", lang: "bg", kind: "series" })).toMatchObject({ imdbId: "tt0108778", type: "series", year: 1994, title: "Friends" });
    expect(await lookupWikidata(ctxOf(asked), { title: "Приятели", lang: "bg", kind: "movie", year: 1971 })).toMatchObject({ imdbId: "tt0210000", type: "movie" });
    expect(await lookupWikidata(ctxOf(asked), { title: "Приятели", lang: "bg", kind: "movie", year: 2015 })).toBeUndefined();
  });

  it("which languages are asked: the page's first, then what the letters suggest; never English (Cinemeta has it)", () => {
    expect(wikidataLangs("Матрицата", "bg")).toEqual(["bg", "ru"]);
    expect(wikidataLangs("Матрица")).toEqual(["bg", "ru"]);
    expect(wikidataLangs("Ο Νονός")).toEqual(["el"]);
    expect(wikidataLangs("Der Pate", "de-DE")).toEqual(["de"]);
    expect(wikidataLangs("The Matrix", "en")).toEqual([]);
    expect(wikidataLangs("The Matrix")).toEqual([]);
  });

  it("the search: Cinemeta finds nothing for the Bulgarian title, Wikidata names the film, and the sites are asked by its IMDb id", async () => {
    const asked: Asked[] = [];
    const ctx = ctxOf(asked);
    const r = await searchSubtitles({ title: "Матрицата" }, { targetLang: "bg", sourceLangs: ["en"], pageLang: "bg", fetch: ctx.fetch, providers: [] });
    expect(r.identity).toMatchObject({ via: "title", imdbId: "tt0133093" });
    expect(r.reports.find((x) => x.provider === "wikidata")).toMatchObject({ status: "ok", count: 1 });
    // nothing is asked of Wikidata for an English title, or when told not to
    const before = asked.length;
    await searchSubtitles({ title: "Some English Title" }, { targetLang: "bg", fetch: ctx.fetch, providers: [] });
    await searchSubtitles({ title: "Приятели" }, { targetLang: "bg", fetch: ctx.fetch, providers: [], wikidata: false });
    expect(asked.slice(before).filter((a) => a.url.hostname === "www.wikidata.org")).toHaveLength(0);
  });
});
