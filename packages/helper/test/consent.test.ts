/**
 * No paid step without the price shown and a yes, from any source (BUG-293, F3). Every paid rung (translating the
 * subtitles next to the film, inside it or found online; listening to the sound; a link's captions or its sound; a web
 * page's subtitles or stream) is tried from every source (right-click, VLC, the window, the extension, the overlay, any
 * other program): without the person's yes there is no paid call and no ledger entry. The opt-in "Translate found
 * subtitles without asking" lets a cheap translation through from the person's own app, never listening.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelReplyError } from "@subtitly/core";
import { estimateUsd, maxUsdFor, pricePerHour, usdToEur } from "../src/estimate.js";
import { type CreateJobRequest, type Job, type JobSource, JobManager } from "../src/jobs.js";
import { DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSLATION_MODEL, FALLBACK_TRANSLATION_MODEL } from "../src/models.js";
import { RecordStore } from "../src/records.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { ANY_PRICE, type FakeOptions, fakeDeps, makeCues, sidecar, track } from "./helpers.js";

const VIDEO = "C:\\Films\\Movie.mp4";
const HOUR = 3600;
const MODELS = { translationModel: DEFAULT_TRANSLATION_MODEL, transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL };
const SOURCES: JobSource[] = ["shell", "vlc", "window", "extension", "overlay", "api"];

const scratch = resolve(import.meta.dirname, "..", "..", "..", ".subtitly-work", "test-tmp");
const made: string[] = [];
const flushers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of flushers.splice(0)) await f();
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(o: FakeOptions = {}, s: Partial<Settings> = {}, init: { cap?: number; key?: boolean } = {}) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "consent-"));
  made.push(dir);
  const { deps, log, cache } = fakeDeps({ translateCost: 0.01, transcribeCost: 0.05, ...o });
  if (init.key !== undefined) deps.hasKey = async () => init.key as boolean;
  const settings: Settings = { ...defaultSettings(), subtitleLang: "bg", ...s };
  const clock = { t: 1_800_000_000_000 };
  const records = new RecordStore(join(dir, "records"));
  const ledger = new SpendLedger(dir, () => clock.t);
  flushers.push(() => records.flush(), () => ledger.flush());
  const jobs = new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records, ledger, capUsd: () => init.cap ?? 0, now: () => clock.t });
  const run = async (req: CreateJobRequest): Promise<Job> => {
    const j = jobs.create(req);
    await jobs.whenIdle();
    return jobs.get(j.id) as Job;
  };
  const paidCalls = (): number => log.translate.length + log.transcribe.length + log.translateCalls.length;
  return { jobs, log, ledger, settings, clock, run, paidCalls, deps, cache };
}

/** The four paid rungs of a film on this PC, and the question each one asks. */
const FILE_RUNGS: { name: string; o: FakeOptions; ask: Record<string, unknown>; route: string }[] = [
  { name: "translate the subtitles next to the film", o: { sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] }, ask: { kind: "translate", from: "en", where: "sidecar" }, route: "translate" },
  { name: "translate the subtitles inside the film", o: { tracks: [track(0, "en")] }, ask: { kind: "translate", from: "en", where: "embedded" }, route: "translate" },
  { name: "translate subtitles found online in another language", o: { search: { result: { cues: makeCues(200, "Online"), lang: "en", source: "OpenSubtitles" } } }, ask: { kind: "translate", from: "en", where: "online" }, route: "translate" },
  { name: "make them from the sound", o: {}, ask: { kind: "listen" }, route: "transcribe" },
];

describe("every paid rung x every source: no yes, no paid call, no ledger entry", () => {
  for (const rung of FILE_RUNGS) {
    for (const source of SOURCES) {
      it(`${rung.name}, from ${source}`, async () => {
        const m = await setup(rung.o);
        const job = await m.run({ path: VIDEO, source });
        expect(job.state).toBe("error");
        expect(job.error?.code).toBe("confirmPaid");
        expect(job.error?.fix).toBe("confirm");
        expect(job.error?.ask).toMatchObject(rung.ask);
        // the question carries the real price, never "about 0.00"
        expect(job.error?.estimateUsd).toBeGreaterThan(0);
        expect(job.error?.estimateUsd).toBeCloseTo(estimateUsd(rung.route === "translate" ? "translate" : "transcribe", HOUR, MODELS));
        expect(m.paidCalls()).toBe(0);
        expect(m.ledger.monthUsd()).toBe(0);
        expect(job.costUsd).toBe(0);
        // N1: a yes without the price it was given for counts as no yes: the same question, no paid call
        const bare = await m.run({ path: VIDEO, source, confirmPaid: true }); // NO-PRICE
        expect(bare.error?.code).toBe("confirmPaid");
        expect(bare.error?.estimateUsd).toBeCloseTo(job.error?.estimateUsd as number);
        expect(m.paidCalls()).toBe(0);
        expect(m.ledger.monthUsd()).toBe(0);
        // the yes for that price lets the same request through, and it is paid for once
        const yes = await m.run({ path: VIDEO, source, confirmPaid: true, approvedUsd: job.error?.estimateUsd });
        expect(yes.state).toBe("done");
        expect(yes.route).toBe(rung.route);
        expect(m.ledger.monthUsd()).toBeGreaterThan(0);
      });
    }
  }

  it("a yes for a lower price than the step costs asks again (the question shows the real price)", async () => {
    const m = await setup({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] });
    const est = estimateUsd("translate", HOUR, MODELS);
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: est / 2 });
    expect(job.error?.code).toBe("confirmPaid");
    expect(job.error?.estimateUsd).toBeCloseTo(est);
    expect(m.paidCalls()).toBe(0);
  });

  it("a yes for translating never pays for listening: an unreadable file next to the film sends the job to the sound, and it asks again", async () => {
    const m = await setup({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")], files: { "C:\\Films\\Movie.en.srt": makeCues(2) } });
    const job = await m.run({ path: VIDEO, source: "shell", confirmPaid: true, approvedUsd: estimateUsd("translate", HOUR, MODELS) });
    expect(job.error?.code).toBe("confirmPaid");
    expect(job.error?.ask?.kind).toBe("listen");
    expect(job.error?.estimateUsd).toBeCloseTo(estimateUsd("transcribe", HOUR, MODELS));
    expect(m.log.transcribe).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBe(0);
  });

  it("the first question about a film says nothing about 'last time'; only after a listening that never finished does it", async () => {
    const m = await setup({ transcribeError: new Error("network down") });
    const first = await m.run({ path: VIDEO, source: "shell" });
    expect(first.error?.ask).toEqual({ kind: "listen" });
    // the person said yes, the listening started and broke off
    expect((await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE })).state).toBe("error");
    const again = await m.run({ path: VIDEO, source: "vlc" });
    expect(again.error?.code).toBe("confirmPaid");
    expect(again.error?.ask).toEqual({ kind: "listen", before: m.clock.t });
  });

  it("a film whose length cannot be read is not listened to on a guess", async () => {
    const m = await setup({ durationSec: 0 });
    // the window's line never says "about 0.00": the precheck refuses it in plain words too
    await expect(m.jobs.precheck({ path: VIDEO })).rejects.toMatchObject({ name: "ProcessError" });
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.error?.code).toBe("unreadable");
    expect(m.paidCalls()).toBe(0);
  });
});

describe("links, web pages and streams ask the same way", () => {
  const LINK = "https://video.example.test/watch/1";
  const LINK_RUNGS: { name: string; o: FakeOptions; ask: Record<string, unknown> }[] = [
    { name: "a link's subtitles in another language", o: { urlMeta: { subtitles: ["en"] } }, ask: { kind: "translate", from: "en", where: "captions" } },
    { name: "a link's sound", o: {}, ask: { kind: "listen" } },
  ];
  for (const rung of LINK_RUNGS) {
    for (const source of SOURCES) {
      it(`${rung.name}, from ${source}: nothing is downloaded or paid before the yes`, async () => {
        const m = await setup(rung.o);
        const job = await m.run({ url: LINK, source });
        expect(job.error?.code).toBe("confirmPaid");
        expect(job.error?.ask).toMatchObject(rung.ask);
        expect(job.error?.estimateUsd).toBeGreaterThan(0);
        expect(m.log.captions).toHaveLength(0);
        expect(m.log.audio).toBe(0);
        expect(m.paidCalls()).toBe(0);
        expect(m.ledger.monthUsd()).toBe(0);
        // N1: a bare yes is no yes
        expect((await m.run({ url: LINK, source, confirmPaid: true })).error?.code).toBe("confirmPaid"); // NO-PRICE
        expect(m.log.audio).toBe(0);
        expect(m.paidCalls()).toBe(0);
        const yes = await m.run({ url: LINK, source, confirmPaid: true, approvedUsd: job.error?.estimateUsd });
        expect(yes.state).toBe("done");
      });
    }
  }

  it("a web page's subtitles (the extension) are translated only with the popup's yes", async () => {
    const m = await setup();
    const job = await m.run({ cues: makeCues(100, "Page"), sourceLang: "en", url: "https://site.example.test/v", source: "extension" });
    expect(job.error?.code).toBe("confirmPaid");
    expect(job.error?.ask).toMatchObject({ kind: "translate", where: "page" });
    expect(m.paidCalls()).toBe(0);
    expect((await m.run({ cues: makeCues(100, "Page"), sourceLang: "en", url: "https://site.example.test/v", source: "extension", confirmPaid: true, approvedUsd: ANY_PRICE })).state).toBe("done");
  });

  it("a web page's stream (the extension) is not even downloaded without the popup's yes, and a bare yes is no yes", async () => {
    const m = await setup();
    for (const yes of [{}, { confirmPaid: true }]) { // NO-PRICE
      const job = await m.run({ streamUrl: "https://cdn.example.test/v.m3u8", url: "https://site.example.test/v", source: "extension", ...yes });
      expect(job.error?.code).toBe("confirmPaid");
    }
    expect(m.log.stream).toHaveLength(0);
    expect(m.paidCalls()).toBe(0);
  });

  it("a stream's real price is checked again once its sound is here: a popup price that was too low asks again, nothing paid", async () => {
    const m = await setup({ durationSec: 2 * HOUR });
    const low = await m.run({ streamUrl: "https://cdn.example.test/v.m3u8", url: "https://site.example.test/v2", source: "extension", confirmPaid: true, approvedUsd: 0.001 });
    expect(low.error?.code).toBe("confirmPaid");
    expect(low.error?.estimateUsd).toBeCloseTo(estimateUsd("transcribe", 2 * HOUR, MODELS));
    expect(m.paidCalls()).toBe(0);
    const ok = await m.run({ streamUrl: "https://cdn.example.test/v.m3u8", url: "https://site.example.test/v2", source: "extension", confirmPaid: true, approvedUsd: low.error?.estimateUsd });
    expect(ok.state).toBe("done");
  });

  it("the overlay and any other program: a bare yes is no yes either", async () => {
    for (const source of ["overlay", "api"] as const) {
      const m = await setup();
      expect((await m.run({ url: "https://video.example.test/x", source, confirmPaid: true })).error?.code).toBe("confirmPaid"); // NO-PRICE
      expect((await m.run({ cues: makeCues(50), sourceLang: "en", url: "https://p.example.test/x", source, confirmPaid: true })).error?.code).toBe("confirmPaid"); // NO-PRICE
      expect(m.paidCalls()).toBe(0);
      expect(m.log.audio).toBe(0);
    }
  });

  it("no key: the key is asked for before the sound of a link is downloaded", async () => {
    const m = await setup({}, {}, { key: false });
    const job = await m.run({ url: LINK, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.error?.code).toBe("noKey");
    expect(m.log.audio).toBe(0);
  });

  it("the monthly limit is checked before the sound of a link is downloaded", async () => {
    const m = await setup({}, {}, { cap: 0.0001 });
    const job = await m.run({ url: LINK, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.error?.code).toBe("cap");
    expect(m.log.audio).toBe(0);
  });
});

describe("live or endless links (BUG-294, F4, F10)", () => {
  const LIVE = "https://live.example.test/stream.m3u8";

  it("a live stream is refused before anything is downloaded, with the plain live message, even with a yes", async () => {
    for (const urlMeta of [{ live: true, durationSec: 0 }, { live: true, durationSec: 3600 }]) {
      const m = await setup({ urlMeta });
      const job = await m.run({ url: LIVE, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
      expect(job.error?.code).toBe("liveStream");
      expect(job.error?.fix).toBe("none");
      expect(m.log.audio).toBe(0);
      expect(m.log.captions).toHaveLength(0);
      await expect(m.jobs.precheck({ url: LIVE })).rejects.toMatchObject({ name: "LiveStreamError" });
    }
  });

  // BUG-299: an archive page or a plain file on a server whose site gives no length is NOT live
  const FILM = "https://archive.example.test/details/night_film";
  const capUsd = estimateUsd("transcribe", 6 * HOUR, MODELS);

  it("a length the site does not give is measured: priced and made like any other link", async () => {
    const m = await setup({ urlMeta: { durationSec: 0, mediaUrl: "https://files.example.test/film.mov" } });
    let measured = 0;
    m.deps.url.length = async (_u, meta) => ((measured += 1), meta.mediaUrl ? 720 : undefined);
    const pre = await m.jobs.precheck({ url: FILM });
    expect(pre).toMatchObject({ route: "transcribe", durationSec: 720 });
    expect(pre.estimateUsd).toBeCloseTo(estimateUsd("transcribe", 720, MODELS));
    expect(pre.cappedHours).toBeUndefined();
    const ask = await m.run({ url: FILM, source: "window" });
    expect(ask.error?.code).toBe("confirmPaid");
    expect(ask.error?.estimateUsd).toBeCloseTo(estimateUsd("transcribe", 720, MODELS));
    expect(ask.error?.ask?.cappedHours).toBeUndefined();
    const yes = await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: pre.estimateUsd });
    expect(yes.state).toBe("done");
    expect(measured).toBeGreaterThan(0);
    expect(m.log.audio).toBe(1);
  });

  it("a length nobody can tell: the most it can cost, said as such (never 'live', never 'about 0.00'); the file is measured once here", async () => {
    const m = await setup({ urlMeta: { durationSec: 0 }, durationSec: 1800 });
    const pre = await m.jobs.precheck({ url: FILM });
    expect(pre).toMatchObject({ route: "transcribe", cappedHours: 6 });
    expect(pre.estimateUsd).toBeCloseTo(capUsd);
    const ask = await m.run({ url: FILM, source: "window" });
    expect(ask.error).toMatchObject({ code: "confirmPaid", ask: { kind: "listen", cappedHours: 6 } });
    expect(ask.error?.estimateUsd).toBeCloseTo(capUsd);
    expect(m.log.audio).toBe(0);
    // the yes for the capped price: downloaded, measured (30 min), priced for real, made
    const yes = await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: pre.estimateUsd });
    expect(yes.state).toBe("done");
    expect(yes.estimateUsd).toBeCloseTo(estimateUsd("transcribe", 1800, MODELS));
    expect(m.log.audio).toBe(1);
  });

  it("a price question that was answered leaves the list: the finished job stands alone, not next to 'Waiting for your OK'", async () => {
    const m = await setup({ urlMeta: { durationSec: 1800 } });
    const asked = await m.run({ url: FILM, source: "window" });
    expect(asked.error?.code).toBe("confirmPaid");
    expect(m.jobs.list().map((j) => j.id)).toEqual([asked.id]);
    // the yes: a new job that repeats the asking one
    const yes = await m.run({ resendOf: asked.id, lang: asked.lang, source: "window", confirmPaid: true, approvedUsd: asked.error?.maxUsd ?? asked.error?.estimateUsd });
    expect(yes.state).toBe("done");
    expect(m.jobs.list().map((j) => j.id)).toEqual([yes.id]);
    // a "no" (nothing sent), or a resend without a yes, removes nothing
    const again = await m.run({ url: "https://videos.example/other", source: "window" });
    const asking = await m.run({ resendOf: again.id, lang: again.lang, source: "window" });
    expect(asking.error?.code).toBe("confirmPaid");
    expect(m.jobs.list().map((j) => j.id).sort()).toEqual([yes.id, again.id, asking.id].sort());
  });

  it("an ended live stream whose recording the site does not offer is 'not available', not 'too long' (BUG-214)", async () => {
    // what yt-dlp reports for it: no formats, and the stream's whole life as its length
    const m = await setup({ urlMeta: { durationSec: 121_601_512, noRecording: true } });
    await expect(m.jobs.precheck({ url: FILM, lang: "bg" })).rejects.toMatchObject({ kind: "unavailable" });
    const job = await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: capUsd });
    expect(job.error?.code).toBe("unavailable");
    expect(m.paidCalls()).toBe(0);
    expect(m.log.audio).toBe(0);
  });

  it("a length nobody can tell, and the file turns out longer than six hours: stopped before anything is paid", async () => {
    const m = await setup({ urlMeta: { durationSec: 0 }, durationSec: 7 * HOUR });
    const job = await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: capUsd });
    expect(job.error?.code).toBe("tooLong");
    expect(m.paidCalls()).toBe(0);
    expect(m.ledger.monthUsd()).toBe(0);
  });

  it("a length nobody can tell, and the downloaded file's length cannot be read either: refused (unreadable) before any paid call", async () => {
    for (const probe of [async () => ({ durationSec: 0, hasAudio: true }), async () => Promise.reject(new Error("ffprobe failed"))]) {
      const m = await setup({ urlMeta: { durationSec: 0 } });
      m.deps.probe = probe;
      const job = await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: capUsd });
      expect(job.error?.code).toBe("unreadable");
      expect(m.log.audio).toBe(1);
      expect(m.paidCalls()).toBe(0);
      expect(m.ledger.monthUsd()).toBe(0);
    }
  });

  it("no piece of sound is sent once it would pass the yes (checked before sending, nothing paid)", async () => {
    // the yes was for an hour; the sound turns out to hold far more (pieces of three hours)
    const m = await setup({ chunkSec: 3 * HOUR, chunkCost: 0.05 });
    const est = estimateUsd("transcribe", HOUR, MODELS);
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: maxUsdFor(est) });
    expect(job.error?.code).toBe("overBudget");
    // (what was done is kept, so there is a way on: trying again asks the price of what is left)
    expect(job.error?.fix).toBe("retry");
    expect(m.log.pieces).toEqual([]);
    expect(m.log.translate).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBe(0);
    // within the yes it runs to the end
    const fine = await setup({ chunkSec: HOUR / 2 });
    expect((await fine.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: est })).state).toBe("done");
  });

  it("a listening stopped at the yes: the pieces already paid are on the ledger (the monthly limit counts them)", async () => {
    const est = estimateUsd("transcribe", HOUR, MODELS);
    // pieces of 54 minutes at the list price: the first fits the yes ("at most" for an hour), the second would pass it
    const piece = pricePerHour(MODELS).listen * 0.9;
    const m = await setup({ chunkSec: 0.9 * HOUR, chunkCost: piece });
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: maxUsdFor(est) });
    expect(job.error?.code).toBe("overBudget");
    expect(m.log.pieces).toEqual([1]);
    expect(job.costUsd).toBeCloseTo(piece);
    expect(m.ledger.monthUsd()).toBeCloseTo(piece);
    expect(m.log.translate).toHaveLength(0);
  });

  it("BUG-213: a real-priced listening (Tears of Steel, 734 s, billed 0.0449 USD) is shown about right and is not stopped", async () => {
    // the sound is English and so are the subtitles: listening only, no translation in the price
    const m = await setup({ durationSec: 734.25, audioLang: "en", spokenLanguage: "en", chunkSec: 367.125, chunkCost: 0.044859 / 2, transcribeCost: 0.044859 });
    const pre = await m.jobs.precheck({ path: VIDEO, lang: "en" });
    expect(pre.estimateUsd).toBeCloseTo(0.044859, 3);
    expect(pre.estimateUsd / 0.044859).toBeGreaterThan(0.97);
    expect(pre.maxUsd).toBeCloseTo(pre.estimateUsd * 1.5);
    const asked = await m.run({ path: VIDEO, lang: "en", source: "window" });
    expect(asked.error).toMatchObject({ code: "confirmPaid", estimateUsd: pre.estimateUsd, maxUsd: pre.maxUsd });
    const job = await m.run({ path: VIDEO, lang: "en", source: "window", confirmPaid: true, approvedUsd: pre.maxUsd });
    expect(job.state).toBe("done");
    expect(m.log.pieces).toEqual([1, 2]);
    expect(m.log.translate).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBeCloseTo(0.044859, 5);
  });

  it("BUG-213: the yes is checked against the most (Y), never the estimate (X): a step up to Y needs no new question", async () => {
    const m = await setup({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] });
    const x = estimateUsd("translate", HOUR, MODELS);
    // a yes for X still goes ahead (X is within it); the person never sees a second card for a price between X and Y
    expect((await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: maxUsdFor(x) })).state).toBe("done");
    // tiny jobs: at least about one euro cent, so a model's thinking on a few lines does not trip it
    expect(maxUsdFor(0.0004)).toBeCloseTo(0.012);
    expect(maxUsdFor(1)).toBeCloseTo(1.5);
    expect(maxUsdFor(0)).toBe(0);
  });

  it("BUG-213: a listening that bills far above the list (a slow, expensive provider) is stopped at the most the person agreed to", async () => {
    const est = estimateUsd("transcribe", HOUR, MODELS);
    const listPiece = pricePerHour(MODELS).listen * 0.5;
    const m = await setup({ chunkSec: 0.5 * HOUR, chunkCost: listPiece * 3 });
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: maxUsdFor(est) });
    expect(job.error?.code).toBe("overBudget");
    expect(m.log.pieces).toEqual([1]);
    // what it really paid is on the ledger, and it is within the yes
    expect(m.ledger.monthUsd()).toBeCloseTo(listPiece * 3);
    expect(m.ledger.monthUsd()).toBeLessThanOrEqual(maxUsdFor(est));
  });

  it("a language tag never removes a question: a file tagged English that speaks German asks before translating", async () => {
    const m = await setup({ audioLang: "en", spokenLanguage: "de", transcribeCost: 0.2 });
    const pre = await m.jobs.precheck({ path: VIDEO, lang: "en" });
    expect(pre.estimateUsd).toBeCloseTo(estimateUsd("listen", HOUR, MODELS)); // the tag may only make the price look smaller
    const job = await m.run({ path: VIDEO, lang: "en", source: "window", confirmPaid: true, approvedUsd: pre.maxUsd });
    // the listening ran (it was asked for); the translation was not part of that yes: its own question, nothing paid for it
    expect(job.error).toMatchObject({ code: "confirmPaid", ask: { kind: "translate", where: "heard", from: "de" } });
    expect(job.error?.estimateUsd).toBeCloseTo(estimateUsd("translate", HOUR, MODELS));
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(0);
    expect(m.ledger.monthUsd()).toBeCloseTo(0.2);
    // the yes for the translation: the words heard are reused, only the translation is paid
    const yes = await m.run({ path: VIDEO, lang: "en", source: "window", confirmPaid: true, approvedUsd: job.error?.maxUsd });
    expect(yes.state).toBe("done");
    expect(m.log.transcribe).toHaveLength(1);
    expect(m.log.translate).toHaveLength(1);
    // "Translate found subtitles without asking" never covers words heard from the sound
    const auto = await setup({ audioLang: "en", spokenLanguage: "de" }, { autoTranslateFound: true, autoTranslateMaxEur: 100 });
    const listened = await auto.run({ path: VIDEO, lang: "en", source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    // even a yes for any price was a yes for listening: the translation is asked for on its own
    expect(listened.error).toMatchObject({ code: "confirmPaid", ask: { kind: "translate", where: "heard" } });
    const asked = await auto.run({ path: VIDEO, lang: "fr", source: "shell", force: true });
    expect(asked.error).toMatchObject({ code: "confirmPaid", ask: { where: "heard" } });
  });

  it("words heard before decide by their own language, not the tag: a different one is asked for; the same one needs no question", async () => {
    // the sound is tagged English and speaks German; the words were heard once (for Bulgarian, with a yes)
    const m = await setup({ audioLang: "en", spokenLanguage: "de" });
    expect((await m.run({ path: VIDEO, lang: "bg", source: "window", confirmPaid: true, approvedUsd: ANY_PRICE })).state).toBe("done");
    const translated = m.log.translate.length;
    const asked = await m.run({ path: VIDEO, lang: "en", source: "window" });
    expect(asked.error).toMatchObject({ code: "confirmPaid", ask: { kind: "translate", where: "heard", from: "de" } });
    expect(m.log.translate).toHaveLength(translated);
    expect(m.log.transcribe).toHaveLength(1);
    // words heard in English, wanted in English: nothing to pay, no question
    const same = await setup({ audioLang: "de", spokenLanguage: "en" });
    expect((await same.run({ path: VIDEO, lang: "bg", source: "window", confirmPaid: true, approvedUsd: ANY_PRICE })).state).toBe("done");
    const free = await same.run({ path: VIDEO, lang: "en", source: "window" });
    expect(free.state).toBe("done");
    expect(same.log.transcribe).toHaveLength(1);
  });

  it("the same language confirmed from the transcript runs without a second question", async () => {
    const m = await setup({ audioLang: "en", spokenLanguage: "en", transcribeCost: 0.2 });
    const pre = await m.jobs.precheck({ path: VIDEO, lang: "en" });
    const job = await m.run({ path: VIDEO, lang: "en", source: "window", confirmPaid: true, approvedUsd: pre.maxUsd });
    expect(job.state).toBe("done");
    expect(m.log.translate).toHaveLength(0);
  });

  it("listening again after an unreadable transcript is a paid step of its own: asked first", async () => {
    const m = await setup({ spokenLanguage: "de" });
    expect((await m.run({ path: VIDEO, lang: "bg", source: "window", confirmPaid: true, approvedUsd: ANY_PRICE })).state).toBe("done");
    for (const [k, v] of m.cache) if (v.includes('"words"')) m.cache.set(k, "{ unreadable");
    const job = await m.run({ path: VIDEO, lang: "bg", source: "window", force: true });
    expect(job.error).toMatchObject({ code: "confirmPaid", ask: { kind: "listen" } });
    expect(m.log.transcribe).toHaveLength(1);
  });

  it("same language: no translation in the price, on files (the sound's tag) and links (the site's language)", async () => {
    const m = await setup({ audioLang: "en" });
    expect((await m.jobs.precheck({ path: VIDEO, lang: "en" })).estimateUsd).toBeCloseTo(estimateUsd("listen", HOUR, MODELS));
    expect((await m.jobs.precheck({ path: VIDEO, lang: "bg" })).estimateUsd).toBeCloseTo(estimateUsd("transcribe", HOUR, MODELS));
    const link = await setup({ urlMeta: { language: "en" } });
    const ask = await link.run({ url: "https://video.example.test/1", lang: "en", source: "window" });
    expect(ask.error?.estimateUsd).toBeCloseTo(estimateUsd("listen", 600, MODELS));
  });

  it("a listening cancelled half-way, or broken off by an error: the pieces already paid are on the ledger too", async () => {
    const holder: { m?: Awaited<ReturnType<typeof setup>>; id?: string } = {};
    const m = await setup({ chunkCost: 0.02, afterPiece1: () => holder.m?.jobs.cancel(holder.id as string) });
    holder.m = m;
    const j = m.jobs.create({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    holder.id = j.id;
    await m.jobs.whenIdle();
    const cancelled = m.jobs.get(j.id) as Job;
    expect(cancelled.state).toBe("cancelled");
    expect(m.log.pieces).toEqual([1]);
    expect(cancelled.costUsd).toBeCloseTo(0.02);
    expect(m.ledger.monthUsd()).toBeCloseTo(0.02);
    const broken = await setup({ chunkCost: 0.04, afterPiece1: () => {
      throw new Error("the connection broke");
    } });
    const failed = await broken.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(failed.state).toBe("error");
    expect(broken.ledger.monthUsd()).toBeCloseTo(0.04);
  });

  it("a finished listening is counted once (the per-piece costs are not added on top of the total)", async () => {
    const m = await setup({ chunkCost: 0.02, transcribeCost: 0.04, translateCost: 0.01 });
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.state).toBe("done");
    expect(m.ledger.monthUsd()).toBeCloseTo(0.05);
  });

  it("an overlay's or the extension's link whose media address is on this PC or the home network: ffprobe never connects", async () => {
    const { createServer } = await import("node:http");
    const { createRealDeps } = await import("../src/deps.js");
    let connections = 0;
    const server = createServer((_req, res) => res.end("x"));
    server.on("connection", () => (connections += 1));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const lan = `http://127.0.0.1:${(server.address() as { port: number }).port}/film.mov`;
    try {
      const real = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: "unused", workDir: () => "unused", env: process.env });
      for (const source of ["overlay", "extension", "api"] as const) {
        const m = await setup({ urlMeta: { durationSec: 0, mediaUrl: lan } });
        m.deps.url.length = real.url.length;
        const job = await m.run({ url: FILM, source });
        // not measurable from here: the capped price is asked, nothing was fetched from the home network
        expect(job.error).toMatchObject({ code: "confirmPaid", ask: { cappedHours: 6 } });
        // a precheck that is not the window's typed link is a page's too
        expect((await m.jobs.precheck({ url: FILM })).cappedHours).toBe(6);
      }
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("the link's origin travels with the job: an extension job's card button pressed in the window still makes no direct connection", async () => {
    const { createServer } = await import("node:http");
    const { spawnSync } = await import("node:child_process");
    const { createRealDeps } = await import("../src/deps.js");
    let connections = 0;
    const server = createServer((_req, res) => res.end("x"));
    server.on("connection", () => (connections += 1));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const lan = `http://127.0.0.1:${(server.address() as { port: number }).port}/film.mov`;
    try {
      const real = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: "unused", workDir: () => "unused", env: process.env });
      const m = await setup({ urlMeta: { durationSec: 0, mediaUrl: lan } });
      m.deps.url.length = real.url.length;
      const ext = await m.run({ url: FILM, source: "extension" });
      expect(ext.urlOrigin).toBe("page");
      // every button of its card in the window resends it from the window: the price check, the yes, Try again
      expect((await m.jobs.precheck({ url: FILM, resendOf: ext.id })).cappedHours).toBe(6);
      const card = await m.run({ url: FILM, source: "window", resendOf: ext.id, confirmPaid: true, approvedUsd: capUsd });
      expect(card.urlOrigin).toBe("page");
      const again = await m.run({ url: FILM, source: "window", resendOf: card.id, force: true, confirmPaid: true, approvedUsd: capUsd });
      expect(again.urlOrigin).toBe("page");
      // a window request that does not say "typed" is a page's too; so is a resend of a job that is gone
      expect((await m.run({ url: FILM, source: "window" })).urlOrigin).toBe("page");
      expect((await m.run({ url: FILM, source: "window", typed: true, resendOf: "gone" })).urlOrigin).toBe("page");
      // and a page's link does not become "typed" by being sent again with typed: true
      expect((await m.run({ url: FILM, source: "window", typed: true, force: true })).urlOrigin).toBe("page");
      expect(connections).toBe(0);
      // the person's own typed link (one no page ever handed over) is read directly, and stays so on its resends
      const OWN = "https://archive.example.test/details/own_film";
      const typed = await m.run({ url: OWN, source: "window", typed: true });
      expect(typed.urlOrigin).toBe("typed");
      expect((await m.run({ url: OWN, source: "window", resendOf: typed.id, force: true })).urlOrigin).toBe("typed");
      // (with an ffprobe here, that direct reading does reach the address: the control for the zero above)
      if (spawnSync("ffprobe", ["-version"], { windowsHide: true, stdio: "ignore" }).status === 0) expect(connections).toBeGreaterThan(0);
      // the extension, the overlay and other programs can never claim "typed"
      for (const source of ["extension", "overlay", "api"] as const) expect((await m.run({ url: `${OWN}?${source}`, source, typed: true })).urlOrigin).toBe("page");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("a resend repeats the earlier job's own link: resendOf of a typed job with another address never reads that address", async () => {
    const { createServer } = await import("node:http");
    const { createRealDeps } = await import("../src/deps.js");
    const counting = async () => {
      const box = { n: 0, url: "" };
      const server = createServer((_req, res) => res.end("x"));
      server.on("connection", () => (box.n += 1));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      box.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/film.mov`;
      return { box, close: () => new Promise<void>((r) => server.close(() => r())) };
    };
    const page = await counting();
    const own = await counting();
    try {
      const real = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: "unused", workDir: () => "unused", env: process.env });
      const OWN = "https://archive.example.test/details/own_film";
      const PAGE = "https://pages.example.test/watch/handed_over";
      const m = await setup();
      // the person's link has its media on one address, the page's on another (both on this PC: only a direct read reaches them)
      m.deps.url.meta = async (u) => ({ id: u === OWN ? "own" : "page", title: "T", durationSec: 0, subtitles: [], autoCaptions: [], webpageUrl: u, mediaUrl: u === OWN ? own.box.url : page.box.url });
      m.deps.url.length = real.url.length;
      const typed = await m.run({ url: OWN, source: "window", typed: true });
      expect(typed.urlOrigin).toBe("typed");
      // a request that pairs the typed job with another (a page's) address: the earlier job's own link is what is repeated
      const resent = await m.run({ url: PAGE, source: "window", resendOf: typed.id, typed: true, force: true });
      expect(resent.input.url).toBe(OWN);
      expect(resent.urlOrigin).toBe("typed");
      // the price check of such a resend: the same
      const pre = await m.jobs.precheck({ url: PAGE, resendOf: typed.id, typed: true, source: "window" });
      expect(pre.title).toBe("T");
      expect(page.box.n).toBe(0);
      // precheck: typed counts only from the window
      expect((await m.jobs.precheck({ url: PAGE, typed: true })).cappedHours).toBe(6);
      expect(page.box.n).toBe(0);
    } finally {
      await page.close();
      await own.close();
    }
  });

  it("subtitles to translate on a page of unknown length: the free captions come first and their span is the price", async () => {
    const m = await setup({ urlMeta: { durationSec: 0, subtitles: ["en"] } });
    const job = await m.run({ url: FILM, source: "window" });
    expect(job.error?.code).toBe("confirmPaid");
    expect(job.error?.estimateUsd).toBeCloseTo(estimateUsd("translate", 300 - 1, MODELS), 4);
    expect(m.log.captions).toHaveLength(1); // free
    expect(m.paidCalls()).toBe(0);
    expect((await m.run({ url: FILM, source: "window", confirmPaid: true, approvedUsd: job.error?.estimateUsd })).state).toBe("done");
  });

  it("free subtitles of a link of unknown length are still fetched (nothing is paid, nothing is endless)", async () => {
    const m = await setup({ urlMeta: { durationSec: 0, subtitles: ["bg"] } });
    const job = await m.run({ url: LIVE, source: "window" });
    expect(job.state).toBe("done");
    expect(job.route).toBe("existing");
  });

  it("a link longer than six hours is refused before the download, with its own plain message (measured lengths too)", async () => {
    const m = await setup({ urlMeta: { durationSec: 7 * HOUR } });
    await expect(m.jobs.precheck({ url: LIVE })).rejects.toMatchObject({ name: "DownloadLimitError" });
    const job = await m.run({ url: LIVE, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.error?.code).toBe("tooLong");
    expect(m.log.audio).toBe(0);
  });
});

describe("Translate found subtitles without asking (Settings, off by default)", () => {
  const en = { sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] };

  it("is off by default, with a ceiling of 0.10 euro per film", () => {
    expect(defaultSettings()).toMatchObject({ autoTranslateFound: false, autoTranslateMaxEur: 0.1 });
  });

  it("on: right-click, VLC and the window translate found subtitles under the ceiling without the card", async () => {
    for (const source of ["shell", "vlc", "window"] as const) {
      const m = await setup(en, { autoTranslateFound: true, autoTranslateMaxEur: 0.1 });
      expect(usdToEur(estimateUsd("translate", HOUR, MODELS))).toBeLessThan(0.1);
      const job = await m.run({ path: VIDEO, source });
      expect(job.state).toBe("done");
      expect(job.route).toBe("translate");
    }
  });

  it("on: never for listening to the sound, never for the extension, the overlay or other programs", async () => {
    for (const source of ["shell", "vlc", "window"] as const) {
      const m = await setup({}, { autoTranslateFound: true, autoTranslateMaxEur: 100 });
      expect((await m.run({ path: VIDEO, source })).error?.code).toBe("confirmPaid");
      expect(m.paidCalls()).toBe(0);
    }
    for (const source of ["extension", "overlay", "api"] as const) {
      const m = await setup(en, { autoTranslateFound: true, autoTranslateMaxEur: 100 });
      expect((await m.run({ path: VIDEO, source })).error?.code).toBe("confirmPaid");
      expect(m.paidCalls()).toBe(0);
    }
  });

  it("on: a translation dearer than the ceiling still asks", async () => {
    const m = await setup({ ...en, durationSec: 6 * HOUR }, { autoTranslateFound: true, autoTranslateMaxEur: 0.1 });
    expect(usdToEur(estimateUsd("translate", 6 * HOUR, MODELS))).toBeGreaterThan(0.1);
    const job = await m.run({ path: VIDEO, source: "shell" });
    expect(job.error?.code).toBe("confirmPaid");
    expect(m.paidCalls()).toBe(0);
  });

  it("on: the monthly limit still guards it", async () => {
    const m = await setup(en, { autoTranslateFound: true }, { cap: 0.0001 });
    const job = await m.run({ path: VIDEO, source: "vlc" });
    expect(job.error?.code).toBe("cap");
    expect(m.paidCalls()).toBe(0);
  });

  it("is a window setting (PUT /api/settings may change it) and is kept within sane bounds", async () => {
    const { WINDOW_EDITABLE, sanitizeSettings } = await import("../src/settings.js");
    expect(WINDOW_EDITABLE).toContain("autoTranslateFound");
    expect(WINDOW_EDITABLE).toContain("autoTranslateMaxEur");
    const base = defaultSettings();
    expect(sanitizeSettings({ autoTranslateMaxEur: -1 }, base).autoTranslateMaxEur).toBe(0.1);
    expect(sanitizeSettings({ autoTranslateMaxEur: "5" }, base).autoTranslateMaxEur).toBe(0.1);
    expect(sanitizeSettings({ autoTranslateMaxEur: 0.257 }, base).autoTranslateMaxEur).toBe(0.26);
    expect(sanitizeSettings({ autoTranslateFound: true }, base).autoTranslateFound).toBe(true);
  });
});

describe("no silent model fallback: a failed translation offers another model with its price", () => {
  const en = { sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] };
  const refuses = (model: string): Error | undefined => (model === DEFAULT_TRANSLATION_MODEL ? new ModelReplyError("not json") : undefined);

  it("the error card carries the offer; the fallback model is never called on its own", async () => {
    const m = await setup({ ...en, translateError: refuses });
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.state).toBe("error");
    expect(job.error?.code).toBe("badReply");
    expect(job.error?.fallback).toMatchObject({ model: FALLBACK_TRANSLATION_MODEL, label: "Gemini 3.8 Flash" });
    expect(job.error?.fallback?.estimateUsd).toBeCloseTo(estimateUsd("translate", HOUR, { ...MODELS, translationModel: FALLBACK_TRANSLATION_MODEL }));
    expect(m.log.translateCalls.map((c) => c.model)).toEqual([DEFAULT_TRANSLATION_MODEL]);
    expect(m.ledger.monthUsd()).toBe(0);
  });

  it("taking the offer is a new yes for its price: it runs that model once and reuses what the first one finished", async () => {
    const m = await setup({ ...en, translateError: refuses });
    const failed = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    const offer = failed.error?.fallback;
    const firstDir = m.log.translateCalls[0]?.checkpointDir;
    expect(firstDir).toBeTruthy();
    // without the yes for the dearer model's price, it asks
    const cheapYes = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: estimateUsd("translate", HOUR, MODELS), model: FALLBACK_TRANSLATION_MODEL });
    expect(cheapYes.error?.code).toBe("confirmPaid");
    expect(cheapYes.error?.estimateUsd).toBeCloseTo(offer?.estimateUsd as number);
    const yes = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: offer?.estimateUsd, model: offer?.model });
    expect(yes.state).toBe("done");
    const last = m.log.translateCalls.at(-1);
    expect(last).toMatchObject({ model: FALLBACK_TRANSLATION_MODEL, reuseFrom: firstDir });
    expect(m.log.translateCalls.filter((c) => c.model === FALLBACK_TRANSLATION_MODEL)).toHaveLength(1);
  });

  it("no offer when the failure is not the model's (a broken connection), or the model is already the fallback", async () => {
    const m = await setup({ ...en, translateError: () => new Error("the connection dropped") });
    expect((await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE })).error?.fallback).toBeUndefined();
    const g = await setup({ ...en, translateError: () => new ModelReplyError("not json") }, { translationModel: FALLBACK_TRANSLATION_MODEL });
    const job = await g.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE });
    expect(job.error?.code).toBe("badReply");
    expect(job.error?.fallback).toBeUndefined();
  });

  it("a model the app does not know is not taken from a request", async () => {
    const m = await setup(en);
    const job = await m.run({ path: VIDEO, source: "window", confirmPaid: true, approvedUsd: ANY_PRICE, model: "someone/expensive-model" });
    expect(job.model).toBeUndefined();
    expect(m.log.translateCalls.map((c) => c.model)).toEqual([DEFAULT_TRANSLATION_MODEL]);
  });
});

describe("the real translate step tries one model only", () => {
  it("a model that refuses is the job's error: no second call goes to the fallback model", async () => {
    const { createRealDeps } = await import("../src/deps.js");
    const deps = createRealDeps({ getKey: async () => "sk-or-test-key-000000", settings: () => defaultSettings(), cacheDir: "unused", workDir: () => "unused", env: {} });
    const models: unknown[] = [];
    const realFetch = globalThis.fetch;
    // every call is refused the way a provider refuses content (400): before the fix this went on to the fallback model
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      models.push((JSON.parse(String(init?.body ?? "{}")) as { model?: unknown }).model);
      return new Response(JSON.stringify({ error: { message: "content refused" } }), { status: 400 });
    }) as typeof fetch;
    try {
      await expect(
        deps.translate({ bible: { summary: "s", characters: [], speakerMap: {}, relationships: [], glossary: [] }, cues: [{ id: 1, start: 0, end: 2000, text: "Hello there." }], from: "en", to: "bg", title: "t", model: DEFAULT_TRANSLATION_MODEL, signal: new AbortController().signal, onProgress: () => undefined }),
      ).rejects.toBeTruthy();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((x) => x === DEFAULT_TRANSLATION_MODEL)).toBe(true);
  });

  it("another model reuses the batches the first one finished for exactly these cues, and the story notes", async () => {
    const { earlierWork } = await import("../src/deps.js");
    const { FileCheckpoint } = await import("@subtitly/core/node");
    const { fingerprint } = await import("@subtitly/core");
    await mkdir(scratch, { recursive: true });
    const dir = await mkdtemp(join(scratch, "earlier-"));
    made.push(dir);
    const cues = makeCues(4, "Hello");
    const store = new FileCheckpoint(dir);
    await store.save("source", { v: 1, sig: fingerprint("source", cues.map((c) => [c.id, c.text])) });
    await store.save("batch-1-2", { v: 1, sig: "x", translations: { "1": "Здравей 1", "2": "Здравей 2" } });
    await store.save("bible", { v: 1, sig: "y", bible: { summary: "notes" } });
    const got = await earlierWork(dir, cues);
    expect([...got.prefilled.entries()]).toEqual([[1, "Здравей 1"], [2, "Здравей 2"]]);
    expect(got.bible).toEqual({ summary: "notes" });
    // other cues (another file of the film): nothing is reused
    const other = await earlierWork(dir, makeCues(4, "Other"));
    expect(other.prefilled.size).toBe(0);
    expect(other.bible).toBeUndefined();
  });
});
