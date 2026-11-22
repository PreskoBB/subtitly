import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CreateJobRequest, type Job, JobManager } from "../src/jobs.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { agreeByDefault, type FakeOptions, fakeDeps } from "./helpers.js";

/**
 * "Make subtitles from the sound" on a web page: the stream address changes between visits (another server, a fresh
 * token), so the job is remembered by the PAGE. Asking again for the same page reuses the result without pulling the
 * audio or paying again, and a second click while it runs joins the running job.
 */
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(o: FakeOptions = {}) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "stream-"));
  made.push(dir);
  const { deps, log } = fakeDeps(o);
  const settings: Settings = { ...defaultSettings(), subtitleLang: "bg" };
  const clock = { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  const jobs = agreeByDefault(new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records, ledger, now: () => clock.t }));
  const run = async (req: CreateJobRequest): Promise<Job> => {
    clock.t += 1000;
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  return { jobs, log, run };
}

const PAGE = "https://site.example/watch/tv/62560/2/8";
const listen = (streamUrl: string): CreateJobRequest => ({ url: PAGE, streamUrl, title: "Mr. Robot S2:E8", lang: "bg", confirmPaid: true, approvedUsd: 1e9, source: "extension" });

describe("listening to a web page's sound", () => {
  it("remembers the page: a second request reuses the result without pulling the audio again, even from another server", async () => {
    const m = await setup();
    const first = await m.run(listen("https://cdn-a.example/hls/abc/master.m3u8"));
    expect(first).toMatchObject({ state: "done", route: "transcribe", input: { kind: "stream", pageUrl: PAGE } });
    expect(m.log.stream).toHaveLength(1);

    const again = await m.run(listen("https://cdn-b.example/other/master.m3u8?token=fresh"));
    expect(again).toMatchObject({ state: "done", route: "cached" });
    expect(m.log.stream).toHaveLength(1); // no second download, no second transcription
  });

  it("BUG-006: the job stopped after the paid listening (the translation failed): asking again pays for the translation only, and the audio is not fetched again", async () => {
    const m = await setup({ translateFailsOnce: true, transcribeCost: 0.1, translateCost: 0.03 });
    const first = await m.run(listen("https://cdn-a.example/hls/abc/master.m3u8"));
    expect(first.state).toBe("error");
    expect(first.costUsd).toBeCloseTo(0.1); // the listening was paid
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.stream).toHaveLength(1);

    // same page, another server and a fresh token: the words are on disk
    const again = await m.run(listen("https://cdn-b.example/other/master.m3u8?token=fresh"));
    expect(again).toMatchObject({ state: "done", route: "translate" });
    expect(m.log.transcribe).toHaveLength(1); // not heard twice
    expect(m.log.stream).toHaveLength(1); // not downloaded twice
    expect(again.costUsd).toBeCloseTo(0.03); // the translation only
    expect(again.output?.cues).toBeGreaterThan(0);
  });

  it("'translate again' (force) really translates again, but the words already heard are reused (the sound has not changed)", async () => {
    const m = await setup();
    await m.run(listen("https://cdn-a.example/hls/abc/master.m3u8"));
    const forced = await m.run({ ...listen("https://cdn-a.example/hls/abc/master.m3u8"), force: true });
    expect(forced.route).not.toBe("cached");
    expect(m.log.translate).toHaveLength(2);
    expect(m.log.stream).toHaveLength(1);
    expect(m.log.transcribe).toHaveLength(1);
  });

  it("a second click while it runs joins the running job instead of starting (and paying for) another", () => {
    return setup().then(async (m) => {
      const a = m.jobs.create(listen("https://cdn-a.example/hls/abc/master.m3u8"));
      const b = m.jobs.create(listen("https://cdn-b.example/other/master.m3u8"));
      expect(b.id).toBe(a.id);
      await m.jobs.whenIdle();
      expect(m.log.stream).toHaveLength(1);
    });
  });
});
