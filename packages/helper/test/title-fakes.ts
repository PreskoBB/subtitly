import type { Cue, RankedCandidate } from "@subtitly/core";
import type { FindByTitleOptions, FindByTitleResult, TitleFound, TitleQuery } from "@subtitly/core/node";
import type { TitleSearchDeps } from "../src/title-search.js";

export const cues = (n: number, text: (i: number) => string): Cue[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2000, text: text(i) }));

function cand(id: string, lang: string, o: Partial<RankedCandidate> = {}): RankedCandidate {
  return { provider: "fake", providerName: "Fake source", id, lang, name: `Mr.Robot.S02E08.${id}.srt`, downloadUrl: `https://x/${id}`, fingerprintMatch: false, idMatch: true, hearingImpaired: false, machineTranslated: false, score: 1, releaseMatch: 0, tier: "target", sourceRank: -1, reasons: [], season: 2, episode: 8, ...o } as RankedCandidate;
}
function found(c: RankedCandidate, target: string, o: Partial<TitleFound> = {}): TitleFound {
  return {
    key: `${c.provider}:${c.id}`,
    candidate: c,
    source: { provider: c.provider, providerName: c.providerName, downloadUrl: c.downloadUrl, name: c.name, pageUrl: `https://page/${c.id}` },
    lang: c.lang!,
    languageMeasured: true,
    needsTranslation: c.lang !== target,
    cues: cues(40, (i) => `${c.id} line ${i}`),
    srt: "",
    clean: { junkLines: 0, hearingImpairedLines: 0, droppedCues: 0 } as never,
    timingUncertain: true,
    timingBasis: "none",
    coverageOk: true,
    ...o,
  } as TitleFound;
}

/** A fake core: three candidates (bg, bg, en), counts what it was asked and what it downloaded. */
export function fakeTitleDeps(): { deps: TitleSearchDeps; log: { finds: Array<{ q: TitleQuery; o: FindByTitleOptions }>; prepared: string[] } } {
  const log = { finds: [] as Array<{ q: TitleQuery; o: FindByTitleOptions }>, prepared: [] as string[] };
  const candidates = [cand("a", "bg"), cand("b", "bg"), cand("c", "en", { tier: "source" })];
  const deps: TitleSearchDeps = {
    async find(q, o) {
      log.finds.push({ q, o });
      const want = o.only ? candidates.filter((c) => o.only!.includes(`fake:${c.id}`)) : o.fetchAll ? candidates.slice(0, o.maxDownloads ?? 4) : candidates.slice(0, 1);
      const foundList = want.map((c) => found(c, o.targetLang, o.reference ? { timingBasis: "reference", timingUncertain: false, sync: { applied: false, alreadyInSync: true, estimate: { offsetMs: 40, ratio: 1, confidence: 0.9 } } as never } : {}));
      const r: FindByTitleResult = {
        searchedAt: "2026-10-16T10:00:00.000Z",
        outcome: foundList.length ? "found" : "nothing-found",
        query: { ...q, kind: q.season !== undefined ? "episode" : "movie" },
        search: { identity: { imdbId: "tt4158110", title: "Mr. Robot", kind: "episode", via: "title" }, reports: [{ provider: "fake", name: "Fake source", status: "ok", count: 3, ms: 5 }, { provider: "x", name: "Skipped", status: "skipped", count: 0, ms: 0 }], candidates } as never,
        found: foundList,
        tried: foundList.map((f) => ({ provider: "fake", name: f.candidate.name, ok: true })),
        ...(foundList[0] ? { best: foundList[0] } : {}),
      };
      return r;
    },
    async prepare(c, _s, o) {
      log.prepared.push(c.id);
      return found(c, o.targetLang);
    },
  };
  return { deps, log };
}
