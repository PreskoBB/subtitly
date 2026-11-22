import { describe, expect, it } from "vitest";
import { type TitleSearchDeps, TitleSearchService, parseTitleRequest, previewOf } from "../src/title-search.js";

import { cues, fakeTitleDeps } from "./title-fakes.js";

const service = (deps: TitleSearchDeps) => new TitleSearchService(deps, { workDir: () => "C:\\work", env: {} });
const base = { title: "Mr. Robot", season: 2, episode: 8, lang: "bg" };

describe("title search service", () => {
  it("returns the ranked candidates and the chosen file as cues, in the language asked for", async () => {
    const { deps, log } = fakeTitleDeps();
    const r = await service(deps).find(base);
    expect(r.outcome).toBe("found");
    expect(log.finds[0]!.o).toMatchObject({ targetLang: "bg" });
    expect(log.finds[0]!.q).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
    expect(r.query).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode" });
    expect(r.identity).toMatchObject({ imdbId: "tt4158110" });
    expect(r.sources).toEqual([{ name: "Fake source", status: "ok", count: 3 }]); // skipped sources are not listed
    expect(r.candidates.map((c) => [c.id, c.state, c.needsTranslation, c.fit, !!c.chosen])).toEqual([
      ["fake:a", "ready", false, "episode", true],
      ["fake:b", "pending", false, "episode", false],
      ["fake:c", "pending", true, "episode", false],
    ]);
    expect(r.chosen).toMatchObject({ id: "fake:a", lang: "bg", needsTranslation: false, site: "Fake source", pageUrl: "https://page/a", timing: "uncertain", timingBasis: "none", timingUncertain: true });
    expect(r.chosen!.cues).toHaveLength(40);
    expect(r.chosen!.cues[0]).toEqual({ start: 0, end: 2000, text: "a line 0" });
  });

  it("passes the page's track as the timing reference and reports what the match found", async () => {
    const { deps, log } = fakeTitleDeps();
    const reference: Array<[number, number, number]> = Array.from({ length: 60 }, (_, i) => [i * 3000, i * 3000 + 2000, 30]);
    const r = await service(deps).find({ ...base, reference, durationSec: 2700 });
    const o = log.finds[0]!.o;
    expect(o.reference).toHaveLength(60);
    expect(o.reference![0]).toMatchObject({ start: 0, end: 2000 });
    expect(log.finds[0]!.q.durationSec).toBe(2700);
    expect(r.chosen).toMatchObject({ timing: "in-sync", timingBasis: "reference", timingUncertain: false, offsetMs: 40, confidence: 0.9 });
  });

  it("previews: downloads several candidates for the list, with two lines from the middle of each", async () => {
    const { deps, log } = fakeTitleDeps();
    const svc = service(deps);
    const r = await svc.find({ ...base, previews: 3 });
    expect(log.finds[0]!.o).toMatchObject({ fetchAll: true, maxDownloads: 3 });
    expect(r.candidates.every((c) => c.state === "ready")).toBe(true);
    expect(r.candidates[0]!.preview!.split("\n")).toHaveLength(2);
    expect(r.candidates[0]!.preview).toContain("a line 20");
    // asking again is answered from memory
    await svc.find({ ...base, previews: 3 });
    expect(log.finds).toHaveLength(1);
  });

  it("'use this' / 'try the next one': a picked candidate is handed back as the chosen one, fetched without a new search", async () => {
    const { deps, log } = fakeTitleDeps();
    const svc = service(deps);
    await svc.find(base);
    const r = await svc.find({ ...base, pick: ["fake:b"] });
    expect(log.finds).toHaveLength(1);
    expect(log.prepared).toEqual(["b"]);
    expect(r.chosen!.id).toBe("fake:b");
    expect(r.candidates.find((c) => c.chosen)?.id).toBe("fake:b");
    // picked again: remembered
    await svc.find({ ...base, pick: ["fake:b"] });
    expect(log.prepared).toEqual(["b"]);
  });

  it("a stale download link is retried through a fresh search of just that file; a hopeless one is reported, not thrown", async () => {
    const { deps, log } = fakeTitleDeps();
    let fails = 1;
    const flaky: TitleSearchDeps = { find: deps.find, prepare: async (c, s, o) => (fails-- > 0 ? Promise.reject(new Error("stale")) : deps.prepare(c, s, o)) };
    const svc = service(flaky);
    await svc.find(base);
    const r = await svc.find({ ...base, pick: ["fake:b"] });
    expect(log.finds.at(-1)!.o.only).toEqual(["fake:b"]);
    expect(r.chosen!.id).toBe("fake:b");
    const none = await service({ find: async (q, o) => ({ ...(await deps.find(q, o)), found: [], best: undefined as never, tried: [], outcome: "no-usable-file" }), prepare: async () => Promise.reject(new Error("no")) }).find({ ...base, pick: ["fake:zzz"] });
    expect(none.chosen).toBeUndefined();
    expect(none.outcome).toBe("no-usable-file");
  });

  it("forgets after a while", async () => {
    const { deps, log } = fakeTitleDeps();
    let t = 0;
    const svc = new TitleSearchService(deps, { workDir: () => "w", env: {}, now: () => t, ttlMs: 1000 });
    await svc.find(base);
    t = 5000;
    await svc.find(base);
    expect(log.finds).toHaveLength(2);
  });
});

describe("request parsing", () => {
  it("cleans what the extension sends and never invents a language", () => {
    expect(parseTitleRequest({ title: "  Mr.   Robot ", season: "2", episode: 8, year: 2015, lang: "BG", sourceLangs: ["en", "original", "zz-nonsense", 5], durationSec: 2700.4, pick: ["a", 3] }, "xx")).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, year: 2015, lang: "bg", sourceLangs: ["en", "original"], durationSec: 2700, pick: ["a"] });
    expect(parseTitleRequest({ title: "X" }, "de")).toMatchObject({ lang: "de" });
    // the page's language (its <html lang>) for the Wikidata lookup of a title Cinemeta cannot read
    expect(parseTitleRequest({ title: "Матрицата", pageLang: "bg-BG" }, "bg")).toMatchObject({ pageLang: "bg" });
    expect(parseTitleRequest({ title: "X", pageLang: "<script>" }, "bg")?.pageLang).toBeUndefined();
    expect(parseTitleRequest({ title: "  " }, "de")).toBeUndefined();
    expect(parseTitleRequest({ title: "X", season: -1, episode: 5000, year: 3, durationSec: 5, reference: [[0, 100, 5], [200, 100, 5], "x", [1000, 2000, 0]] }, "de")).toEqual({ title: "X", lang: "de", reference: [[0, 100, 5], [1000, 2000, 20]] });
  });
  it("previewOf takes two lines from the middle", () => {
    expect(previewOf(cues(10, (i) => `<i>line ${i}</i>\nsecond`))).toBe("line 5\nsecond");
    expect(previewOf([])).toBe("");
  });
});
