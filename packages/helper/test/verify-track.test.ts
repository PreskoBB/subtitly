import type { Cue, RankedCandidate } from "@subtitly/core";
import type { FindByTitleResult, TitleFound } from "@subtitly/core/node";
import { describe, expect, it } from "vitest";
import { type TitleSearchDeps, TitleSearchService, parseTrackToVerify } from "../src/title-search.js";

const speech = (seed: number, words: string[], shift = 0): Cue[] => {
  let s = seed >>> 0;
  const r = (): number => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 0x100000000);
  const out: Cue[] = [];
  let t = 3000;
  while (t < 38 * 60_000) {
    const len = 1200 + Math.floor(r() * 3000);
    out.push({ id: out.length + 1, start: t + shift, end: t + len + shift, text: Array.from({ length: 5 }, () => words[Math.floor(r() * words.length)]).join(" ") });
    t += len + 400 + Math.floor(r() * (r() < 0.2 ? 13_000 : 2500));
  }
  return out;
};
const WORDS = ["камера", "сървър", "огледало", "компания", "приятел", "сигурност", "програма", "телефон", "терапия", "хакерите", "паролата", "корпорация"];
const OTHER = ["градина", "кораб", "музика", "сватба", "планина", "пътуване", "лекарство", "наследство", "ресторант", "училище", "картина", "писмо"];

function cand(id: string, lang: string, episode: number): RankedCandidate {
  return { provider: "fake", providerName: "Fake source", id, lang, name: `Mr.Robot.S02E0${episode}.${id}.srt`, downloadUrl: `https://x/${id}`, fingerprintMatch: false, idMatch: true, hearingImpaired: false, machineTranslated: false, score: 1, releaseMatch: 0, tier: "target", sourceRank: -1, reasons: [], season: 2, episode } as RankedCandidate;
}
function foundOf(c: RankedCandidate, cues: Cue[]): TitleFound {
  return { key: `${c.provider}:${c.id}`, candidate: c, source: { provider: c.provider, providerName: c.providerName, downloadUrl: c.downloadUrl, name: c.name }, lang: c.lang!, languageMeasured: true, needsTranslation: false, cues, srt: "", clean: {} as never, timingUncertain: true, timingBasis: "none", coverageOk: true } as TitleFound;
}

function deps(files: TitleFound[]): { deps: TitleSearchDeps; searches: number[] } {
  const searches: number[] = [];
  return {
    searches,
    deps: {
      async find(q, o) {
        searches.push(o.maxDownloads ?? 0);
        expect(o.reference).toBeUndefined(); // the pool is the sites' files as they are, never aligned to the thing being checked
        const r: FindByTitleResult = {
          searchedAt: "2026-10-17T10:00:00.000Z",
          outcome: "found",
          query: { ...q, kind: "episode" },
          search: { identity: { imdbId: "tt4158110", title: "Mr. Robot", kind: "episode", via: "title" }, reports: [], candidates: files.map((f) => f.candidate) } as never,
          found: files,
          tried: [],
        };
        return r;
      },
      async prepare() {
        throw new Error("not used");
      },
    },
  };
}

const svc = (d: TitleSearchDeps) => new TitleSearchService(d, { workDir: () => "C:\work", env: {} });
const req = { title: "Mr. Robot", season: 2, episode: 8, lang: "bg" };

describe("checking the page's track against the subtitle sites (free)", () => {
  it("the right episode: a match, saying which site's file it was compared with; the search is made once for all tracks", async () => {
    const { deps: d, searches } = deps([foundOf(cand("a", "bg", 8), speech(8, WORDS, 700)), foundOf(cand("b", "en", 8), speech(8, ["camera", "server"], -1500))]);
    const s = svc(d);
    const v = await s.verify(req, { lang: "bg", cues: speech(8, WORDS) });
    expect(v.verdict).toBe("match");
    expect(v.against).toMatchObject({ site: "Fake source", lang: "bg" });
    // a second track of the same page (another language) reuses the downloads
    const v2 = await s.verify(req, { lang: "en", cues: speech(8, ["camera", "server"]) });
    expect(v2.verdict).toBe("match");
    expect(searches).toEqual([5]);
  });

  it("another episode's track: a mismatch", async () => {
    const { deps: d } = deps([foundOf(cand("a", "bg", 8), speech(8, WORDS)), foundOf(cand("b", "bg", 8), speech(8, WORDS, 500))]);
    const v = await svc(d).verify(req, { lang: "bg", cues: speech(7, OTHER) });
    expect(v.verdict).toBe("mismatch");
    expect(v.reason).toBe("no-agreement");
  });

  it("nothing found on the sites: could not check, not an error", async () => {
    const { deps: d } = deps([]);
    expect(await svc(d).verify(req, { lang: "bg", cues: speech(8, WORDS) })).toMatchObject({ verdict: "unchecked", reason: "no-candidates" });
  });

  it("reads the track the extension sends: bounded, numbers only, a real language", () => {
    expect(parseTrackToVerify(null)).toBeUndefined();
    expect(parseTrackToVerify({ cues: "no" })).toBeUndefined();
    const t = parseTrackToVerify({ lang: "BG", cues: [{ start: 0, end: 1000, text: "a" }, { start: 5, end: 3, text: "backwards" }, { start: "x", end: 9, text: "no" }, { start: 2000, end: 3000, text: 5 }] });
    expect(t?.lang).toBe("bg");
    expect(t?.cues).toEqual([{ id: 1, start: 0, end: 1000, text: "a" }, { id: 2, start: 2000, end: 3000, text: "" }]);
  });
});
