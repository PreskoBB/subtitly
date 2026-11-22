import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accountView } from "../src/account.js";
import { EUR_PER_USD, estimateUsd, hoursOfVideo, pricePerHour, usdToEur } from "../src/estimate.js";
import { type CreateJobRequest, type Job, JobManager } from "../src/jobs.js";
import { DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSLATION_MODEL, TRANSCRIPTION_MODELS } from "../src/models.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { searchOnline } from "../src/deps.js";
import { type FakeOptions, agreeByDefault, fakeDeps, makeCues, sidecar } from "./helpers.js";

const VIDEO = "C:\\Films\\Movie.mp4";
const OTHER = "C:\\Films\\Other.mp4";
const HOUR = 3600;
const MODELS = { translationModel: DEFAULT_TRANSLATION_MODEL, transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL };

// scratch files live under the repository's .subtitly-work, never in the system temp folder
const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

async function money(o: FakeOptions = {}, init: { cap?: number; clock?: { t: number } } = {}) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "rec-"));
  made.push(dir);
  const { deps, log, cache } = fakeDeps(o);
  const settings: Settings = { ...defaultSettings(), subtitleLang: "bg" };
  const clock = init.clock ?? { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  let cap = init.cap ?? 0;
  const jobs = agreeByDefault(
    new JobManager({
      deps,
      settings: () => settings,
      workDir: () => "C:\\work",
      outputDir: () => "C:\\Subtitly",
      records,
      ledger,
      capUsd: () => cap,
      now: () => clock.t,
    }),
  );
  const run = async (req: CreateJobRequest = { path: VIDEO }): Promise<Job> => {
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  return { jobs, log, cache, records, ledger, settings, clock, run, setCap: (v: number) => void (cap = v) };
}

describe("cost estimate", () => {
  it("is duration times the chosen models' prices: nothing for free sources, translation only, or listening plus translation", () => {
    const p = pricePerHour(MODELS);
    expect(p.listen).toBeGreaterThan(0);
    expect(p.translate).toBeGreaterThan(0);
    expect(estimateUsd("free", 2 * HOUR, MODELS)).toBe(0);
    expect(estimateUsd("translate", 2 * HOUR, MODELS)).toBeCloseTo(2 * p.translate);
    expect(estimateUsd("transcribe", 2 * HOUR, MODELS)).toBeCloseTo(2 * (p.listen + p.translate));
    expect(estimateUsd("transcribe", 0, MODELS)).toBe(0);
  });

  it("follows the model picked in Settings", () => {
    const cheap = estimateUsd("translate", HOUR, MODELS);
    const best = estimateUsd("translate", HOUR, { ...MODELS, translationModel: "google/gemini-3.8-flash" });
    expect(best).toBeGreaterThan(cheap);
  });

  it("turns a credit into hours of video and dollars into euros", () => {
    const p = pricePerHour(MODELS);
    expect(hoursOfVideo(3 * (p.listen + p.translate), MODELS)).toBeCloseTo(3);
    expect(hoursOfVideo(-1, MODELS)).toBe(0);
    expect(usdToEur(2)).toBeCloseTo(2 * EUR_PER_USD);
  });

  it("is set on the job before anything is spent", async () => {
    const m = await money();
    const job = await m.run();
    expect(job.estimateUsd).toBeCloseTo(estimateUsd("transcribe", HOUR, MODELS));
    const t = await money({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] });
    expect((await t.run()).estimateUsd).toBeCloseTo(estimateUsd("translate", HOUR, MODELS));
    const free = await money({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    expect((await free.run()).estimateUsd).toBeUndefined();
  });
});

describe("precheck: what a request would do and cost", () => {
  it("free when the subtitles already exist, translation only when another language exists, listening when nothing exists", async () => {
    const a = await money({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    expect(await a.jobs.precheck({ path: VIDEO })).toMatchObject({ route: "existing", estimateUsd: 0, durationSec: HOUR });
    const b = await money({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] });
    const pb = await b.jobs.precheck({ path: VIDEO });
    expect(pb.route).toBe("translate");
    expect(pb.estimateUsd).toBeCloseTo(estimateUsd("translate", HOUR, MODELS));
    const c = await money();
    const pc = await c.jobs.precheck({ path: VIDEO });
    expect(pc.route).toBe("transcribe");
    expect(pc.estimateUsd).toBeCloseTo(estimateUsd("transcribe", HOUR, MODELS));
  });

  it("knows a film was done before: free to open again, 'translate again' has its own price", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")], translateCost: 0.011 });
    await m.run();
    const p = await m.jobs.precheck({ path: VIDEO });
    expect(p.route).toBe("cached");
    expect(p.estimateUsd).toBe(0);
    expect(p.doneBefore).toMatchObject({ model: DEFAULT_TRANSLATION_MODEL, costUsd: 0.011 });
    expect(p.redoUsd).toBeCloseTo(estimateUsd("translate", HOUR, MODELS));
  });

  it("reports a running job for the same film and language (the window opens that one)", async () => {
    const m = await money({ delayMs: 30 });
    const job = m.jobs.create({ path: VIDEO });
    expect((await m.jobs.precheck({ path: VIDEO })).activeJobId).toBe(job.id);
    expect((await m.jobs.precheck({ path: VIDEO, lang: "de" })).activeJobId).toBeUndefined();
    await m.jobs.whenIdle();
  });
});

describe("double click", () => {
  it("asking twice for the same film and language starts one job and pays once", async () => {
    const m = await money({ delayMs: 10 });
    const a = m.jobs.create({ path: VIDEO });
    const b = m.jobs.create({ path: VIDEO });
    expect(b.id).toBe(a.id);
    await m.jobs.whenIdle();
    expect(m.jobs.list().filter((j) => j.input.path === VIDEO)).toHaveLength(1);
    expect(m.log.transcribe).toHaveLength(1);
  });

  it("another language is a different job", async () => {
    const m = await money({ delayMs: 10 });
    const a = m.jobs.create({ path: VIDEO });
    const b = m.jobs.create({ path: VIDEO, lang: "de" });
    expect(b.id).not.toBe(a.id);
    await m.jobs.whenIdle();
  });
});

describe("never pay twice", () => {
  it("a finished film is opened from the record, free; the work is not repeated by a plain request", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    const first = await m.run();
    expect(first.route).toBe("transcribe");
    expect(first.costUsd).toBeCloseTo(0.07);
    const again = await m.run();
    expect(again.state).toBe("done");
    expect(again.route).toBe("cached");
    expect(again.costUsd).toBe(0);
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(1);
    // the result of the earlier model is used even after the model was changed
    m.settings.translationModel = "google/gemini-3.8-flash";
    const other = await m.run();
    expect(other.route).toBe("cached");
    expect(m.log.translate).toHaveLength(1);
  });

  it("'Translate again' is explicit: it pays for the translation only, the words are reused, the story notes too", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02, storyNotes: true });
    await m.run();
    const redo = await m.run({ path: VIDEO, force: true });
    expect(redo.route).toBe("transcribe");
    expect(redo.costUsd).toBeCloseTo(0.02);
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(2);
    expect(m.log.bibles[0]).toBeUndefined();
    expect(m.log.bibles[1]).toEqual({ characters: ["for bg"] });
    expect(redo.estimateUsd).toBeCloseTo(estimateUsd("translate", HOUR, MODELS));
  });

  it("a second language reuses the words: only the translation is paid", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    await m.run();
    const de = await m.run({ path: VIDEO, lang: "de" });
    expect(de.state).toBe("done");
    expect(de.costUsd).toBeCloseTo(0.02);
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate.map((x) => x.to)).toEqual(["bg", "de"]);
  });

  it("words made with another speech model are reused, not paid for again", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    await m.run();
    const other = TRANSCRIPTION_MODELS.find((x) => x.id !== DEFAULT_TRANSCRIPTION_MODEL)?.id as string;
    m.settings.transcriptionModel = other;
    await m.run({ path: VIDEO, lang: "de" });
    expect(m.log.transcribe).toHaveLength(1);
  });

  it("a retry after a failed translation does not listen again", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    const realTranslate = m.jobs["ctx"].deps.translate;
    let fail = true;
    m.jobs["ctx"].deps.translate = async (p) => {
      if (fail) throw new Error("connection lost");
      return realTranslate(p);
    };
    const bad = await m.run();
    expect(bad.state).toBe("error");
    expect(m.log.transcribe).toHaveLength(1);
    fail = false;
    const retry = await m.run();
    expect(retry.state).toBe("done");
    expect(m.log.transcribe).toHaveLength(1);
    expect(retry.costUsd).toBeCloseTo(0.02);
  });
});

describe("monthly spending limit", () => {
  it("stops a job that would pass the limit, before anything is spent, and resumes when the limit is raised", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    m.setCap(0.01);
    const stopped = await m.run();
    expect(stopped.state).toBe("error");
    expect(stopped.error?.code).toBe("cap");
    expect(stopped.error?.fix).toBe("settings");
    expect(stopped.error?.capUsd).toBe(0.01);
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBe(0);
    m.setCap(5);
    const ok = await m.run();
    expect(ok.state).toBe("done");
  });

  it("counts what was really spent this month toward the limit", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    const est = estimateUsd("transcribe", HOUR, MODELS);
    m.setCap(est + 0.01);
    expect((await m.run({ path: VIDEO })).state).toBe("done");
    expect(m.ledger.monthUsd()).toBeCloseTo(0.07);
    const second = await m.run({ path: OTHER });
    expect(second.error?.code).toBe("cap");
  });

  it("starts from zero in a new month, and 0 means no limit", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    m.ledger.add(3);
    expect(m.ledger.monthUsd()).toBe(3);
    m.clock.t += 40 * 24 * 3600 * 1000;
    expect(m.ledger.monthUsd()).toBe(0);
    m.setCap(0);
    expect((await m.run()).state).toBe("done");
  });

  it("free work is never stopped by the limit", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")] });
    m.setCap(0.0001);
    m.ledger.add(10);
    expect((await m.run()).state).toBe("done");
  });
});

describe("not found last time: ask before paying", () => {
  it("a second try after listening never finished needs the person's go-ahead, and the question says 'last time'", async () => {
    const m = await money({ transcribeError: new Error("network down"), transcribeCost: 0.05 });
    const first = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: 1e9 });
    expect(first.state).toBe("error");
    expect(m.log.transcribe).toHaveLength(0);

    const pre = await m.jobs.precheck({ path: VIDEO });
    expect(pre.notFoundAt).toBe(m.clock.t);

    const second = await m.run({ path: VIDEO, source: "window" });
    expect(second.state).toBe("error");
    expect(second.error?.code).toBe("confirmPaid");
    expect(second.error?.fix).toBe("confirm");
    expect(second.error?.ask).toEqual({ kind: "listen", before: m.clock.t });
    expect(second.error?.estimateUsd).toBeCloseTo(estimateUsd("transcribe", HOUR, MODELS));
    expect(m.ledger.monthUsd()).toBe(0);
  });

  it("the go-ahead lets the same request through", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    let down = true;
    const real = m.jobs["ctx"].deps.transcribe;
    m.jobs["ctx"].deps.transcribe = async (p) => {
      if (down) throw new Error("network down");
      return real(p);
    };
    expect((await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: 1e9 })).state).toBe("error");
    down = false;
    expect((await m.run({ path: VIDEO, source: "window" })).error?.code).toBe("confirmPaid");
    const ok = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: 1e9 });
    expect(ok.state).toBe("done");
    expect(ok.confirmPaid).toBe(true);
    // listening finished: the next precheck no longer asks
    expect((await m.jobs.precheck({ path: VIDEO })).notFoundAt).toBeUndefined();
  });

  it("the window's button carries the yes for the price it showed; without it the window asks first", async () => {
    const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
    const pre = await m.jobs.precheck({ path: VIDEO });
    expect((await m.run({ path: VIDEO, source: "window" })).error?.code).toBe("confirmPaid");
    expect(m.log.transcribe).toHaveLength(0);
    expect((await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: pre.estimateUsd })).state).toBe("done");
  });
});

describe("online subtitle search slot", () => {
  const found = { cues: makeCues(200, "Online"), lang: "bg", source: "test-site" };

  it("is skipped when no search exists yet", async () => {
    const m = await money();
    const job = await m.run();
    expect(job.steps.find((s) => s.id === "search")?.state).toBe("skipped");
    expect(job.route).toBe("transcribe");
  });

  it("subtitles found online in the right language are used for free, nothing is translated or transcribed", async () => {
    const m = await money({ search: { result: found } });
    const job = await m.run();
    expect(job.state).toBe("done");
    expect(job.route).toBe("online");
    expect(job.costUsd).toBe(0);
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.log.translate).toHaveLength(0);
    expect(job.steps.find((s) => s.id === "search")?.state).toBe("done");
    expect(m.log.writes[0]?.path).toBe("C:\\Films\\Movie.bg.srt");
  });

  it("subtitles found online in another language are translated, not listened to", async () => {
    const m = await money({ search: { result: { ...found, lang: "en" } } });
    const job = await m.run();
    expect(job.route).toBe("translate");
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.log.translate).toEqual([{ from: "en", to: "bg", n: 200, model: DEFAULT_TRANSLATION_MODEL }]);
  });

  it("tells the person when the timing of online subtitles could not be checked against the sound", async () => {
    const m = await money({ search: { result: { ...found, timingUncertain: true } } });
    const job = await m.run();
    expect(job.route).toBe("online");
    expect(job.steps.find((x) => x.id === "read")?.detail?.key).toBe("detail.onlineUncertain");
  });

  it("a search site being down never stops the job", async () => {
    const m = await money({ search: { throws: true } });
    const job = await m.run();
    expect(job.state).toBe("done");
    expect(job.route).toBe("transcribe");
  });

  it("'nothing found' is remembered with the time and the free search runs again only after a week", async () => {
    const m = await money({ search: {} });
    await m.run();
    expect(m.log.search).toHaveLength(1);
    const rec = await m.records.get("hash:" + VIDEO);
    expect(rec?.online).toMatchObject({ outcome: "nothing-found", found: [] });
    expect(typeof rec?.online?.searchedAt).toBe("string");
    await m.run({ path: VIDEO, force: true });
    expect(m.log.search).toHaveLength(1);
    m.clock.t += 6 * 24 * 3600 * 1000;
    await m.run({ path: VIDEO, force: true });
    expect(m.log.search).toHaveLength(1);
    m.clock.t += 2 * 24 * 3600 * 1000;
    await m.run({ path: VIDEO, force: true });
    expect(m.log.search).toHaveLength(2);
  });

  it("sites that could not be reached say nothing about the film: tried again within the hour", async () => {
    const m = await money({ search: { outcome: "sources-unavailable" } });
    await m.run();
    await m.run({ path: VIDEO, force: true });
    expect(m.log.search).toHaveLength(1);
    m.clock.t += 61 * 60 * 1000;
    await m.run({ path: VIDEO, force: true });
    expect(m.log.search).toHaveLength(2);
  });

  it("the saved job says which site the subtitles came from, with the page link", async () => {
    const m = await money({ search: { result: { ...found, pageUrl: "https://example.test/subtitle/1" } } });
    const job = await m.run();
    expect(job.output?.onlineSource).toEqual({ name: "test-site", url: "https://example.test/subtitle/1" });
  });

  it("another language found online is not used when the film has its own subtitles to translate", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.fr.srt", "fr")], search: { result: { ...found, lang: "en" } } });
    const job = await m.run();
    expect(m.log.translate).toEqual([{ from: "fr", to: "bg", n: 200, model: DEFAULT_TRANSLATION_MODEL }]);
    expect(job.output?.onlineSource).toBeUndefined();
  });

  it("subtitles next to the film win over the online search", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.bg.srt", "bg")], search: { result: found } });
    const job = await m.run();
    expect(job.route).toBe("existing");
    expect(m.log.search).toHaveLength(0);
  });
});

describe("account view", () => {
  const s = { ...defaultSettings(), lowCreditHours: 5 };
  it("takes the smaller of the credit and what is left of the key's limit, and says how many hours that is", () => {
    const p = pricePerHour(MODELS);
    const perHour = p.listen + p.translate;
    const v = accountView({ connected: true, creditLeftUsd: 10 * perHour, limitRemainingUsd: 2 * perHour }, s, 0);
    expect(v.availableUsd).toBeCloseTo(2 * perHour);
    expect(v.hoursLeft).toBeCloseTo(2);
    expect(v.lowCredit).toBe(true);
    expect(v.availableEur).toBeCloseTo(2 * perHour * EUR_PER_USD);
  });

  it("warns only under the threshold, with the owner's own threshold", () => {
    const p = pricePerHour(MODELS);
    const info = { connected: true, creditLeftUsd: 7 * (p.listen + p.translate) };
    expect(accountView(info, s, 0).lowCredit).toBe(false);
    expect(accountView(info, { ...s, lowCreditHours: 10 }, 0).lowCredit).toBe(true);
    expect(accountView(info, { ...s, lowCreditHours: 0 }, 0).lowCredit).toBe(false);
  });

  it("shows no hours when OpenRouter gives no numbers, and never warns about what it cannot know", () => {
    const v = accountView({ connected: true }, s, 0);
    expect(v.hoursLeft).toBeUndefined();
    expect(v.lowCredit).toBe(false);
  });

  it("reports the month's spending in euros next to the limit", () => {
    const v = accountView({ connected: true }, { ...s, monthlyCapEur: 5 }, 1);
    expect(v.monthSpentEur).toBeCloseTo(EUR_PER_USD);
    expect(v.monthCapEur).toBe(5);
  });
});

describe("online search through core's findSubtitles", () => {
  const signal = new AbortController().signal;
  const withBest = (over: object = {}, outcome = "found") => ({ outcome, searchedAt: "2026-10-15T10:00:00.000Z", search: { candidates: [{ lang: "de" }, { lang: "de" }, { lang: "en" }] }, best: { cues: makeCues(20), lang: "en", candidate: { provider: "p", id: "1", fingerprintMatch: true, releaseMatch: 0 }, sync: { alreadyInSync: true }, source: { providerName: "OpenSubtitles", pageUrl: "https://example.test/s/1" }, timingUncertain: false, ...over } }) as never;

  it("asks for the language the person chose, never a fixed one, and hands back the cues with where they came from", async () => {
    let asked: { targetLang: string; workDir: string } | undefined;
    const r = await searchOnline(
      async (_p, o) => ((asked = o), withBest()),
      { path: VIDEO, lang: "de", signal },
      "work-dir",
      {},
    );
    expect(asked).toMatchObject({ targetLang: "de", workDir: "work-dir" });
    expect(r).toMatchObject({ outcome: "found", searchedAt: "2026-10-15T10:00:00.000Z" });
    expect(r.found).toMatchObject({ lang: "en", source: "OpenSubtitles", pageUrl: "https://example.test/s/1", candidateId: "p:1", fit: "exact", timing: "in-sync", alternatives: 1 });
    expect(r.found?.cues).toHaveLength(20);
    expect(r.found?.timingUncertain).toBeUndefined();
  });

  it("passes on that the timing could not be confirmed", async () => {
    const r = await searchOnline(async () => withBest({ timingUncertain: true }), { path: VIDEO, lang: "bg", signal }, "w", {});
    expect(r.found?.timingUncertain).toBe(true);
  });

  it("nothing found is reported with its outcome and time, so the record can remember it", async () => {
    const r = await searchOnline(async () => ({ outcome: "nothing-found", searchedAt: "2026-10-15T10:00:00.000Z" }) as never, { path: VIDEO, lang: "bg", signal }, "w", {});
    expect(r).toEqual({ outcome: "nothing-found", searchedAt: "2026-10-15T10:00:00.000Z" });
  });
});

describe("paid steps from the right-click menu and VLC (no price on screen when they start)", () => {
  it("never start paid listening without the go-ahead; with it they do", async () => {
    for (const source of ["shell", "vlc", "window"] as const) {
      const m = await money({ transcribeCost: 0.05, translateCost: 0.02 });
      const job = await m.run({ path: VIDEO, source });
      expect(job.error?.code).toBe("confirmPaid");
      expect(m.log.transcribe).toHaveLength(0);
      expect(m.ledger.monthUsd()).toBe(0);
      const agreed = await m.run({ path: VIDEO, source, confirmPaid: true, approvedUsd: job.error?.estimateUsd });
      expect(agreed.state).toBe("done");
    }
  });

  it("translating subtitles that already exist asks too, with the price; it goes ahead by itself only with the setting on and under its ceiling", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")], translateCost: 0.01 });
    const asked = await m.run({ path: VIDEO, source: "vlc" });
    expect(asked.error?.code).toBe("confirmPaid");
    expect(asked.error?.ask).toMatchObject({ kind: "translate", from: "en", where: "sidecar" });
    expect(m.log.translate).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBe(0);
    m.settings.autoTranslateFound = true;
    m.settings.autoTranslateMaxEur = 0.1;
    expect((await m.run({ path: VIDEO, source: "vlc" })).state).toBe("done");
    expect(m.log.translate).toHaveLength(1);
  });

  it("with the setting on, the monthly limit still guards it", async () => {
    const m = await money({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")], translateCost: 0.01 }, { cap: 0.0001 });
    m.settings.autoTranslateFound = true;
    expect((await m.run({ path: VIDEO, source: "shell" })).error?.code).toBe("cap");
    expect(m.log.translate).toHaveLength(0);
  });
});

describe("early / late nudges", () => {
  it("moves the saved file by half seconds, keeps the total, never past the limit, and rewrites it with the BOM", async () => {
    const m = await money({ search: { result: { cues: makeCues(200, "Online"), lang: "bg", source: "x", timingUncertain: true } } });
    const job = await m.run();
    expect(job.timingUncertain).toBe(true);
    m.log.writes.length = 0;
    const jobsRef = m.jobs as unknown as { ctx: { deps: { readSidecar: (p: string) => Promise<unknown> } } };
    jobsRef.ctx.deps.readSidecar = async () => makeCues(200, "Online");
    const moved = await m.jobs.shift(job.id, 500);
    expect(moved.shiftMs).toBe(500);
    expect(m.log.writes[0]?.text.startsWith("\ufeff1\n00:00:00,500")).toBe(true);
    await m.jobs.shift(job.id, -1500);
    expect(m.jobs.get(job.id)?.shiftMs).toBe(-1000);
    await m.jobs.shift(job.id, -1_000_000);
    expect(m.jobs.get(job.id)?.shiftMs).toBe(-60_000);
  });

  it("refuses when there is no finished file", async () => {
    const m = await money({ delayMs: 50 });
    const job = m.jobs.create({ path: VIDEO });
    await expect(m.jobs.shift(job.id, 500)).rejects.toThrow();
    await m.jobs.whenIdle();
  });
});
