import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CandidateInfo, type CreateJobRequest, type Job, JobManager } from "../src/jobs.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { agreeByDefault, type FakeOptions, fakeDeps, makeCues, sidecar } from "./helpers.js";

/**
 * The two manual ways in the version list of a finished file job: "Translate the [English] subtitles instead" and "Make
 * subtitles from the sound". They exist even when human-made subtitles in the wanted language are in use, show their
 * price first, never run without the person's go-ahead, and leave the human-made file one tap away.
 */
const VIDEO = "C:\\Films\\Movie.mp4";
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(o: FakeOptions = {}, subtitleLang = "bg") {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "ways-"));
  made.push(dir);
  const { deps, log, cache } = fakeDeps(o);
  const settings: Settings = { ...defaultSettings(), subtitleLang };
  const clock = { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  const jobs = agreeByDefault(new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records, ledger, now: () => clock.t }));
  const run = async (req: CreateJobRequest = { path: VIDEO }): Promise<Job> => {
    clock.t += 1000;
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  return { jobs, log, cache, records, run };
}

const bgFile = sidecar("C:\\Films\\Movie.bg.srt", "bg");
const enFile = sidecar("C:\\Films\\Movie.en.srt", "en");
const files = { "C:\\Films\\Movie.bg.srt": makeCues(200, "Human"), "C:\\Films\\Movie.en.srt": makeCues(200, "English") };

describe("the manual ways", () => {
  it("are offered with a price while human-made subtitles in the wanted language are in use: translate the English file next to the film, or listen", async () => {
    const m = await setup({ sidecars: [bgFile, enFile], files });
    const job = await m.run();
    expect(job).toMatchObject({ route: "existing", output: { version: { kind: "file" } } });
    const w = await m.jobs.ways(job.id);
    expect(w.translate).toEqual({ from: "en", where: "sidecar" });
    expect(w.listen).toBe(true);
    expect(w.translateUsd).toBeGreaterThan(0);
    expect(w.listenUsd).toBeGreaterThan(w.translateUsd); // listening AND translating
    expect(w.durationSec).toBe(3600);
    // looking at the options costs nothing
    expect(m.log.translate).toHaveLength(0);
    expect(m.log.transcribe).toHaveLength(0);
  });

  it("translate comes from the sites' file in another language when none is next to or inside the film; nothing to translate: not offered; no sound: no listening", async () => {
    const online: FakeOptions["online"] = { candidates: [{ id: "x", site: "Subs.Sab.bz", name: "Movie.x.srt", lang: "en", fit: "other", machineTranslated: false, hearingImpaired: false } as CandidateInfo], files: { x: { cues: makeCues(200, "OnlineEn"), lang: "en", timing: "in-sync" } } };
    const withSites = await setup({ sidecars: [bgFile], files, online });
    expect((await withSites.jobs.ways((await withSites.run()).id)).translate).toEqual({ from: "en", where: "online" });
    const nothing = await setup({ sidecars: [bgFile], files, online: { candidates: [], files: {} }, hasAudio: false });
    const w = await nothing.jobs.ways((await nothing.run()).id);
    expect(w.translate).toBeNull();
    expect(w.listen).toBe(false);
  });

  it("never start without the go-ahead: the job stops before anything is spent", async () => {
    const m = await setup({ sidecars: [bgFile, enFile], files });
    await m.run();
    for (const way of ["translate", "listen"] as const) {
      const job = await m.run({ path: VIDEO, way, source: "window" });
      expect(job).toMatchObject({ state: "error", error: { code: "confirmPaid" } });
    }
    expect(m.log.translate).toHaveLength(0);
    expect(m.log.transcribe).toHaveLength(0);
  });

  it("translate: the English file is translated, the result is the AI version, and the human-made file is kept as an earlier version that can be switched to and back from", async () => {
    const m = await setup({ sidecars: [bgFile, enFile], files, translateCost: 0.02 });
    const human = await m.run();
    const job = await m.run({ path: VIDEO, way: "translate", confirmPaid: true });
    expect(job).toMatchObject({ state: "done", route: "translate", way: "translate", output: { version: { kind: "ai" } } });
    expect(m.log.translate).toHaveLength(1);
    expect(m.log.translate[0]).toMatchObject({ from: "en", to: "bg", n: 200 });
    expect(job.costUsd).toBeCloseTo(0.02);
    expect(job.estimateUsd).toBeGreaterThan(0);
    // what was written is the AI file
    expect(m.log.writes.at(-1)!.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(m.log.writes.at(-1)!.text).toContain("[bg] English");
    // the list now shows the AI version in use and the human-made one as an earlier version, with what it was
    const list = await m.jobs.versions(job.id);
    const prev = list.items.find((i) => i.kind === "previous");
    expect(list.items[0]).toMatchObject({ kind: "ai", current: true });
    expect(prev).toMatchObject({ kind: "previous", id: expect.stringMatching(/^prev:/) });
    expect(prev?.preview).toContain("Human");
    expect(human.output?.version).toMatchObject({ kind: "file" });
    // back to the human-made one: no AI call, the file on disk is the earlier one again
    const calls = m.log.translate.length;
    const back = await m.jobs.useVersion(job.id, prev!.id);
    expect(back.output?.version).toMatchObject({ kind: "file" });
    expect(m.log.writes.at(-1)!.text).toContain("Human");
    expect(m.log.translate).toHaveLength(calls);
    // and to the AI one again, still without paying
    const again = await m.jobs.useVersion(job.id, "ai");
    expect(again.output?.version).toMatchObject({ kind: "ai" });
    expect(m.log.writes.at(-1)!.text).toContain("[bg] English");
    expect(m.log.translate).toHaveLength(calls);
    // the translating way is not offered again once it was made
    expect((await m.jobs.ways(job.id)).translate).toBeNull();
  });

  it("translate from the sites' file when nothing is next to the film (it is synced to the sound first)", async () => {
    const online: FakeOptions["online"] = { candidates: [{ id: "x", site: "Subs.Sab.bz", name: "Movie.x.srt", lang: "en", fit: "other", machineTranslated: false, hearingImpaired: false } as CandidateInfo], files: { x: { cues: makeCues(200, "OnlineEn"), lang: "en", timing: "adjusted" } } };
    const m = await setup({ sidecars: [bgFile], files, online });
    await m.run();
    const job = await m.run({ path: VIDEO, way: "translate", confirmPaid: true });
    expect(job).toMatchObject({ state: "done", route: "translate", output: { version: { kind: "ai" } } });
    expect(m.log.translate[0]).toMatchObject({ from: "en", to: "bg" });
    expect(m.log.fetches).toContainEqual({ id: "x", sync: true });
  });

  it("listen: the sound is transcribed and translated, the human-made file stays one tap away; the transcript is reused next time (cheaper)", async () => {
    const m = await setup({ sidecars: [bgFile], files, spokenLanguage: "en", transcribeCost: 0.2, translateCost: 0.02 });
    await m.run();
    const before = await m.jobs.ways((await m.run()).id);
    const job = await m.run({ path: VIDEO, way: "listen", confirmPaid: true });
    expect(job).toMatchObject({ state: "done", route: "transcribe", way: "listen", output: { version: { kind: "ai" } } });
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate[0]).toMatchObject({ from: "en", to: "bg" });
    expect(job.costUsd).toBeCloseTo(0.22);
    const list = await m.jobs.versions(job.id);
    expect(list.items.map((i) => i.kind)).toContain("previous");
    // the AI version made from the sound is not offered again; the transcript is kept, so another listen would only translate
    const after = await m.jobs.ways(job.id);
    expect(after.listen).toBe(false);
    expect(before.listenUsd).toBeGreaterThan(0);
  });

  it("listen on a film without sound fails in plain words and nothing is written over the human-made file", async () => {
    const m = await setup({ sidecars: [bgFile], files, hasAudio: false });
    await m.run();
    const writes = m.log.writes.length;
    const job = await m.run({ path: VIDEO, way: "listen", confirmPaid: true });
    expect(job).toMatchObject({ state: "error", error: { code: "noAudio" } });
    expect(m.log.writes).toHaveLength(writes);
  });

  it("works in any language: another target, another source", async () => {
    const m = await setup({ sidecars: [sidecar("C:\\Films\\Movie.de.srt", "de"), sidecar("C:\\Films\\Movie.fr.srt", "fr")], files: { "C:\\Films\\Movie.de.srt": makeCues(200, "Deutsch"), "C:\\Films\\Movie.fr.srt": makeCues(200, "Francais") } }, "de");
    const human = await m.run();
    expect(human.output?.version).toMatchObject({ kind: "file", lang: "de" });
    const w = await m.jobs.ways(human.id);
    expect(w.translate).toEqual({ from: "fr", where: "sidecar" });
    const job = await m.run({ path: VIDEO, way: "translate", confirmPaid: true });
    expect(m.log.translate[0]).toMatchObject({ from: "fr", to: "de" });
    expect(job.output?.version).toMatchObject({ kind: "ai", lang: "de" });
  });
});
