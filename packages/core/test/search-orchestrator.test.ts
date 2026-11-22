import { describe, expect, it } from "vitest";
import {
  type Candidate,
  type RankedCandidate,
  type SearchQuery,
  type SubtitleProvider,
  fetchCandidate,
  parseReleaseName,
  rankCandidates,
  rejectReason,
  searchSubtitles,
} from "../src/index.js";
import { makeZip } from "./helpers-zip.js";

const cand = (o: Partial<Candidate> & { id: string }): Candidate => ({
  provider: "fake",
  providerName: "Fake",
  lang: "en",
  name: o.id,
  downloadUrl: `https://example.test/${o.id}`,
  fingerprintMatch: false,
  idMatch: true,
  hearingImpaired: false,
  machineTranslated: false,
  ...o,
});

function fake(id: string, search: (q: SearchQuery) => Candidate[] | Promise<Candidate[]>, extra: Partial<SubtitleProvider> = {}): SubtitleProvider {
  return {
    id,
    name: id,
    homepage: "https://example.test",
    canSearch: () => true,
    search: async (q) => search(q),
    download: async () => ({ bytes: new Uint8Array() }),
    ...extra,
  };
}

const json = (v: unknown): Response => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
/** Cinemeta stand-in. */
function cinemeta(metas: Array<{ id: string; name: string; releaseInfo: string }>, country?: string): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (/\/catalog\//.test(url)) return json({ metas });
    if (/\/meta\//.test(url)) return json({ meta: { country } });
    return new Response("no", { status: 404 });
  }) as typeof fetch;
}

describe("searchSubtitles", () => {
  it("uses the target language it is given (nothing is assumed) and skips providers that hold other languages", async () => {
    let asked: string[] = [];
    const providers = [
      fake("any", (q) => {
        asked = q.langs;
        return [cand({ id: "a", lang: "ar" }), cand({ id: "b", lang: "en" }), cand({ id: "c", lang: "bg" })];
      }),
      fake("bg-only", () => [cand({ id: "x", lang: "bg" })], { languages: ["bg"] }),
    ];
    const r = await searchSubtitles({ imdbId: "tt0133093", title: "The Matrix" }, { targetLang: "ar", providers, fetch: cinemeta([]) });
    expect(r.wantedLangs).toEqual(["ar", "en"]);
    expect(asked).toEqual(["ar", "en"]);
    expect(r.candidates.map((c) => c.id)).toEqual(["a", "b"]); // bg is not wanted: dropped
    expect(r.candidates[0]!.tier).toBe("target");
    expect(r.reports.find((x) => x.provider === "bg-only")).toMatchObject({ status: "skipped" });
    expect(r.outcome).toBe("found");
  });

  it("resolves 'original' to the film's original language from its production country", async () => {
    const providers = [fake("p", () => [cand({ id: "ko", lang: "ko" }), cand({ id: "en", lang: "en" }), cand({ id: "es", lang: "es" })])];
    const r = await searchSubtitles(
      { title: "Parasite", year: 2019, release: parseReleaseName("Parasite.2019.1080p.BluRay.x264-GRP.mkv") },
      { targetLang: "es", providers, fetch: cinemeta([{ id: "tt6751668", name: "Parasite", releaseInfo: "2019" }], "South Korea") },
    );
    expect(r.identity).toMatchObject({ imdbId: "tt6751668", via: "title", originalLang: "ko" });
    expect(r.wantedLangs).toEqual(["es", "en", "ko"]);
    expect(r.candidates.map((c) => c.id)).toEqual(["es", "en", "ko"]); // target, then English, then the original language
  });

  it("lets the caller choose the fallback languages", async () => {
    const providers = [fake("p", () => [cand({ id: "fr", lang: "fr" }), cand({ id: "en", lang: "en" })])];
    const r = await searchSubtitles({ imdbId: "tt1" }, { targetLang: "de", sourceLangs: ["fr"], providers, fetch: cinemeta([]) });
    expect(r.wantedLangs).toEqual(["de", "fr"]);
    expect(r.candidates.map((c) => c.id)).toEqual(["fr"]);
  });

  it("identifies the video from its file hash and lets the hash beat the file name", async () => {
    let stage2: SearchQuery | undefined;
    const legacy = fake("opensubtitles-legacy", (q) => {
      if (q.hash) return [cand({ id: "h1", provider: "opensubtitles-legacy", fingerprintMatch: true, imdbId: "tt2306299", season: 2, episode: 1, year: 2014, lang: "en" })];
      return [];
    });
    const other = fake("other", (q) => {
      stage2 = q;
      return [cand({ id: "o1", season: 2, episode: 1, imdbId: "tt2306299" })];
    });
    const r = await searchSubtitles(
      { hash: "8e245d9679d31e12", size: 12909756, title: "Breaking Bad", season: 2, episode: 5, release: parseReleaseName("Breaking.Bad.S02E05.mkv") },
      { targetLang: "en", providers: [legacy, other], fetch: cinemeta([{ id: "tt0903747", name: "Breaking Bad", releaseInfo: "2008" }]) },
    );
    expect(r.identity).toMatchObject({ imdbId: "tt2306299", via: "fingerprint", season: 2, episode: 1 });
    expect(r.identity.conflict).toContain("tt0903747");
    expect(stage2).toMatchObject({ imdbId: "tt2306299", season: 2, episode: 1, hash: "8e245d9679d31e12" });
    expect(r.candidates[0]).toMatchObject({ id: "h1", fingerprintMatch: true });
  });

  it("ignores hash hits for a different title than most hits agree on (the hash database has wrong attachments)", async () => {
    const hit = (id: string, imdbId: string, title: string): Candidate => cand({ id, provider: "opensubtitles-legacy", fingerprintMatch: true, imdbId, title, lang: "en" });
    const legacy = fake("opensubtitles-legacy", (q) => (q.hash ? [hit("1", "tt0086998", "Breakin'"), hit("2", "tt0086998", "Breakin'"), hit("3", "tt0364569", "Oldboy")] : []));
    const r = await searchSubtitles({ hash: "8e245d9679d31e12", size: 12909756 }, { targetLang: "en", providers: [legacy], fetch: cinemeta([]) });
    expect(r.identity).toMatchObject({ imdbId: "tt0086998", title: "Breakin'", via: "fingerprint" });
    expect(r.candidates.map((c) => c.id)).toEqual(["1", "2"]);
  });

  it("reports a source that does not answer as a timeout and still returns the others", async () => {
    const hang = fake("hang", () => new Promise<Candidate[]>(() => {}));
    const good = fake("good", () => [cand({ id: "g" })]);
    const t0 = Date.now();
    const r = await searchSubtitles({ imdbId: "tt1" }, { targetLang: "en", providers: [hang, good], fetch: cinemeta([]), providerTimeoutMs: 80 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.reports.find((x) => x.provider === "hang")?.status).toBe("timeout");
    expect(r.outcome).toBe("found");
  });

  it("returns a clean 'nothing found' with a timestamp, and tells that apart from sources being down", async () => {
    const before = Date.now();
    const empty = await searchSubtitles({ imdbId: "tt1" }, { targetLang: "en", providers: [fake("a", () => [])], fetch: cinemeta([]) });
    expect(empty.outcome).toBe("nothing-found");
    expect(empty.candidates).toEqual([]);
    expect(Date.parse(empty.searchedAt)).toBeGreaterThanOrEqual(before - 1);
    expect(new Date(empty.searchedAt).toISOString()).toBe(empty.searchedAt);

    const down = await searchSubtitles(
      { imdbId: "tt1" },
      { targetLang: "en", providers: [fake("a", () => Promise.reject(new Error("HTTP 503"))), fake("b", () => Promise.reject(new Error("network error")))], fetch: cinemeta([]) },
    );
    expect(down.outcome).toBe("sources-unavailable");
    expect(down.reports.map((x) => x.status)).toEqual(["error", "error"]);
    expect(down.searchedAt).toBeTruthy();
  });

  it("does not look up names that say nothing", async () => {
    let called = false;
    const f = (async () => {
      called = true;
      return json({ metas: [] });
    }) as unknown as typeof fetch;
    const r = await searchSubtitles({ title: "video123", release: parseReleaseName("video123.mp4") }, { targetLang: "en", providers: [fake("a", () => [])], fetch: f });
    expect(called).toBe(false);
    expect(r.outcome).toBe("nothing-found");
  });
});

describe("ranking", () => {
  const video = parseReleaseName("Film.2010.1080p.BluRay.x264-GRP.mkv");
  const q: SearchQuery = { langs: ["bg", "en"], release: video, title: "Film", year: 2010, imdbId: "tt1" };
  const rank = (cs: Candidate[], o: { languageFirst?: boolean } = {}): RankedCandidate[] => rankCandidates(cs, q, { targetLang: "bg", sourceLangs: ["en"], ...o });

  const fpEn = cand({ id: "fp-en", lang: "en", fingerprintMatch: true, release: parseReleaseName("something.else.srt") });
  const relBg = cand({ id: "rel-bg", lang: "bg", release: parseReleaseName("Film.2010.1080p.BluRay.x264-GRP.srt"), downloads: 5 });
  const popBg = cand({ id: "pop-bg", lang: "bg", release: parseReleaseName("Film.2010.720p.WEB-DL.x264-OTHER.srt"), downloads: 100000, rating: 9 });
  const hiBg = cand({ id: "hi-bg", lang: "bg", hearingImpaired: true, release: parseReleaseName("Film.2010.1080p.BluRay.x264-GRP.srt"), downloads: 99999 });
  const relEn = cand({ id: "rel-en", lang: "en", release: parseReleaseName("Film.2010.1080p.BluRay.x264-GRP.srt") });
  const machine = cand({ id: "machine", lang: "bg", machineTranslated: true, release: parseReleaseName("Film.2010.1080p.BluRay.x264-GRP.srt") });

  it("puts the target language first by default, then fingerprint, release match, hearing-impaired, popularity", () => {
    expect(rank([popBg, fpEn, hiBg, relEn, machine, relBg]).map((c) => c.id)).toEqual(["rel-bg", "hi-bg", "pop-bg", "fp-en", "rel-en", "machine"]);
  });

  it("sorts exactly as specified (fingerprint > release > language) with languageFirst off", () => {
    expect(rank([popBg, fpEn, hiBg, relEn, machine, relBg], { languageFirst: false }).map((c) => c.id)).toEqual(["fp-en", "rel-bg", "hi-bg", "rel-en", "pop-bg", "machine"]);
  });

  it("explains itself", () => {
    const [best] = rank([relBg]);
    expect(best!.reasons.join(" ")).toMatch(/same release group GRP/);
    expect(best!.tier).toBe("target");
    expect(rank([fpEn])[0]!.reasons[0]).toBe("exact file hash match");
  });

  it("prefers an exact episode to a season pack, and a film to a trilogy pack", () => {
    const ep: SearchQuery = { langs: ["en"], season: 2, episode: 5, imdbId: "tt9" };
    const out = rankCandidates(
      [cand({ id: "pack", season: 2, downloads: 9999 }), cand({ id: "exact", season: 2, episode: 5, downloads: 1 }), cand({ id: "wrong", season: 2, episode: 6 })],
      ep,
      { targetLang: "en", sourceLangs: [] },
    );
    expect(out.map((c) => c.id)).toEqual(["exact", "pack"]);
    const mv = rank([cand({ id: "trilogy", lang: "bg", title: "Film Trilogy", downloads: 99999 }), cand({ id: "single", lang: "bg", title: "Film", downloads: 3 })]);
    expect(mv.map((c) => c.id)).toEqual(["single", "trilogy"]);
  });

  it("drops files that cannot belong to this video", () => {
    expect(rejectReason(cand({ id: "x", season: 1, episode: 2 }), { langs: [], season: 2, episode: 5 })).toBe("different episode");
    expect(rejectReason(cand({ id: "x", year: 1990 }), q)).toBe("different year");
    expect(rejectReason(cand({ id: "x", imdbId: "tt2" }), q)).toBe("different IMDb title");
    expect(rejectReason(cand({ id: "x", idMatch: false, title: "Completely Different" }), q)).toBe("different title");
    expect(rejectReason(cand({ id: "x", fingerprintMatch: true, year: 1990, imdbId: "tt2" }), q)).toBeUndefined();
  });
});

describe("fetchCandidate", () => {
  const srtFor = (n: number, line: string): string => Array.from({ length: n }, (_, i) => `${i + 1}\n00:00:${String(i * 2).padStart(2, "0")},000 --> 00:00:${String(i * 2 + 1).padStart(2, "0")},500\n${line} ${i}\n`).join("\n");
  const ranked = (c: Candidate): RankedCandidate => ({ ...c, score: 1, releaseMatch: 0, tier: "target", sourceRank: -1, reasons: [] });
  const bg = "Не знам за какво говориш, трябваше да тръгнем тази сутрин, но ти не искаше да ме чуеш. Какво искаш от мен сега?";
  const withBytes = (bytes: Uint8Array, fileName: string): SubtitleProvider => fake("fake", () => [], { download: async () => ({ bytes, fileName }) });

  it("picks the right episode out of a season pack, reads the language from the text, and cleans adverts", async () => {
    const pack = makeZip([
      { name: "Show.S02E04.srt", data: srtFor(12, "wrong episode") },
      { name: "Show.S02E05.srt", data: `${srtFor(12, bg)}\n13\n00:00:30,000 --> 00:00:32,000\nwww.some-subs-site.com\n` },
    ]);
    const got = await fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(pack, "pack.zip")], { season: 2, episode: 5 });
    expect(got.entryName).toBe("Show.S02E05.srt");
    expect(got.cues).toHaveLength(12);
    expect(got.detected?.lang).toBe("bg");
    expect(got.languageOk).toBe(true);
    expect(got.clean.junkLines).toBe(1);
  });

  it("refuses a season pack that does not hold the wanted episode", async () => {
    const pack = makeZip([
      { name: "Show.S01E04.srt", data: srtFor(12, bg) },
      { name: "Show.S01E05.srt", data: srtFor(12, bg) },
    ]);
    await expect(fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(pack, "pack.zip")], { season: 2, episode: 5 })).rejects.toThrow(/no file for season 2 episode 5/);
    // a single-file archive is taken on trust
    const single = makeZip([{ name: "subtitle.srt", data: srtFor(12, bg) }]);
    await expect(fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(single, "one.zip")], { season: 2, episode: 5 })).resolves.toBeTruthy();
  });

  it("flags a file whose text is not the language the source claimed", async () => {
    const got = await fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(new TextEncoder().encode(srtFor(40, "I do not know what you are talking about, we should have left this morning")), "x.srt")]);
    expect(got.detected?.lang).toBe("en");
    expect(got.languageOk).toBe(false);
  });

  it("rejects a Serbian file that a site labelled Bulgarian, and a real Bulgarian one passes", async () => {
    const pad = (n: number): string => String(n).padStart(2, "0");
    const lines = (l1: string, l2: string): string =>
      Array.from({ length: 30 }, (_, i) => [String(i + 1), `00:00:${pad(i * 2)},000 --> 00:00:${pad(i * 2 + 1)},500`, i % 2 ? l2 : l1, ""].join("\n")).join("\n");
    const sr = lines("Где идеш у ово доба?", "Само шетам. Није ми свеједно, шта ћу овде.");
    const gotSr = await fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(new TextEncoder().encode(sr), "sr.srt")]);
    expect(gotSr.detected?.lang).toBe("sr");
    expect(gotSr.languageOk).toBe(false);
    const bgFile = lines("Къде отиваш толкова късно?", "Просто се разхождам. Няма какво да правя вкъщи, защо питаш?");
    const gotBg = await fetchCandidate(ranked(cand({ id: "z", lang: "bg" })), [withBytes(new TextEncoder().encode(bgFile), "bg.srt")]);
    expect(gotBg.detected?.lang).toBe("bg");
    expect(gotBg.languageOk).toBe(true);
  });

  it("fails clearly when the archive has no subtitles or needs an extractor", async () => {
    const empty = makeZip([{ name: "readme.txt", data: "hi" }]);
    await expect(fetchCandidate(ranked(cand({ id: "z" })), [withBytes(empty, "e.zip")])).rejects.toThrow(/no subtitle file/);
    const rar = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
    await expect(fetchCandidate(ranked(cand({ id: "z" })), [withBytes(rar, "a.rar")])).rejects.toThrow(/RAR/);
  });
});
