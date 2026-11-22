import { describe, expect, it } from "vitest";
import {
  type ProviderContext,
  type SearchQuery,
  lookupImdb,
  openSubtitlesLegacy,
  stremioOpenSubtitles,
  subsSabBz,
  subsunacs,
  yifySubtitles,
} from "../src/index.js";

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that answers from a table of [url pattern, body, content type] and records what was asked. */
function mockFetch(routes: Array<[RegExp, string | Uint8Array, string?, number?]>): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: { ...((init?.headers as Record<string, string>) ?? {}) } });
    for (const [re, body, type, status] of routes) {
      if (re.test(url)) return new Response(body as BodyInit, { status: status ?? 200, headers: { "content-type": type ?? "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: f, seen };
}

const ctxOf = (fetchImpl: typeof fetch): ProviderContext => ({ fetch: fetchImpl, timeoutMs: 5000 });
const q = (o: Partial<SearchQuery> = {}): SearchQuery => ({ langs: ["bg", "en"], ...o });

/** windows-1251 bytes for a string of ASCII plus Cyrillic (test pages from the Bulgarian sites are served that way). */
function cp1251(s: string): Uint8Array {
  return Uint8Array.from([...s].map((ch) => {
    const cp = ch.codePointAt(0)!;
    return cp < 0x80 ? cp : cp >= 0x410 && cp <= 0x44f ? cp - 0x410 + 0xc0 : 0x3f;
  }));
}

describe("Stremio OpenSubtitles add-on", () => {
  const body = JSON.stringify({
    subtitles: [
      { id: "11", url: "https://subs5.strem.io/en/download/x/file/1", SubEncoding: "CP1251", lang: "bul", m: "i", subtitleFileName: "Breaking.Bad.S02E05.Breakage.HDTV.XviD-FQM.srt", movieReleaseName: "Breaking.Bad.S02E05.Breakage.HDTV.XviD-FQM", fpsMilli: 23976, season: 2, episode: 5 },
      { id: "12", url: "https://subs5.strem.io/en/download/x/file/2", lang: "eng", m: "h", subtitleFileName: "bb.s02e05.sdh.srt", movieReleaseName: "Season 02 (dvdrip.xvid-nodlabs)", releaseGroup: "nodlabs", season: 2, episode: 5 },
      { id: "13", url: "https://subs5.strem.io/en/download/x/file/3", lang: "pob", m: "i", subtitleFileName: "x.srt" },
    ],
  });

  it("builds the series URL with the fingerprint and maps the fields", async () => {
    const { fetch, seen } = mockFetch([[/opensubtitles-v3\.strem\.io/, body]]);
    const found = await stremioOpenSubtitles().search(q({ imdbId: "tt0903747", season: 2, episode: 5, hash: "8e245d9679d31e12", size: 12909756 }), ctxOf(fetch));
    expect(seen[0]!.url).toBe("https://opensubtitles-v3.strem.io/subtitles/series/tt0903747:2:5/videoHash=8e245d9679d31e12&videoSize=12909756.json");
    expect(found).toHaveLength(3);
    expect(found[0]).toMatchObject({ lang: "bg", fingerprintMatch: false, idMatch: true, fps: 23.976, season: 2, episode: 5, provider: "stremio-opensubtitles" });
    expect(found[0]!.release).toMatchObject({ group: "FQM", source: "HDTV" });
    expect(found[1]).toMatchObject({ lang: "en", fingerprintMatch: true, hearingImpaired: true });
    expect(found[1]!.release!.group).toBe("nodlabs");
    expect(found[2]!.lang).toBe("pt");
  });

  it("uses the movie path without a fingerprint and does nothing without an IMDb id", async () => {
    const { fetch, seen } = mockFetch([[/strem\.io/, JSON.stringify({ subtitles: [] })]]);
    const p = stremioOpenSubtitles();
    expect(p.canSearch(q())).toBe(false);
    expect(await p.search(q(), ctxOf(fetch))).toEqual([]);
    await p.search(q({ imdbId: "tt0133093" }), ctxOf(fetch));
    expect(seen.map((s) => s.url)).toEqual(["https://opensubtitles-v3.strem.io/subtitles/movie/tt0133093.json"]);
  });
});

describe("OpenSubtitles legacy REST", () => {
  const hit = (o: Record<string, string>) => ({ MatchedBy: "imdbid", IDSubtitleFile: "1", SubFileName: "x.srt", SubLanguageID: "bul", SubDownloadLink: "https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/1.gz", SubtitlesLink: "http://www.opensubtitles.org/en/subtitles/1/x", SubFormat: "srt", MovieKind: "movie", IDMovieImdb: "133093", MovieYear: "1999", ...o });

  it("asks with sorted, zero-padded parameters, one language per call, and its own User-Agent", async () => {
    const { fetch, seen } = mockFetch([[/rest\.opensubtitles\.org/, JSON.stringify([hit({})])]]);
    const found = await openSubtitlesLegacy().search(q({ imdbId: "tt0903747", season: 2, episode: 5, langs: ["es", "bg"] }), { ...ctxOf(fetch), userAgent: "MyApp v1" });
    const urls = seen.map((s) => s.url).sort();
    expect(urls).toEqual([
      "https://rest.opensubtitles.org/search/episode-5/imdbid-0903747/season-2/sublanguageid-bul",
      "https://rest.opensubtitles.org/search/episode-5/imdbid-0903747/season-2/sublanguageid-spa",
    ]);
    expect(seen[0]!.headers["user-agent"]).toBe("MyApp v1");
    expect(found).toHaveLength(1); // the same file id from both calls is kept once
  });

  it("searches by file hash alone and reads the identity out of the answer", async () => {
    const { fetch, seen } = mockFetch([[/moviehash/, JSON.stringify([hit({ MatchedBy: "moviehash", MovieKind: "episode", SeriesIMDBParent: "2306299", IDMovieImdb: "3000001", SeriesSeason: "2", SeriesEpisode: "1", SubHearingImpaired: "1", SubAutoTranslation: "1", SubDownloadsCnt: "420", SubRating: "7.5", MovieFPS: "23.976", SubEncoding: "UTF-8" })])]]);
    const [c] = await openSubtitlesLegacy().search({ hash: "8e245d9679d31e12", size: 12909756, langs: [] }, ctxOf(fetch));
    expect(seen[0]!.url).toBe("https://rest.opensubtitles.org/search/moviebytesize-12909756/moviehash-8e245d9679d31e12");
    expect(c).toMatchObject({ fingerprintMatch: true, idMatch: true, imdbId: "tt2306299", season: 2, episode: 1, hearingImpaired: true, machineTranslated: true, downloads: 420, rating: 7.5, fps: 23.976, lang: "bg" });
  });

  it("downloads with the same agent", async () => {
    const { fetch, seen } = mockFetch([[/dl\.opensubtitles/, new Uint8Array([0x1f, 0x8b])]]);
    const p = openSubtitlesLegacy();
    const [c] = await p.search(q({ imdbId: "tt0133093", langs: ["bg"] }), ctxOf(mockFetch([[/rest\./, JSON.stringify([hit({})])]]).fetch));
    const file = await p.download(c!, { ...ctxOf(fetch), userAgent: "MyApp v1" });
    expect(seen[0]!.headers["user-agent"]).toBe("MyApp v1");
    expect(file.bytes).toHaveLength(2);
  });
});

describe("YIFY Subtitles", () => {
  const html = `<table><tbody>
    <tr data-id="119089"><td class="rating-cell"><span class="label">1</span></td><td class="flag-cell"><span class="flag flag-bg"></span><span class="sub-lang">Bulgarian</span></td>
      <td><a href="/subtitles/the-matrix-1999-bulgarian-yify-119089"><span class="text-muted">subtitle</span> The.Matrix.1999.1080p.BluRay.x264-YIFY</a></td><td class="other-cell"></td></tr>
    <tr data-id="119100"><td class="rating-cell"><span class="label label-success">14</span></td><td class="flag-cell"><span class="sub-lang">English</span></td>
      <td><a href="/subtitles/the-matrix-1999-english-yify-119100"><span class="text-muted">subtitle</span> The Matrix</a></td><td class="other-cell">HI</td></tr>
    <tr data-id="119101"><td class="rating-cell"><span class="label">0</span></td><td class="flag-cell"><span class="sub-lang">Klingon</span></td>
      <td><a href="/subtitles/x-119101"><span class="text-muted">subtitle</span> x</a></td><td class="other-cell"></td></tr>
  </tbody></table>`;

  it("lists only the wanted languages and builds the zip link", async () => {
    const { fetch, seen } = mockFetch([[/movie-imdb/, html, "text/html"]]);
    const found = await yifySubtitles().search(q({ imdbId: "tt0133093", langs: ["bg", "en"] }), ctxOf(fetch));
    expect(seen[0]!.url).toBe("https://yifysubtitles.ch/movie-imdb/tt0133093");
    expect(found.map((c) => [c.lang, c.id])).toEqual([["bg", "119089"], ["en", "119100"]]);
    expect(found[0]).toMatchObject({ downloadUrl: "https://yifysubtitles.ch/subtitle/the-matrix-1999-bulgarian-yify-119089.zip", pageUrl: "https://yifysubtitles.ch/subtitles/the-matrix-1999-bulgarian-yify-119089", idMatch: true });
    expect(found[0]!.release).toMatchObject({ group: "YIFY", resolution: "1080p" });
    expect(found[1]!.hearingImpaired).toBe(true);
    expect(yifySubtitles().canSearch(q({ imdbId: "tt1", season: 1, episode: 1 }))).toBe(false);
  });

  it("sends the page as Referer when downloading", async () => {
    const { fetch, seen } = mockFetch([[/movie-imdb/, html, "text/html"], [/\.zip$/, new Uint8Array([0x50, 0x4b, 3, 4]), "application/zip"]]);
    const p = yifySubtitles();
    const [c] = await p.search(q({ imdbId: "tt0133093" }), ctxOf(fetch));
    await p.download(c!, ctxOf(fetch));
    expect(seen[1]!.headers.referer).toBe("https://yifysubtitles.ch/subtitles/the-matrix-1999-bulgarian-yify-119089");
  });
});

describe("Subsunacs", () => {
  const page = cp1251(`<html><table><tr bgcolor="#333333"><td class="tdMovie"><a href="/subtitles/The_Matrix-94087/" class="tooltip" title="&lt;img src=&quot;/ii/big/00133093.jpg&quot;&gt;&lt;b&gt;Филм: The Matrix&lt;/b&gt;&lt;br&gt;&lt;u&gt;The.Matrix.1999.BDRip.XviD.AC3.Subs-TmG&lt;/u&gt;">The Matrix</a><span class="smGray">&nbsp;(1999)</span></td><td>1</td><td>23.976</td><td><a href="/subtitles/The_Matrix-94087/!">----</a></td><td><a href="#"><font>0</font></a></td><td><a href="/search.php?t=1&amp;memid=1">haskotoo</a></td><td>7621</td><td>x</td></tr></table></html>`);

  it("parses a result row, including the IMDb id hidden in the poster path and the release in the tooltip", async () => {
    const { fetch, seen } = mockFetch([[/search\.php/, page, "text/html"]]);
    const found = await subsunacs().search(q({ title: "The Matrix", year: 1999, imdbId: "tt0133093" }), ctxOf(fetch));
    expect(seen[0]!.url).toContain("m=The%20Matrix");
    expect(seen[0]!.url).toContain("y=1999");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: "94087", lang: "bg", year: 1999, fps: 23.976, downloads: 7621, imdbId: "tt0133093", idMatch: true, downloadUrl: "https://subsunacs.net/get.php?id=94087", uploader: "haskotoo" });
    expect(found[0]!.release).toMatchObject({ group: "TmG", source: "BluRay" });
  });

  it("encodes a Cyrillic title the way a windows-1251 site expects", async () => {
    const { fetch, seen } = mockFetch([[/search\.php/, page, "text/html"]]);
    await subsunacs().search(q({ title: "Матрицата" }), ctxOf(fetch));
    expect(seen[0]!.url).toContain("m=%CC%E0%F2%F0%E8%F6%E0%F2%E0");
  });

  it("is skipped by the orchestrator unless Bulgarian is wanted (it holds nothing else)", () => {
    expect(subsunacs().languages).toEqual(["bg"]);
  });
});

describe("Subs.Sab.bz", () => {
  const row = (id: number, lang: string, imdb: string) => `<tr class="subs-row"> <td class="c1field">Форум</td> <td class="c1trailer">&nbsp;</td> <td class="c1notice">&nbsp;</td><td class="c2field"><a href="http://subs.sab.bz/index.php?s=abc123&amp;act=download&attach_id=${id}" target="_blank" onMouseover="ddrivetip('<span class=\\'tooltip_title\\'><b>The Matrix</b></span><br/><b>Доп. инфо</b>: The.Matrix.1999.DVD9.720p.HDDVD.x264_hv','#555')" onMouseout="hideddrivetip()">The Matrix</a> (1999)</td> <td>17 Jan 2016</td> <td>${lang}</td> <td>1</td> <td>23.976</td> <td><a href="#">WIGGER</a></td> <td><a href="http://www.imdb.com/title/${imdb}" target="_blank">URL</a></td> <td>20822</td> <td><a href="#"><img src="x" alt="Rating: 4" title="Rating: 4"/></a></td> <td>0</td></tr>`;

  it("searches per wanted language by IMDb id and parses the rows", async () => {
    const { fetch, seen } = mockFetch([
      [/select-language=2/, cp1251(`<table>${row(7212, "&#1041;&#1098;&#1083;&#1075;&#1072;&#1088;&#1089;&#1082;&#1080;", "tt0133093")}${row(7213, "&#1041;&#1098;&#1083;&#1075;&#1072;&#1088;&#1089;&#1082;&#1080;", "tt9999999")}</table>`), "text/html"],
      [/select-language=1/, cp1251(`<table>${row(8000, "English", "tt0133093")}</table>`), "text/html"],
    ]);
    const found = await subsSabBz().search(q({ imdbId: "tt0133093", langs: ["bg", "en", "fr"] }), ctxOf(fetch));
    expect(seen.map((s) => /select-language=(\d)/.exec(s.url)![1]).sort()).toEqual(["1", "2"]);
    expect(seen[0]!.url).toContain("imdb=tt0133093");
    expect(found.map((c) => [c.id, c.lang, c.idMatch])).toEqual([["7212", "bg", true], ["7213", "bg", false], ["8000", "en", true]]);
    expect(found[0]).toMatchObject({ fps: 23.976, downloads: 20822, rating: 8, downloadUrl: "http://subs.sab.bz/index.php?s=abc123&act=download&attach_id=7212" });
    expect(found[0]!.release).toMatchObject({ group: "hv", resolution: "720p" });
  });

  it("explains when the download link has gone stale (the site answers with a web page)", async () => {
    const { fetch } = mockFetch([[/attach_id/, "<html>search</html>", "text/html; charset=windows-1251"]]);
    await expect(subsSabBz().download({ downloadUrl: "http://subs.sab.bz/index.php?act=download&attach_id=1", id: "1", provider: "sab-bz", providerName: "x", name: "x" } as never, ctxOf(fetch))).rejects.toThrow(/expired/);
  });
});

describe("Cinemeta", () => {
  const search = (metas: unknown[]) => JSON.stringify({ metas });
  it("picks the exact title and year, not the first hit", async () => {
    const { fetch, seen } = mockFetch([[/catalog\/movie/, search([{ id: "tt0234215", name: "The Matrix Reloaded", releaseInfo: "2003" }, { id: "tt0133093", name: "The Matrix", releaseInfo: "1999" }, { id: "tt0106062", name: "Matrix", releaseInfo: "1993" }])]]);
    const m = await lookupImdb(ctxOf(fetch), { title: "The Matrix", year: 1999, kind: "movie" });
    expect(seen[0]!.url).toBe("https://v3-cinemeta.strem.io/catalog/movie/top/search=The%20Matrix.json");
    expect(m).toMatchObject({ imdbId: "tt0133093", year: 1999, type: "movie" });
  });
  it("matches a series by name and gives up on a poor match", async () => {
    const f1 = mockFetch([[/catalog\/series/, search([{ id: "tt0903747", name: "Breaking Bad", releaseInfo: "2008–2013" }])]]);
    expect((await lookupImdb(ctxOf(f1.fetch), { title: "Breaking Bad", kind: "series" }))?.imdbId).toBe("tt0903747");
    const f2 = mockFetch([[/catalog/, search([{ id: "tt1", name: "Something Else Entirely", releaseInfo: "2001" }])]]);
    expect(await lookupImdb(ctxOf(f2.fetch), { title: "Zzzz Qqqq", kind: "movie" })).toBeUndefined();
  });
});

describe("what people see as the site's name", () => {
  it("is the site's plain name: no API jargon and no brackets (BUG-281)", () => {
    const names = [openSubtitlesLegacy(), stremioOpenSubtitles(), subsSabBz(), subsunacs(), yifySubtitles()].map((p) => p.name);
    expect(names).toEqual(["OpenSubtitles", "OpenSubtitles", "Subs.Sab.bz", "Subsunacs", "YIFY Subtitles"]);
    for (const n of names) expect(n).not.toMatch(/[()[\]]|\b(?:REST|API|legacy|via|add-on|Stremio)\b/i);
  });
});
