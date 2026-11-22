import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CandidateInfo, type Job, JobManager } from "../src/jobs.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { agreeByDefault, type FakeOptions, fakeDeps, makeCues, sidecar } from "./helpers.js";

/**
 * Found by the real-use QA (BUG-001, BUG-002): "Translate again" showed "about Free" when the result of the first job sat
 * next to the film, and after "Make subtitles from the sound" it silently handed back the human-made online file.
 */
const VIDEO = "C:\\Films\\Movie.mp4";
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(o: FakeOptions) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "again-"));
  made.push(dir);
  const { deps, log } = fakeDeps(o);
  const settings = { ...defaultSettings(), subtitleLang: "bg" };
  const clock = { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  const jobs = agreeByDefault(new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records, ledger, now: () => clock.t }));
  const run = async (req: Parameters<JobManager["create"]>[0]): Promise<Job> => {
    clock.t += 1000;
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  return { jobs, log, run };
}

describe("'Translate again' has a real price and keeps the way the person chose", () => {
  it("BUG-001: the result of the first job sits next to the film as <name>.bg.srt: the price of doing it again is shown, never 'about Free'", async () => {
    const o: FakeOptions = { sidecars: [], files: {}, spokenLanguage: "en", transcribeCost: 0.0139, translateCost: 0.0047 };
    const m = await setup(o);
    const first = await m.run({ path: VIDEO, confirmPaid: true });
    expect(first).toMatchObject({ state: "done", route: "transcribe" });
    expect(first.costUsd).toBeGreaterThan(0);
    // the saved file is now a sidecar of the film, in the wanted language
    o.sidecars = [sidecar("C:\\Films\\Movie.bg.srt", "bg")];
    o.files = { "C:\\Films\\Movie.bg.srt": makeCues(200, "Made") };
    const p = await m.jobs.precheck({ path: VIDEO, lang: "bg" });
    expect(p.route).toBe("existing"); // opening it again is free
    expect(p.doneBefore).toBeTruthy();
    expect(p.redoUsd).toBeGreaterThan(0); // doing it again is not
    // with nothing made before there is nothing to redo
    const fresh = await setup({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")], files: { "C:\\Films\\Movie.bg.srt": makeCues(200, "Human") } });
    const q = await fresh.jobs.precheck({ path: VIDEO, lang: "bg" });
    expect(q.route).toBe("existing");
    expect(q.redoUsd).toBeUndefined();
  });

  it("BUG-002: the window sends the manual way again with the same go-ahead, and the job really listens (it is not swapped for the free online file)", async () => {
    const online: FakeOptions["online"] = { candidates: [{ id: "h", site: "Subs.Sab.bz", name: "Movie.bg.srt", lang: "bg", fit: "other", machineTranslated: false, hearingImpaired: false } as CandidateInfo], files: { h: { cues: makeCues(200, "OnlineHuman"), lang: "bg", timing: "in-sync" } } };
    const m = await setup({ sidecars: [], files: {}, spokenLanguage: "en", transcribeCost: 0.0139, translateCost: 0.0047, online });
    const listened = await m.run({ path: VIDEO, way: "listen", confirmPaid: true });
    expect(listened).toMatchObject({ state: "done", route: "transcribe", way: "listen" });
    // "Translate again" on that job, as the window now sends it
    const again = await m.run({ path: VIDEO, force: true, way: listened.way, confirmPaid: true });
    expect(again).toMatchObject({ state: "done", route: "transcribe", way: "listen", output: { version: { kind: "ai" } } });
    expect(again.costUsd).toBeGreaterThan(0);
    // the price shown for it is the way's own price
    const ways = await m.jobs.ways(again.id);
    expect(ways.listenUsd).toBeGreaterThan(0);
    expect(ways.translateUsd).toBeGreaterThan(0);
  });

  it("the window code does it: a job made by a way is asked at that way's price and sent again with its way and the go-ahead", () => {
    const ui = readFileSync(join(__dirname, "..", "ui", "app.js"), "utf8");
    // the yes for the price shown on the "again" card (a way job without a price still carries its go-ahead), and its way
    expect(ui).toContain("confirmPaid: true, approvedUsd: S.againUsd");
    expect(ui).toMatch(/job\.way \? \{ confirmPaid: true \} : \{\}/);
    expect(ui).toMatch(/\.\.\.\(job\.way \? \{ way: job\.way \} : \{\}\)/);
    expect(ui).toMatch(/job\.way === "listen" \? w\?\.listenUsd : w\?\.translateUsd/);
  });
});
