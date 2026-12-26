import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { parseJsonLd, parseOverlay, parseTitleText, parseUrlHints, titleCandidates, understandPage } from "../src/lib/pagetitle.js";

const ep = (title: string, season: number, episode: number, year?: number) => ({ title, season, episode, ...(year ? { year } : {}) });

describe("page title -> title, season, episode", () => {
  const cases: Array<[string, ReturnType<typeof ep>]> = [
    ["Mr. Robot - Season 2 Episode 8 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2E8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S02E08", ep("Mr. Robot", 2, 8)],
    ["Mr.Robot.S02E08.eps2.6_succ3ss0r.p12.1080p.WEB-DL", ep("Mr.Robot", 2, 8)],
    ["Mr. Robot - S02E08 - eps2.6_succ3ss0r.p12 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Гледай Mr. Robot сезон 2 епизод 8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot - Сезон 2, Епизод 8 онлайн с БГ суб | MovieHub", ep("Mr. Robot", 2, 8)],
    ["Watch Mr. Robot Season 2 Episode 8 Online Free - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot: Season 2 Episode 8 - eps2.6_succ3ss0r.p12", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot Season 2 Ep. 8 (2016) Watch Online", ep("Mr. Robot", 2, 8, 2016)],
    ["Mr. Robot (2015) 2x08 HD", ep("Mr. Robot", 2, 8, 2015)],
    ["Mr. Robot | S02 E08 | Stream", ep("Mr. Robot", 2, 8)],
    ["Game of Thrones - Staffel 3 Folge 9 - SeriesHub", ep("Game of Thrones", 3, 9)],
    ["Breaking Bad Saison 5 Épisode 14", ep("Breaking Bad", 5, 14)],
    ["Episode 8 Season 2 - Mr. Robot - StreamSite", ep("Mr. Robot", 2, 8)],
    ["S02E08 - Mr. Robot", ep("Mr. Robot", 2, 8)],
    ["Мистър Робот - Сезон 2 Епизод 8", ep("Мистър Робот", 2, 8)],
    // what StreamSite really puts in the tab: "S2:E8" with a colon (the case that broke the search: "Mr. Robot S2:E8 S2 E8")
    ["Mr. Robot S2:E8 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S02:E08 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2 : E8 | StreamSite", ep("Mr. Robot", 2, 8)],
    // the other separators between the season and the episode
    ["Mr. Robot S2 · E8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2 • E8 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S02/E08", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2|E8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot | S2 | E8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S02xE08 - Watch Online", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S02 - E08 - eps2.6_succ3ss0r.p12", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2, E8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot S2 Episode 8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot - Season 2 · Episode 8", ep("Mr. Robot", 2, 8)],
    ["Mr. Robot 2×08 - StreamSite", ep("Mr. Robot", 2, 8)],
    ["Watch Mr. Robot S2:E8 Online Free | StreamSite", ep("Mr. Robot", 2, 8)],
    ["Breaking Bad S05:E14 - Ozymandias - StreamSite", ep("Breaking Bad", 5, 14)],
    ["Game of Thrones S3 : E9 | SeriesHub", ep("Game of Thrones", 3, 9)],
    ["Better Call Saul S6.E13 - Waterworks", ep("Better Call Saul", 6, 13)],
  ];

  // every marker is gone from the title, however many there are and however they are written
  const noMarkers: string[] = ["Mr. Robot S2:E8 S2 E8", "Mr. Robot S2:E8 (S2 E8) - StreamSite", "S2:E8 Mr. Robot S2 E8", "Mr. Robot Season 2 S02E08 Episode 8"];
  for (const text of noMarkers) {
    it(`strips every marker from "${text}"`, () => {
      const r = parseTitleText(text, ["StreamSite"]);
      expect(r?.title).toBe("Mr. Robot");
      expect(r?.title).not.toMatch(/\bS\d|\bE\d|Season|Episode/i);
      expect(r).toMatchObject({ season: 2, episode: 8 });
    });
  }
  for (const [text, want] of cases) {
    it(`"${text}"`, () => {
      expect(parseTitleText(text, ["StreamSite", "MovieHub", "SeriesHub"])).toMatchObject(want);
    });
  }

  it("does not read a resolution as a season and an episode", () => {
    expect(parseTitleText("Some Movie 1920x1080", [])).toEqual({ title: "Some Movie" });
  });

  it("a film: title and year, boilerplate and site name removed", () => {
    expect(parseTitleText("The Matrix (1999) - Watch Online Free - StreamSite", ["StreamSite"])).toEqual({ title: "The Matrix", year: 1999 });
    expect(parseTitleText("Гледай Матрицата 1999 онлайн", [])).toMatchObject({ title: "Матрицата", year: 1999 });
    expect(parseTitleText("StreamSite | Inception 2010 Full Movie HD", ["StreamSite"])).toMatchObject({ title: "Inception", year: 2010 });
  });

  it("says nothing for a page that only carries the site's name", () => {
    expect(parseTitleText("StreamSite", ["StreamSite"])).toBeNull();
    expect(parseTitleText("", [])).toBeNull();
  });
});

describe("JSON-LD", () => {
  it("TVEpisode with its series and season", () => {
    const ld = JSON.stringify({ "@context": "https://schema.org", "@type": "TVEpisode", name: "eps2.6_succ3ss0r.p12", episodeNumber: 8, partOfSeason: { "@type": "TVSeason", seasonNumber: 2 }, partOfSeries: { "@type": "TVSeries", name: "Mr. Robot" }, datePublished: "2016-08-31" });
    expect(parseJsonLd([ld])).toEqual({ title: "Mr. Robot", season: 2, episode: 8, year: 2016, episodeName: "eps2.6_succ3ss0r.p12" });
  });
  it("a series nested in a @graph, a movie, junk blocks", () => {
    const graph = JSON.stringify({ "@graph": [{ "@type": "WebSite", name: "StreamSite" }, { "@type": "TVEpisode", episodeNumber: "8", partOfSeason: { seasonNumber: "2", partOfSeries: { name: "Mr. Robot" } } }] });
    expect(parseJsonLd(["{not json", graph])).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
    expect(parseJsonLd([JSON.stringify({ "@type": "Movie", name: "The Matrix", datePublished: "1999-03-31" })])).toEqual({ title: "The Matrix", year: 1999 });
    expect(parseJsonLd(["[]", "null"])).toBeNull();
  });
});

describe("the address", () => {
  it("reads season and episode from common address shapes", () => {
    expect(parseUrlHints("https://streamsite.example/watch/mr-robot-season-2-episode-8")).toMatchObject({ season: 2, episode: 8 });
    expect(parseUrlHints("https://x.example/tv/mr-robot/2/8")).toMatchObject({ season: 2, episode: 8 });
    expect(parseUrlHints("https://x.example/series/mr-robot-s02e08/")).toMatchObject({ season: 2, episode: 8 });
    expect(parseUrlHints("https://x.example/movie/the-matrix")).toBeNull();
  });
});

describe("understandPage: all the page's evidence together", () => {
  it("JSON-LD wins, og:title and the tab title agree", () => {
    const u = understandPage({
      title: "Mr. Robot - Season 2 Episode 8 - StreamSite",
      og: "Watch Mr. Robot Season 2 Episode 8",
      siteName: "StreamSite",
      url: "https://streamsite.example/watch/mr-robot-season-2-episode-8",
      jsonld: [JSON.stringify({ "@type": "TVEpisode", episodeNumber: 8, partOfSeason: { seasonNumber: 2 }, partOfSeries: { name: "Mr. Robot" } })],
    });
    expect(u).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode", from: "jsonld" });
  });
  it("the tab title alone", () => {
    expect(understandPage({ title: "Гледай Mr. Robot сезон 2 епизод 8", url: "https://x.example/" })).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode", from: "title" });
  });
  it("the tab title names the show, the address has the numbers", () => {
    expect(understandPage({ title: "Mr. Robot - StreamSite", siteName: "StreamSite", url: "https://streamsite.example/tv/mr-robot/2/8" })).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode" });
  });
  it("a film is a film", () => {
    expect(understandPage({ title: "The Matrix (1999) - StreamSite", siteName: "StreamSite", url: "https://streamsite.example/movie/the-matrix" })).toMatchObject({ title: "The Matrix", year: 1999, kind: "movie" });
  });
  it("a page with nothing to go on gives an empty title, not a guess", () => {
    expect(understandPage({ title: "StreamSite", siteName: "StreamSite", url: "https://streamsite.example/" })).toMatchObject({ title: "", kind: "unknown", from: "none" });
  });
  it("a single-page site whose tab title never changes: the headline carries the episode", () => {
    expect(understandPage({ title: "StreamSite - Watch free movies and series", siteName: "StreamSite", h1: "Mr. Robot - Season 2 Episode 8", url: "https://streamsite.example/watch/12345" })).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, from: "headline" });
  });
  it("og:title is read before the tab title", () => {
    expect(understandPage({ og: "Mr. Robot S2E8", title: "Home - StreamSite", url: "https://x.example/" })).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, from: "og" });
  });
  it("BUG-205: a site's slogan in og:title and a player's label are no title; the tab title and the player's real line are", () => {
    const meta = { og: "StreamSite - Watch Free Movies & Shows", title: "The Matrix - StreamSite", siteName: "StreamSite", overlay: "YOU ARE WATCHING\n1999\n2h 16m\n8.3\nThe Matrix\nCineSrc", url: "https://streamsite.example/watch/603" };
    expect(understandPage(meta)).toMatchObject({ title: "The Matrix", kind: "movie", from: "title" });
    const tried = titleCandidates(meta).map((c: { title: string }) => c.title);
    expect(tried).not.toContain("Movies & Shows");
    expect(tried).not.toContain("YOU ARE WATCHING");
    expect(parseOverlay(meta.overlay)).toEqual({ titles: ["The Matrix"], year: 1999 });
    for (const slogan of ["Watch Free Movies & Shows", "Movies and TV Series Online", "Филми и сериали онлайн", "Free HD Movies"]) expect(parseTitleText(slogan)).toBeNull();
    for (const label of ["Now Playing", "Up Next", "You're watching"]) expect(parseOverlay(`${label}\nMr. Robot`).titles).toEqual(["Mr. Robot"]);
    // an advert playing in the player names nothing (BUG-205: "Ad" became the title on a news page)
    expect(parseOverlay("Ad\n1 of 3\n:28\nLearn More").titles).toEqual([]);
    expect(titleCandidates({ title: "Trump touts relationship with Xi | CNN Politics", siteName: "CNN", overlay: "Ad\n1 of 3\n:28\nLearn More", url: "https://edition.cnn.example/videos/x" }).map((c: { title: string }) => c.title)).not.toContain("Ad");
  });
});

describe("a site's words that are also a title's (issue 19)", () => {
  const names = (title: string) => titleCandidates({ title }).map(({ via, ...c }: { via: string }) => c);
  it.each([
    ["Free Guy (2021) - Watch Online", { title: "Free Guy", year: 2021 }],
    ["Free Willy (1993)", { title: "Free Willy", year: 1993 }],
    ["Free Solo", { title: "Free Solo" }],
    ["Watch Free Guy Online Free", { title: "Free Guy" }],
    ["The Watch (2012) - Netflix", { title: "The Watch", year: 2012 }],
    ["The Watch S01E02", { title: "The Watch", season: 1, episode: 2 }],
    ["Born Free (1966) - CoolSite", { title: "Born Free", year: 1966 }],
    ["Watch The Matrix (1999) Full Movie Online", { title: "The Matrix", year: 1999 }],
    ["Mission: Impossible - Fallout (2018)", { title: "Mission: Impossible - Fallout", year: 2018 }],
    ["Blade Runner 2049 (2017) - Watch Online", { title: "Blade Runner 2049", year: 2017 }],
    ["9-1-1 Season 3 Episode 4", { title: "9-1-1", season: 3, episode: 4 }],
    ["24 S01E02", { title: "24", season: 1, episode: 2 }],
    ["1917 (2019)", { title: "1917", year: 2019 }],
    ["[HD] Free Guy (2021) [1080p]", { title: "Free Guy", year: 2021 }],
    ["Voir Le Samouraï (1967) en streaming", { title: "Le Samouraï", year: 1967 }],
    ["Гледай Игра на тронове С01Е02 онлайн", { title: "Игра на тронове", season: 1, episode: 2 }],
  ])("%s", (page, first) => {
    expect(names(page)[0]).toEqual(first);
  });
  it("tries the other reading second when both could be the film", () => {
    expect(names("Watch Dogs")).toEqual([{ title: "Watch Dogs" }, { title: "Dogs" }]);
    expect(names("CoolSite - Free Guy (2021)")[1]).toEqual({ title: "Free Guy", year: 2021 });
    expect(names("Wonder Woman 1984").map((c: { title?: string }) => c.title)).toEqual(["Wonder Woman", "Wonder Woman 1984"]);
  });
  it("a page's title or address made to be slow, or with a stray %, is read at once like any other", () => {
    expect(understandPage({ title: "100% Wolf (2020)", url: "https://x.example/film/100%-wolf" })).toMatchObject({ title: "100% Wolf", year: 2020 });
    const started = Date.now();
    for (const s of ["'", "- ", "watch ", "(2021) ", "A ", "free online "]) {
      const long = s.repeat(20_000);
      titleCandidates({ title: `a${long}b`, og: long, h1: long, overlay: long, url: `https://x.example/${encodeURIComponent(long).slice(0, 9999)}`, jsonld: [JSON.stringify({ "@type": "Movie", name: long })] });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it("a number alone is no title", () => {
    expect(names("404")).toEqual([]);
  });
});
