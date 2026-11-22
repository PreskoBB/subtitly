import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fitOf, makeOnline } from "../src/deps.js";
import { type CandidateInfo, type CreateJobRequest, type FetchedVersion, type Job, JobManager } from "../src/jobs.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { statusLines } from "../src/vlc-bridge.js";
import { agreeByDefault, type FakeOptions, fakeDeps, makeCues, sidecar } from "./helpers.js";

const VIDEO = "C:\\Films\\Movie.mp4";
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

const cand = (id: string, over: Partial<CandidateInfo> = {}): CandidateInfo => ({ id, site: `Site ${id}`, name: `Movie.${id}.srt`, lang: "bg", fit: "other", machineTranslated: false, hearingImpaired: false, ...over });
const version = (label: string, timing: FetchedVersion["timing"] = "in-sync"): FetchedVersion => ({ cues: makeCues(200, label), lang: "bg", timing });

async function setup(o: FakeOptions = {}) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "ver-"));
  made.push(dir);
  const { deps, log, cache } = fakeDeps(o);
  const settings: Settings = { ...defaultSettings(), subtitleLang: "bg" };
  const clock = { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  const jobs = agreeByDefault(new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records, ledger, now: () => clock.t }));
  const run = async (req: CreateJobRequest = { path: VIDEO }): Promise<Job> => {
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  return { jobs, log, cache, records, run, clock };
}

const ONLINE: FakeOptions["online"] = {
  candidates: [cand("a", { fit: "exact", site: "Subs.Sab.bz" }), cand("b", { fit: "release", site: "Subsunacs" }), cand("c", { fit: "other", site: "OpenSubtitles" }), cand("d", { fit: "other", site: "Broken" })],
  files: { "a": version("A"), "b": version("B", "adjusted"), "c": version("C", "uncertain") },
};

describe("the version picker", () => {
  it("lists the version in use first, then the sites' other versions best first with a two-line preview from the middle of the film", async () => {
    const m = await setup({ online: ONLINE, sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await m.run();
    expect(job.output?.version).toMatchObject({ kind: "file" });
    const list = await m.jobs.versions(job.id);
    expect(list.items.map((i) => [i.id, !!i.current])).toEqual([
      ["file", true],
      ["online:a", false],
      ["online:b", false],
      ["online:c", false],
      ["online:d", false],
    ]);
    expect(list.alternatives).toBe(4);
    expect(m.jobs.get(job.id)?.alternatives).toBe(4);
    const b = list.items.find((i) => i.id === "online:b");
    expect(b).toMatchObject({ kind: "online", site: "Subsunacs", fit: "release", lang: "bg" });
    // 3600 s film: the middle is 1800 s, which is cue 601 of a 3 s grid; makeCues(200) ends at 600 s, so the last lines are shown
    expect(b?.preview?.split("\n")).toHaveLength(2);
    expect(b?.preview).toContain("B ");
    // the file that cannot be fetched is still listed, just without a preview
    expect(list.items.find((i) => i.id === "online:d")?.preview).toBeUndefined();
    // looking costs no spending and downloads without syncing
    expect(m.log.fetches.every((f) => !f.sync)).toBe(true);
    expect(job.costUsd).toBe(0);
  });

  it("a file whose text turns out to be another language than its label (Serbian listed as Bulgarian) is never offered", async () => {
    const m = await setup({
      online: { candidates: ONLINE.candidates, files: { a: version("A"), b: version("B", "adjusted") }, wrongLanguage: { c: "sr" } },
      sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")],
    });
    const job = await m.run();
    const list = await m.jobs.versions(job.id);
    expect(list.items.map((i) => i.id)).toEqual(["file", "online:a", "online:b", "online:d"]);
    expect(list.alternatives).toBe(3);
    expect(m.jobs.get(job.id)?.alternatives).toBe(3);
    // it is also gone from the later lists and from "Try the next one"
    expect((await m.jobs.versions(job.id)).items.some((i) => i.id === "online:c")).toBe(false);
    await expect(m.jobs.useVersion(job.id, "online:c")).rejects.toThrow();
    await m.jobs.useNext(job.id);
    await m.jobs.useNext(job.id);
    await expect(m.jobs.useNext(job.id)).rejects.toThrow(); // c is skipped, d is broken
    expect(m.jobs.get(job.id)?.output?.version?.id).toBe("online:b");
  });

  it("'Use this' downloads, syncs and saves it as the film's subtitle file; the previous one is kept and can be restored", async () => {
    const m = await setup({ online: ONLINE, sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await m.run();
    m.log.writes.length = 0;
    const used = await m.jobs.useVersion(job.id, "online:b");
    expect(m.log.fetches.at(-1)).toEqual({ id: "b", sync: true });
    expect(m.log.writes).toHaveLength(1);
    expect(m.log.writes[0]?.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(m.log.writes[0]?.text.startsWith("\ufeff1\n")).toBe(true);
    expect(used.output?.version).toMatchObject({ id: "online:b", kind: "online", site: "Subsunacs", fit: "release", timing: "adjusted" });
    expect(used.output?.onlineSource?.name).toBe("Subsunacs");
    expect(used.reloadSeq).toBe(1);
    expect(used.shiftMs).toBe(0);
    expect(used.timingUncertain).toBeUndefined();

    const after = await m.jobs.versions(job.id);
    expect(after.items[0]).toMatchObject({ id: "online:b", current: true });
    const earlier = after.items.find((i) => i.kind === "previous");
    expect(earlier).toBeDefined();
    // switching back brings the old file back
    m.log.writes.length = 0;
    const back = await m.jobs.useVersion(job.id, earlier?.id as string);
    expect(back.output?.version).toMatchObject({ kind: "file" });
    expect(m.log.writes[0]?.text).toContain("Sidecar 1");
    expect(back.reloadSeq).toBe(2);
  });

  it("an AI-made version shows once it exists, so people can compare and switch back", async () => {
    const m = await setup({ online: ONLINE, transcribeCost: 0.05, translateCost: 0.02 });
    const job = await m.run();
    expect(job.route).toBe("transcribe");
    expect(job.output?.version).toMatchObject({ kind: "ai" });
    expect((await m.jobs.versions(job.id)).items.some((i) => i.kind === "ai" && !i.current)).toBe(false); // it is the one in use
    await m.jobs.useVersion(job.id, "online:a");
    const list = await m.jobs.versions(job.id);
    const ai = list.items.find((i) => i.kind === "ai");
    expect(ai).toMatchObject({ id: "ai", lang: "bg" });
    expect(ai?.preview).toContain("[bg]");
    m.log.writes.length = 0;
    const back = await m.jobs.useVersion(job.id, "ai");
    expect(back.output?.version?.kind).toBe("ai");
    expect(m.log.writes[0]?.text).toContain("[bg] Spoken");
    expect(m.log.transcribe).toHaveLength(1); // nothing was paid for again
    expect(back.costUsd).toBeCloseTo(0.07);
  });

  it("'Try the next one' goes down the list from the one in use and skips files that do not work", async () => {
    const m = await setup({ online: { ...ONLINE, files: { a: version("A"), c: version("C") } }, sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await m.run();
    const first = await m.jobs.useNext(job.id);
    expect(first.output?.version?.id).toBe("online:a");
    const second = await m.jobs.useNext(job.id); // b has no usable file: skipped
    expect(second.output?.version?.id).toBe("online:c");
    await expect(m.jobs.useNext(job.id)).rejects.toThrow(); // d is broken and nothing is left
    expect(m.jobs.get(job.id)?.output?.version?.id).toBe("online:c");
  });

  it("a second click while one is being fetched does nothing twice", async () => {
    const m = await setup({ online: ONLINE, sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await m.run();
    const a = m.jobs.useVersion(job.id, "online:a");
    await expect(m.jobs.useVersion(job.id, "online:b")).rejects.toThrow("busy");
    await a;
    expect(m.log.fetches.filter((f) => f.sync)).toHaveLength(1);
  });

  it("refuses what it cannot do: unknown versions, versions of other languages' nonsense, jobs without a saved file", async () => {
    const m = await setup({ online: ONLINE, sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    const job = await m.run();
    await expect(m.jobs.useVersion(job.id, "nonsense")).rejects.toThrow();
    await expect(m.jobs.useVersion(job.id, "online:zzz")).rejects.toThrow();
    await expect(m.jobs.useVersion(job.id, "prev:1")).rejects.toThrow();
    await expect(m.jobs.versions("missing")).rejects.toThrow();
    // nothing changed
    expect(m.jobs.get(job.id)?.output?.version).toMatchObject({ kind: "file" });
  });

  it("without any online source the list is still the one in use plus the AI-made and earlier versions", async () => {
    const m = await setup({ transcribeCost: 0.05, translateCost: 0.02 });
    const job = await m.run();
    const list = await m.jobs.versions(job.id);
    expect(list.items).toHaveLength(1);
    expect(list.alternatives).toBe(0);
  });

  it("the auto-pick records how well it fits, for the calm 'Using:' line", async () => {
    const m = await setup({ search: { result: { cues: makeCues(200, "Online"), lang: "bg", source: "Subs.Sab.bz", candidateId: "a", fit: "exact", timing: "in-sync", alternatives: 4 } }, online: ONLINE });
    const job = await m.run();
    expect(job.output?.version).toEqual({ id: "online:a", kind: "online", lang: "bg", site: "Subs.Sab.bz", fit: "exact", timing: "in-sync" });
  });
});

describe("VLC loads a replaced file once per change", () => {
  it("a finished job whose file was replaced gets a second 'finished' line with a new id", () => {
    const job = {
      id: "j1", state: "done", createdAt: 0, finishedAt: 1_000_000, source: "vlc", input: { kind: "file", path: "F:\\Films\\Film.mp4", title: "Film" }, lang: "bg", force: false,
      steps: [], costUsd: 0, costKnown: true, output: { path: "F:\\Films\\Film.bg.srt", cues: 10, besideVideo: true }, reloadSeq: 2, reloadAt: 1_100_000,
    } as unknown as Job;
    const lines = statusLines([job], "en", 1_200_000).map((l) => l.split("\t"));
    expect(lines.map((l) => l[0])).toEqual(["j1", "j1.r2"]);
    expect(lines[1]?.[1]).toBe("done");
    expect(lines[1]?.[5]).toMatch(/^file:\/\/\/F:\/Films\/Film\.bg\.srt$/);
    expect(Number(lines[1]?.[3])).toBe(1100);
  });
});

describe("the picker on top of core", () => {
  const ranked = (id: string, over: object = {}) => ({ provider: "p", id, providerName: "Site", name: `Rel.${id}`, lang: "bg", pageUrl: `https://example.test/${id}`, fingerprintMatch: false, releaseMatch: 10, machineTranslated: false, hearingImpaired: false, downloadUrl: "u", ...over });
  const core = (over: Partial<Record<string, unknown>> = {}) =>
    ({
      findSubtitles: async (_p: string, o: { maxDownloads?: number; sync?: boolean; targetLang: string }) => {
        expect(o).toMatchObject({ maxDownloads: 0, sync: false, targetLang: "de" });
        return { search: { candidates: [ranked("1", { fingerprintMatch: true }), ranked("2", { releaseMatch: 80 }), ranked("3")], query: { season: 1, episode: 2 } } };
      },
      describeVideo: async () => ({ parsed: { title: "x" }, readable: true }),
      fetchCandidate: async () => ({ languageOk: true, cues: makeCues(20), detected: { lang: "bg", confidence: 0.9 } }),
      defaultProviders: () => [],
      archiveExtractor: () => async () => [],
      syncSubtitleToMedia: async (cues: unknown) => ({ cues, alreadyInSync: true, applied: false, timingUncertain: false }),
      ...over,
    }) as never;

  it("how well a file fits: exact file, same release, or another release", () => {
    expect(fitOf({ fingerprintMatch: true, releaseMatch: 0 })).toBe("exact");
    expect(fitOf({ fingerprintMatch: false, releaseMatch: 85 })).toBe("release");
    expect(fitOf({ fingerprintMatch: false, releaseMatch: 20 })).toBe("other");
  });

  it("lists what the sites offer without downloading anything, in core's ranking order, for the language asked", async () => {
    const online = makeOnline(() => "w", {}, core());
    const list = await online.candidates({ path: VIDEO, lang: "de", signal: new AbortController().signal });
    expect(list.map((c) => [c.id, c.fit])).toEqual([["p:1", "exact"], ["p:2", "release"], ["p:3", "other"]]);
    expect(list[0]).toMatchObject({ site: "Site", pageUrl: "https://example.test/1", lang: "bg" });
  });

  it("fetching one syncs it to the sound when asked, and says how sure the timing is", async () => {
    const online = makeOnline(() => "w", {}, core());
    const signal = new AbortController().signal;
    await online.candidates({ path: VIDEO, lang: "de", signal });
    expect(await online.fetch({ path: VIDEO, candidateId: "p:1", lang: "de", sync: true, signal })).toMatchObject({ lang: "bg", timing: "in-sync" });
    expect((await online.fetch({ path: VIDEO, candidateId: "p:1", lang: "de", sync: false, signal })).timing).toBe("uncertain");
    await expect(online.fetch({ path: VIDEO, candidateId: "p:9", lang: "de", sync: true, signal })).rejects.toThrow();
  });

  it("a file whose text is not the language it was labelled is not offered as usable", async () => {
    const online = makeOnline(() => "w", {}, core({ fetchCandidate: async () => ({ languageOk: false, cues: makeCues(20) }) }));
    const signal = new AbortController().signal;
    await online.candidates({ path: VIDEO, lang: "de", signal });
    await expect(online.fetch({ path: VIDEO, candidateId: "p:1", lang: "de", sync: true, signal })).rejects.toThrow();
  });
});
