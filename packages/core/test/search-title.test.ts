import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Candidate, type SubtitleProvider, type Cue, alignToReference, rankCandidates, parseReleaseName, rejectReason, subsSabBz, subsunacs, transformCues, usableReference, writeSrt } from "../src/index.js";
import { findSubtitlesByTitle, pickBestByTitle, type TitleFound } from "../src/node/index.js";
import { makeZip } from "./helpers-zip.js";

const TMP = fileURLToPath(new URL("../.tmp/title/", import.meta.url));
beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
});
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true });
});

// ---- a Cinemeta that knows one series
const cinemeta = (async (input: string | URL | Request) => {
  const url = String(input);
  const body = /\/catalog\/series\//.test(url) ? { metas: [{ id: "tt4158110", name: "Mr. Robot", releaseInfo: "2015-2019" }] } : { meta: { country: "United States" } };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

const lines = {
  en: (i: number) => `I do not know what you are talking about, we should have left this morning ${i}`,
  bg: (i: number) => `Не знам за какво говориш, трябваше да тръгнем още тази сутрин ${i}`,
  fr: (i: number) => `Je ne sais pas de quoi tu parles, nous aurions dû partir ce matin ${i}`,
};
/** n cues, one every 3 s, 2 s long, from `offset` ms. */
function srt(lang: keyof typeof lines, n = 40, offset = 0, epLabel = ""): string {
  return writeSrt(Array.from({ length: n }, (_, i) => ({ id: i + 1, start: offset + i * 3000, end: offset + i * 3000 + 2000, text: `${lines[lang](i)}${epLabel}` })));
}

interface FakeFile {
  lang: string;
  data: Uint8Array | string;
  name: string;
  season?: number;
  episode?: number;
  downloads?: number;
  imdbId?: string;
}

/** A provider that answers every search with these files; `searches` records what it was asked. */
function provider(files: Record<string, FakeFile>, searches: SearchQueryLog[] = []): SubtitleProvider {
  return {
    id: "fake",
    name: "Fake source",
    homepage: "https://example.test",
    canSearch: () => true,
    search: async (q) => {
      searches.push({ title: q.title, season: q.season, episode: q.episode, imdbId: q.imdbId, langs: q.langs });
      return Object.entries(files).map(([id, f]): Candidate => {
        const c: Candidate = {
          provider: "fake",
          providerName: "Fake source",
          id,
          lang: f.lang,
          name: f.name,
          pageUrl: `https://example.test/${id}`,
          downloadUrl: `https://example.test/dl/${id}`,
          fingerprintMatch: false,
          idMatch: true,
          hearingImpaired: false,
          machineTranslated: false,
          imdbId: f.imdbId ?? "tt4158110",
          release: parseReleaseName(f.name),
        };
        if (f.season !== undefined) c.season = f.season;
        if (f.episode !== undefined) c.episode = f.episode;
        if (f.downloads !== undefined) c.downloads = f.downloads;
        return c;
      });
    },
    download: async (c) => {
      const f = files[c.id]!;
      const isZip = typeof f.data !== "string";
      return { bytes: typeof f.data === "string" ? new TextEncoder().encode(f.data) : f.data, fileName: isZip ? `${c.id}.zip` : `${c.id}.srt` };
    },
  };
}
interface SearchQueryLog {
  title?: string | undefined;
  season?: number | undefined;
  episode?: number | undefined;
  imdbId?: string | undefined;
  langs: string[];
}

const base = { workDir: TMP, fetch: cinemeta };

describe("findSubtitlesByTitle: the episode must be exact", () => {
  it("asks the sources for the series by its IMDb id with the season and episode, in the user's language first", async () => {
    const searches: SearchQueryLog[] = [];
    const p = provider({ bg8: { lang: "bg", data: srt("bg"), name: "Mr. Robot - 02x08", season: 2, episode: 8 } }, searches);
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg" });
    expect(r.outcome).toBe("found");
    expect(r.query).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode" });
    expect(r.search.identity).toMatchObject({ imdbId: "tt4158110", via: "title", season: 2, episode: 8 });
    expect(searches[0]).toMatchObject({ imdbId: "tt4158110", season: 2, episode: 8 });
    expect(searches[0]!.langs[0]).toBe("bg");
    expect(r.best).toMatchObject({ key: "fake:bg8", lang: "bg", needsTranslation: false, timingBasis: "none", timingUncertain: true });
    expect(r.best?.syncSkipped).toMatch(/no subtitle track/);
    expect(r.best?.source).toMatchObject({ providerName: "Fake source", pageUrl: "https://example.test/bg8" });
  });

  it("never settles for another episode, whether the site's own fields or the file name say so", async () => {
    const p = provider({
      e7: { lang: "bg", data: srt("bg"), name: "Mr. Robot - 02x07", season: 2, episode: 7 },
      // the site filed an S02E09 file under episode 8 (this happens on OpenSubtitles): the name gives it away
      mislabelled: { lang: "bg", data: srt("bg"), name: "Mr.Robot.S02E09.INTERNAL.HDTV.x264-KILLERS-bul.srt", season: 2, episode: 8 },
      s3: { lang: "bg", data: srt("bg"), name: "Mr. Robot - 03x08", season: 3, episode: 8 },
      good: { lang: "bg", data: srt("bg", 40, 0, " ok"), name: "Mr.Robot.S02E08.eps2.6_succ3ss0r.p12.HDTV.x264-FLEET.bul.srt", season: 2, episode: 8 },
    });
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg", fetchAll: true });
    expect(r.search.candidates.map((c) => c.id)).toEqual(["good"]);
    expect(r.best?.key).toBe("fake:good");
  });

  it("accepts an episode name like eps2.6_succ3ss0r.p12 through the numbers, and a two-part file that contains the episode", async () => {
    const p = provider({
      named: { lang: "en", data: srt("en"), name: "Mr. Robot - eps2.6_succ3ss0r.p12.WEB.srt", season: 2, episode: 8 },
      double: { lang: "en", data: srt("en", 40, 0, " b"), name: "Mr.Robot.S02E07-E08.HDTV.srt" },
    });
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "en", fetchAll: true });
    expect(r.search.candidates.map((c) => c.id).sort()).toEqual(["double", "named"]);
  });

  it("takes the right episode out of a season pack and refuses a pack that does not have it", async () => {
    const ep = (n: number): string => srt("bg", 40, 0, ` e${n}`);
    const pack = makeZip([7, 8, 9].map((n) => ({ name: `Mr.Robot.S02E0${n}.HDTV.srt`, data: ep(n) })));
    const wrongPack = makeZip([1, 2, 3].map((n) => ({ name: `Mr.Robot.S02E0${n}.HDTV.srt`, data: ep(n) })));
    const p = provider({
      pack: { lang: "bg", data: pack, name: "Mr. Robot - Season 2", season: 2, downloads: 100 },
      wrong: { lang: "bg", data: wrongPack, name: "Mr. Robot - Season 2 (part 1)", season: 2, downloads: 500 },
    });
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg", fetchAll: true });
    expect(r.best?.key).toBe("fake:pack");
    expect(r.best?.cues[0]?.text).toMatch(/ e8$/);
    expect(r.tried.find((t) => !t.ok)?.reason).toMatch(/no file for season 2 episode 8/);
  });
});

describe("findSubtitlesByTitle: language and the order of the choice", () => {
  it("prefers the target language, falls back to the source language and says it needs translating, and checks the text, not the label", async () => {
    const onlyEn = provider({ en: { lang: "en", data: srt("en"), name: "Mr. Robot S02E08", season: 2, episode: 8 } });
    const a = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [onlyEn], targetLang: "bg" });
    expect(a.best).toMatchObject({ lang: "en", needsTranslation: true });
    // a "Bulgarian" file that reads as French is thrown away; the next one is taken
    const mix = provider({
      liar: { lang: "bg", data: srt("fr"), name: "Mr. Robot S02E08 bg", season: 2, episode: 8, downloads: 9999 },
      real: { lang: "bg", data: srt("bg"), name: "Mr. Robot S02E08 bg2", season: 2, episode: 8, downloads: 1 },
    });
    const b = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [mix], targetLang: "bg" });
    expect(b.best?.key).toBe("fake:real");
    expect(b.tried[0]).toMatchObject({ ok: false });
    expect(b.tried[0]!.reason).toMatch(/reads as fr/);
  });

  it("does not assume a language: the same files, another target, another answer", async () => {
    const p = provider({ en: { lang: "en", data: srt("en"), name: "Mr. Robot S02E08 en", season: 2, episode: 8 }, fr: { lang: "fr", data: srt("fr"), name: "Mr. Robot S02E08 fr", season: 2, episode: 8 } });
    const fr = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "fr", sourceLangs: ["en"] });
    expect(fr.best).toMatchObject({ lang: "fr", needsTranslation: false });
    const en = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "en", sourceLangs: ["fr"] });
    expect(en.best).toMatchObject({ lang: "en", needsTranslation: false });
  });

  it("reports nothing-found and no-usable-file honestly", async () => {
    const none = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [provider({})], targetLang: "bg" });
    expect(none.outcome).toBe("nothing-found");
    expect(none.best).toBeUndefined();
    const junk = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [provider({ j: { lang: "bg", data: "not a subtitle", name: "Mr. Robot S02E08", season: 2, episode: 8 } })], targetLang: "bg" });
    expect(junk.outcome).toBe("no-usable-file");
    expect(junk.tried[0]!.ok).toBe(false);
  });

  it("a film works too: title and year, no season", async () => {
    const searches: SearchQueryLog[] = [];
    const cm = (async (input: string | URL | Request) => {
      const url = String(input);
      const body = /\/catalog\/movie\//.test(url) ? { metas: [{ id: "tt0133093", name: "The Matrix", releaseInfo: "1999" }] } : { meta: { country: "United States" } };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const p = provider({ m: { lang: "bg", data: srt("bg"), name: "The.Matrix.1999.BluRay.srt", imdbId: "tt0133093" } }, searches);
    const r = await findSubtitlesByTitle({ title: "The Matrix", year: 1999 }, { workDir: TMP, fetch: cm, providers: [p], targetLang: "bg" });
    expect(r.query.kind).toBe("movie");
    expect(searches[0]).toMatchObject({ imdbId: "tt0133093", season: undefined });
    expect(r.best?.key).toBe("fake:m");
  });

  it("downloads only the asked candidates (the picker's 'use this') and all of them for the list", async () => {
    const p = provider({ a: { lang: "bg", data: srt("bg"), name: "Mr. Robot S02E08 a", season: 2, episode: 8, downloads: 3 }, b: { lang: "bg", data: srt("bg"), name: "Mr. Robot S02E08 b", season: 2, episode: 8, downloads: 2 }, c: { lang: "en", data: srt("en"), name: "Mr. Robot S02E08 c", season: 2, episode: 8, downloads: 1 } });
    const all = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg", fetchAll: true });
    expect(all.found.map((f) => f.key)).toEqual(["fake:a", "fake:b", "fake:c"]);
    const one = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg", only: ["fake:b"] });
    expect(one.found.map((f) => f.key)).toEqual(["fake:b"]);
    const first = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg" });
    expect(first.tried).toHaveLength(1); // the first good file in the user's language ends the automatic search
  });

  it("a subtitle that is far longer than the page's video is passed over when another fits", async () => {
    const p = provider({
      long: { lang: "bg", data: srt("bg", 400), name: "Mr. Robot S02E08 long", season: 2, episode: 8, downloads: 9 },
      fits: { lang: "bg", data: srt("bg", 40), name: "Mr. Robot S02E08 fits", season: 2, episode: 8, downloads: 1 },
    });
    // 40 cues = 2 minutes of subtitles; the video runs 125 s. 400 cues = 20 minutes.
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8, durationSec: 125 }, { ...base, providers: [p], targetLang: "bg" });
    expect(r.best?.key).toBe("fake:fits");
    expect(r.found.find((f) => f.key === "fake:long")).toMatchObject({ coverageOk: false });
  });
});

// ---------------------------------------------------------------------------------------------------- timing from the page's track

/** A believable talking pattern: bursts of lines with pauses, from a fixed seed. */
function speechPattern(count: number, seed = 7): Array<[number, number]> {
  let s = seed;
  const rnd = (): number => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const out: Array<[number, number]> = [];
  let t = 4000;
  for (let i = 0; i < count; i++) {
    const len = 900 + Math.floor(rnd() * 3200);
    out.push([t, t + len]);
    t += len + (rnd() < 0.25 ? 3000 + Math.floor(rnd() * 9000) : 150 + Math.floor(rnd() * 700));
  }
  return out;
}
const asCues = (pat: Array<[number, number]>, text: (i: number) => string): Cue[] => pat.map(([a, b], i) => ({ id: i + 1, start: a, end: b, text: text(i) }));

describe("timing a title-found subtitle against the page's own track", () => {
  const pat = speechPattern(600);
  // the page's English captions split the same speech a little differently from the Bulgarian file
  const reference = asCues(pat, (i) => lines.en(i));
  const bulgarian = asCues(
    pat.map(([a, b]) => [a + 120, b + 60] as [number, number]),
    (i) => lines.bg(i),
  );

  it("finds a late file's shift and a 25 -> 23.976 frame-rate stretch together, and applies them", () => {
    for (const [ratio, offset] of [[1, 3200], [1, -2700], [25 / 23.976, 0], [23.976 / 25, 1500], [1, 0]] as const) {
      const off = transformCues(bulgarian, ratio, offset);
      const al = alignToReference(reference, off);
      const truthDiffs = al.cues.slice(0, 500).map((c, i) => Math.abs(c.start - (bulgarian[i]!.start)));
      const worst = Math.max(...truthDiffs);
      if (ratio === 1 && offset === 0) {
        expect(al.alreadyInSync).toBe(true);
        expect(al.applied).toBe(false);
      } else {
        expect(al.applied).toBe(true);
        expect(al.estimate.confidence).toBeGreaterThan(0.6);
        expect(worst).toBeLessThan(400); // within the cue-to-speech slack
      }
    }
  });

  it("does not trust a subtitle of something else (no pattern in common)", () => {
    const other = asCues(speechPattern(600, 99), (i) => lines.bg(i));
    const al = alignToReference(reference, other);
    expect(al.applied).toBe(false);
    expect(al.alreadyInSync).toBe(false);
    expect(al.timingUncertain).toBe(true);
  });

  it("only uses a track that is long enough to say something", () => {
    expect(usableReference(reference)).toBe(true);
    expect(usableReference(reference.slice(0, 10))).toBe(false);
  });

  it("through findSubtitlesByTitle: the file is moved to the page's timing, and a file that matches in time beats one that cannot", async () => {
    const late = transformCues(bulgarian, 1, 3200);
    const noise = asCues(speechPattern(600, 5), (i) => lines.bg(i));
    const p = provider({
      noise: { lang: "bg", data: writeSrt(noise), name: "Mr. Robot S02E08 first", season: 2, episode: 8, downloads: 500 },
      late: { lang: "bg", data: writeSrt(late), name: "Mr. Robot S02E08 second", season: 2, episode: 8, downloads: 5 },
    });
    const r = await findSubtitlesByTitle({ title: "Mr. Robot", season: 2, episode: 8 }, { ...base, providers: [p], targetLang: "bg", reference });
    // the higher-ranked file does not fit the page's captions, so the search goes on and takes the one that does
    expect(r.tried.map((t) => t.ok)).toEqual([true, true]);
    expect(r.best).toMatchObject({ key: "fake:late", timingBasis: "reference", timingUncertain: false });
    expect(r.best?.sync).toMatchObject({ applied: true });
    expect(Math.abs((r.best!.cues[100]!.start) - bulgarian[100]!.start)).toBeLessThan(400);
  });
});

describe("pickBestByTitle", () => {
  const f = (key: string, o: Partial<TitleFound>): TitleFound => ({ key, needsTranslation: false, coverageOk: true, ...o }) as unknown as TitleFound;
  it("target language first, plausible length second, confirmed timing third, then the search order", () => {
    const list = [f("a", { needsTranslation: true }), f("b", { coverageOk: false }), f("c", {}), f("d", { sync: { applied: true, alreadyInSync: false } as never })];
    expect(pickBestByTitle(list)?.key).toBe("d");
    expect(pickBestByTitle(list.slice(0, 3))?.key).toBe("c");
    expect(pickBestByTitle(list.slice(0, 2))?.key).toBe("b");
    expect(pickBestByTitle([f("a", { needsTranslation: true }), f("z", { needsTranslation: true })], { languageFirst: false })?.key).toBe("a");
  });
});

// ---------------------------------------------------------------------------------------------------- ranking and the providers

describe("ranking for a title search", () => {
  const q = { title: "Mr. Robot", season: 2, episode: 8, imdbId: "tt4158110", langs: ["bg"] };
  const c = (o: Partial<Candidate>): Candidate => ({ provider: "p", providerName: "P", id: "1", name: "x", downloadUrl: "u", fingerprintMatch: false, idMatch: true, hearingImpaired: false, machineTranslated: false, lang: "bg", ...o });
  it("rejects a file whose name is for another episode or season even when the site's fields say otherwise", () => {
    expect(rejectReason(c({ season: 2, episode: 8, release: { title: "Mr Robot", season: 2, episode: 9, edition: [], langTags: [], kind: "episode", reliable: true, raw: "" } }), q)).toMatch(/another episode/);
    expect(rejectReason(c({ season: 2, episode: 8, release: { title: "Mr Robot", season: 3, episode: 8, edition: [], langTags: [], kind: "episode", reliable: true, raw: "" } }), q)).toMatch(/another season/);
    expect(rejectReason(c({ season: 2, episode: 8, release: { title: "Mr Robot", season: 2, episode: 7, episodeEnd: 9, edition: [], langTags: [], kind: "episode", reliable: true, raw: "" } }), q)).toBeUndefined();
    expect(rejectReason(c({ season: 2, release: { title: "Mr Robot", season: 2, edition: [], langTags: [], kind: "episode", reliable: true, raw: "" } }), q)).toBeUndefined();
  });
  it("BUG-205: a file found by title alone must be named for that title (a slogan, a headline or a player's label is no film)", () => {
    const byTitle = (title: string) => ({ title, langs: ["en"] });
    const loose = (name: string, o: Partial<Candidate> = {}): Candidate => c({ idMatch: false, name, release: parseReleaseName(name), ...o });
    // what a site's text search answered for a player's label and for a news headline (TESTER's J matrix)
    expect(rejectReason(loose("Doom at Your Service E13 - Who Are You_.srt"), byTitle("YOU ARE WATCHING"))).toBe("its name is another title");
    expect(rejectReason(loose("Ad.Vitam.2025.1080p.WEBRip.x264.AAC5.1-[GROUPX].srt"), byTitle("Trump touts 'outstanding personal relationship' with Xi"))).toBe("its name is another title");
    expect(rejectReason(loose("Book I The Return Of The Shadow.srt"), byTitle("When I use AI to continue writing the wedding of Guan Gu and Youyou in iPartment 4"))).toBe("its name is another title");
    // the right title, written the ways files and sites write it
    expect(rejectReason(loose("The.Matrix.1999.1080p.BluRay.x264-YIFY"), byTitle("The Matrix"))).toBeUndefined();
    expect(rejectReason(loose("Doom at Your Service E13 - Who Are You_.srt"), byTitle("Doom at Your Service"))).toBeUndefined();
    expect(rejectReason(loose("eps2.6_succ3ss0r.p12.srt", { title: "Mr. Robot", season: 2, episode: 8 }), { ...byTitle("Mr. Robot"), season: 2, episode: 8 })).toBeUndefined();
    // an advert's label as the title: "Ad" is not "Ad Vitam" (BUG-205, the CNN page); a one-word show still finds its files
    expect(rejectReason(loose("Ad.Vitam.2025.1080p.WEBRip.x264.AAC5.1-[GROUPX].srt"), byTitle("Ad"))).toBe("its name is another title");
    expect(rejectReason(loose("x.srt", { title: "Severance - 01x01" }), byTitle("Severance"))).toBeUndefined();
    expect(rejectReason(loose("Dexter - Season 2.srt", { title: "Dexter - Season 2" }), byTitle("Dexter"))).toBeUndefined();
    // one word of a long headline is no title ("Trump" is a film name too)
    expect(rejectReason(loose("Trump.2017.WEBRip.srt"), byTitle("Trump touts 'outstanding personal relationship' with Xi"))).toBe("its name is another title");
    // a word inside another word is no match ("Up" is not in "Breaking Bad")
    expect(rejectReason(loose("Breaking.Bad.S01E01.srt"), byTitle("Up"))).toBe("its name is another title");
    expect(rejectReason(loose("Up.2009.1080p.BluRay.srt"), byTitle("Up"))).toBeUndefined();
    // another writing system cannot be compared: a Bulgarian page title and an English file name of the same film stay
    expect(rejectReason(loose("The.Matrix.1999.BDRip.srt"), byTitle("Матрицата"))).toBeUndefined();
    // an id ties the file to the video: its name does not matter
    expect(rejectReason(loose("whatever.srt", { idMatch: true }), byTitle("The Matrix"))).toBeUndefined();
    expect(rejectReason(loose("whatever.srt", { imdbId: "tt0133093" }), { ...byTitle("The Matrix"), imdbId: "tt0133093" })).toBeUndefined();
  });
  it("puts the exact episode before the season pack", () => {
    const ranked = rankCandidates([c({ id: "pack", season: 2, downloads: 99999 }), c({ id: "ep", season: 2, episode: 8, downloads: 1 })], q, { targetLang: "bg", sourceLangs: ["en"] });
    expect(ranked.map((x) => x.id)).toEqual(["ep", "pack"]);
  });
});

describe("the Bulgarian sites are asked for the single episode and the season pack too", () => {
  const ctx = (fetch: typeof globalThis.fetch) => ({ fetch, timeoutMs: 5000 });
  it("Subs.Sab.bz: by IMDb id, by 'Title 02x08' and by 'Title Season 2', each answer merged without duplicates", async () => {
    const urls: string[] = [];
    const row = (id: number, title: string): string =>
      `<tr class="subs-row"> <td class="c1field">Форум</td> <td class="c1trailer">&nbsp;</td> <td class="c1notice">&nbsp;</td><td class="c2field"><a href="http://subs.sab.bz/index.php?s=abc&amp;act=download&attach_id=${id}" target="_blank" onMouseover="ddrivetip('<b>x</b>','#555')" onMouseout="hideddrivetip()">${title}</a> (2016)</td> <td>17 Jan 2016</td> <td>bg</td> <td>1</td> <td>23.976</td> <td><a href="#">U</a></td> <td><a href="http://www.imdb.com/title/tt4158110" target="_blank">URL</a></td> <td>100</td> <td>x</td> <td>0</td></tr>`;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      const html = /movie=Mr\.%20Robot%2002x08|movie=Mr\.\+Robot\+02x08|02x08/.test(decodeURIComponent(url)) ? row(85981, "Mr. Robot - 02x08") + row(7, "Mr. Robot - Season 4") : row(7, "Mr. Robot - Season 4");
      return new Response(new TextDecoder().decode(new TextEncoder().encode(html)), { headers: { "content-type": "text/html" } });
    }) as typeof globalThis.fetch;
    const found = await subsSabBz().search({ title: "Mr. Robot", season: 2, episode: 8, imdbId: "tt4158110", langs: ["bg"] }, ctx(fetch));
    expect(urls).toHaveLength(3);
    expect(urls.some((u) => /imdb=tt4158110/.test(u))).toBe(true);
    expect(urls.some((u) => /02x08/.test(decodeURIComponent(u)))).toBe(true);
    expect(urls.some((u) => /Season(%20|\+)2/.test(u))).toBe(true);
    expect(found.map((c) => c.id).sort()).toEqual(["7", "85981"]);
    expect(found.find((c) => c.id === "85981")).toMatchObject({ season: 2, episode: 8 });
  });

  it("Subsunacs: asks 'Title 02x08' and 'Title 02', and reads the season out of '02 - Complete Season'", async () => {
    const urls: string[] = [];
    const row = (id: number, title: string): string => `<tr><td class="tdMovie"><a href="/subtitles/${title.replace(/\W+/g, "-")}-${id}/" title="x">${title}</a><span class="smGray">&nbsp;(2015)</span></td><td>10+</td><td>23.976</td><td>----</td><td>0</td><td>mrfeelgood</td><td>7185</td></tr>`;
    const fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(new TextEncoder().encode(row(135949, "Mr. Robot - 02 - Complete Season") + row(135948, "Mr. Robot - 01 - Complete Season")), { headers: { "content-type": "text/html" } });
    }) as typeof globalThis.fetch;
    const found = await subsunacs().search({ title: "Mr. Robot", season: 2, episode: 8, langs: ["bg"] }, ctx(fetch));
    expect(urls).toHaveLength(3);
    expect(found.map((c) => [c.id, c.season])).toEqual([["135949", 2], ["135948", 1]]);
    const ranked = rankCandidates(found, { title: "Mr. Robot", season: 2, episode: 8, langs: ["bg"] }, { targetLang: "bg", sourceLangs: [] });
    expect(ranked.map((c) => c.id)).toEqual(["135949"]); // the season-1 pack cannot hold the episode
  });
});
