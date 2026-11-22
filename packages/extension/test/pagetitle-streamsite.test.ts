import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { parseOverlay, parseTitleText, parseUrlHints, shortTitle, titleCandidates, understandPage } from "../src/lib/pagetitle.js";

// What https://streamsite.example/watch/tv/62560/2/8 really gives the extension (read from the page in a headless Firefox):
const SITE = {
  title: "Mr. Robot S2:E8 - StreamSite",
  og: "StreamSite",
  siteName: "StreamSite",
  h1: "",
  h2: "",
  url: "https://streamsite.example/watch/tv/62560/2/8",
  // the text on the player, one line each (the episode's name, the year, a rating, an age class, then the numbers and the show)
  overlay: "eps2.6_succ3ss0r.p12\n2015\n8.3\nTV-MA\nS2 E8\nMr. Robot",
  imdb: ["tt4158110"],
};

describe("StreamSite's page: Mr. Robot, season 2, episode 8", () => {
  it("the tab title with a colon is understood, and nothing of the marker is left in the title", () => {
    expect(parseTitleText(SITE.title, ["StreamSite", "streamsite.example"])).toEqual({ title: "Mr. Robot", season: 2, episode: 8 });
  });

  it("the page as a whole: title, season, episode, and the ids its address and its own requests carry", () => {
    const u = understandPage(SITE);
    expect(u).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode", tmdbId: 62560, imdbId: "tt4158110" });
    expect(u.title).not.toMatch(/S2|E8/);
  });

  it("the search never reads \"Mr. Robot S2:E8 S2 E8\" any more", () => {
    const list = titleCandidates(SITE);
    expect(list[0]).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, via: "page" });
    for (const c of list) expect(c.title).not.toMatch(/\bS\d|\bE\d|:E/i);
  });

  it("a tab title that never changes: the numbers come from the address and the show from the text on the player", () => {
    const u = understandPage({ ...SITE, title: "StreamSite - Watch free movies and series", og: "", imdb: [] });
    expect(u).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, from: "player", tmdbId: 62560 });
  });
});

describe("the address /tv/{tmdbId}/{season}/{episode} is a strong signal, read before the tab title", () => {
  const strong = [
    ["https://streamsite.example/watch/tv/62560/2/8", { season: 2, episode: 8, tmdbId: 62560 }],
    ["https://x.example/tv/62560/2/8", { season: 2, episode: 8, tmdbId: 62560 }],
    ["https://x.example/tv/62560/2/8/", { season: 2, episode: 8, tmdbId: 62560 }],
    ["https://x.example/tv/62560-mr-robot/2/8", { season: 2, episode: 8, tmdbId: 62560 }],
    ["https://x.example/watch/tv/62560/season/2/episode/8", { season: 2, episode: 8, tmdbId: 62560 }],
    ["https://x.example/series/tt4158110/2/8", { season: 2, episode: 8, imdbId: "tt4158110" }],
    ["https://x.example/embed/tv/62560/12/134", { season: 12, episode: 134, tmdbId: 62560 }],
    ["https://x.example/watch?season=2&episode=8", { season: 2, episode: 8 }],
  ] as const;
  for (const [url, want] of strong) {
    it(url, () => {
      expect(parseUrlHints(url)).toMatchObject({ ...want, strong: true, kind: "episode" });
    });
  }

  it("/movie/{tmdbId} is a film", () => {
    expect(parseUrlHints("https://streamsite.example/watch/movie/603")).toMatchObject({ tmdbId: 603, kind: "movie", strong: true });
    expect(understandPage({ title: "The Matrix (1999) - StreamSite", siteName: "StreamSite", url: "https://streamsite.example/watch/movie/603" })).toMatchObject({ title: "The Matrix", year: 1999, kind: "movie", tmdbId: 603 });
  });

  it("the address wins over a tab title that says something else", () => {
    const u = understandPage({ title: "Mr. Robot S1:E1 - StreamSite", siteName: "StreamSite", url: "https://streamsite.example/watch/tv/62560/2/8" });
    expect(u).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
  });

  it("an address with other numbers in it is no episode (a resolution, an id)", () => {
    expect(parseUrlHints("https://x.example/watch/12345")).toBeNull();
    expect(parseUrlHints("https://x.example/video/1920x1080")).toBeNull();
    expect(parseUrlHints("https://x.example/movie/the-matrix")).toBeNull();
  });
});

describe("the text on the player", () => {
  it("finds the show next to the line with the season and the episode, skipping the year, the rating and the age class", () => {
    expect(parseOverlay(SITE.overlay)).toEqual({ titles: ["Mr. Robot"], season: 2, episode: 8 });
  });
  it("the show before the numbers works too, and a title with the numbers on its own line", () => {
    expect(parseOverlay("Mr. Robot\nS2 E8\n10\n10\n0:00 / 46:26")).toMatchObject({ titles: ["Mr. Robot"], season: 2, episode: 8 });
    expect(parseOverlay("Mr. Robot S2 · E8")).toMatchObject({ titles: ["Mr. Robot"], season: 2, episode: 8 });
  });
  it("a film: the first line that reads like a title", () => {
    expect(parseOverlay("PG-13\nThe Matrix (1999)\n2h 16m")).toMatchObject({ titles: ["The Matrix"], year: 1999 });
    expect(parseOverlay("")).toEqual({ titles: [] });
  });
});

describe("the fallback chain when the first search finds nothing", () => {
  it("cleaned title, then og:title or the heading, then the player's text, each only once", () => {
    const meta = {
      title: "Mr. Robot: Season 2 Finale Special - StreamSite",
      og: "Mr. Robot S2E8 - Watch Online",
      h1: "Mr. Robot Season 2 Episode 8",
      siteName: "StreamSite",
      url: "https://streamsite.example/watch/tv/62560/2/8",
      overlay: "S2 E8\nMr. Robot",
    };
    const list = titleCandidates(meta) as Array<{ title: string; via: string; season?: number; episode?: number }>;
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(list.every((c) => c.season === 2 && c.episode === 8)).toBe(true);
    const keys = list.map((c) => c.title.toLowerCase());
    expect(new Set(keys).size).toBe(keys.length);
    expect(list.map((c) => c.title)).toContain("Mr. Robot");
    expect(list[0]?.via).toBe("page");
    expect(list.length).toBeLessThanOrEqual(5);
  });

  it("a long title is cut at its first separator", () => {
    expect(shortTitle("Mr. Robot: Season 2 Finale")).toBe("Mr. Robot");
    expect(shortTitle("The Office (US) - Dinner Party")).toBe("The Office");
    expect(shortTitle("Mr. Robot S2:E8")).toBe("Mr. Robot");
    expect(shortTitle("A")).toBe("");
  });

  it("a tab title that names no show: the player's text is read as evidence and gives the title", () => {
    const meta = { title: "Home - StreamSite", siteName: "StreamSite", url: "https://streamsite.example/watch/tv/62560/2/8", overlay: "S2 E8\nMr. Robot" };
    const page = understandPage(meta);
    expect(page).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, from: "player" });
    const list = titleCandidates(meta) as Array<{ title: string; via: string }>;
    expect(list[0]).toMatchObject({ title: "Mr. Robot", via: "page" });
  });

  it("an edited title is the only one tried (the background does that; here the empty case)", () => {
    expect(titleCandidates({ title: "StreamSite", siteName: "StreamSite", url: "https://streamsite.example/" })).toEqual([]);
  });
});
