/**
 * "From the sound" for a video that plays in a browser (the overlay): a "page" job. The app's page reader (a fake here)
 * says which streams the page's player loaded; the job takes the one whose length is the video's, listens to it like any
 * page stream, and shows the first minutes while the rest is made. What it must never do: pay before the yes, pay for
 * an advert, a trailer or another video, pay on a failure, or keep the page's address on disk.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverBudgetError, StreamFetchError, classifyError } from "../src/errors.js";
import { estimateUsd, maxUsdFor, pricePerHour, translateUsdForText } from "../src/estimate.js";
import { UnsupportedHlsError } from "../src/hls-window.js";
import { buildCues } from "@subtitly/core";
import { AHEAD_BACK_SEC, AHEAD_FIRST_SEC, AHEAD_MAX_PARTS, AHEAD_SEC, type EngineContext, type EngineDeps, type Job, JobManager, type PageReading, type PageStreamCandidate, lengthFits } from "../src/jobs.js";
import { defaultSettings, type Settings } from "../src/settings.js";
import { SpendLedger } from "../src/spend.js";
import { type FakeOptions, fakeDeps } from "./helpers.js";

const PAGE = "https://films.example/watch/7?utm_source=x";
const FILM_SEC = 5400;
const FILM: PageStreamCandidate = { url: "https://cdn.example/film/master.m3u8", kind: "hls", role: "master", headers: "Referer: https://films.example/\nUser-Agent: test" };
const ADVERT: PageStreamCandidate = { url: "https://ads.example/spot.mp4", kind: "media" };
const TRAILER: PageStreamCandidate = { url: "https://cdn.example/trailer/index.m3u8", kind: "hls" };

interface Setup {
  reading?: PageReading | ((call: number) => PageReading);
  /** seconds per stream address; an Error is thrown instead */
  lengths?: Record<string, number | Error | undefined>;
  /** what the downloaded sound measures (default: the film's length) */
  probeSec?: number;
  /** the download fails this many times with a stream error (an address that ran out) */
  streamFails?: number;
  fake?: FakeOptions;
  ctx?: Partial<EngineContext>;
  settings?: Partial<Settings>;
  noReader?: boolean;
  hasKey?: boolean;
  /** the stream can hand out a part of itself (or fails to, with this error): the minutes being watched come first */
  window?: true | Error;
  /** the speech model fails on that part after this much was paid for its first piece */
  windowFailsAfterUsd?: number;
  /** the provider does not say what that part cost */
  windowCostUnknown?: boolean;
  /** what each of the six pieces of the whole film costs (default: 0.045) */
  pieceUsd?: number;
  /** the whole stream takes this long to come */
  streamSlowMs?: number;
}

function setup(s: Setup = {}) {
  const { deps: base, log, cache } = fakeDeps({ transcribeCost: 0.3, translateCost: 0.02, ...s.fake });
  const calls = { read: [] as string[], measured: [] as string[], offered: [] as string[][], windows: [] as Array<{ startSec: number; durSec: number; exactStart?: boolean }>, pieces: 0, order: [] as string[], heard: [] as Array<{ path: string; heard?: { startSec: number; endSec: number; words: number }; kept?: Array<[number, number]> }> };
  // one spoken line every 8 s of the film ("Line 12."), as words in ms
  const line = (i: number) => ({ text: `Line ${i}.`, start: i * 8000 + 500, end: i * 8000 + 3000 });
  let fails = s.streamFails ?? 0;
  const lengths = s.lengths ?? { [FILM.url]: FILM_SEC, [ADVERT.url]: 15, [TRAILER.url]: 150 };
  const deps: EngineDeps = {
    ...base,
    probe: async () => ({ durationSec: s.probeSec ?? FILM_SEC, hasAudio: true }),
    ...(s.hasKey === undefined ? {} : { hasKey: async () => s.hasKey as boolean }),
    streamAudio: async (url, headers) => {
      calls.order.push("the whole stream");
      log.stream.push({ url, headers });
      if (s.streamSlowMs) await new Promise((r) => setTimeout(r, s.streamSlowMs));
      if (fails > 0) {
        fails -= 1;
        throw new StreamFetchError("HTTP 403");
      }
      return { file: `C:\\work\\${log.stream.length}.ogg`, cleanup: async () => undefined };
    },
    ...(s.window
      ? {
          streamWindow: async (_url, _headers, _dir, _signal, _from, w) => {
            calls.order.push("a part");
            calls.windows.push(w);
            // (a fetch takes a moment)
            await new Promise((r) => setTimeout(r, 5));
            if (s.window instanceof Error) throw s.window;
            // cut at quiet moments: a little inside the asked part at both ends (a part that follows another starts exactly there)
            return { file: "C:\\work\\window.ogg", startSec: w.exactStart ? w.startSec : w.startSec + 4, endSec: w.startSec + w.durSec - 4, cleanup: async () => undefined };
          },
          // the speech model, as core answers: a window in its own time; the whole film around what was heard before
          transcribe: async (p) => {
            // (the first stretch is where the person is; the others were kept from an earlier job)
            const stretches = Array.isArray(p.heard) ? p.heard : p.heard ? [p.heard] : [];
            const mine = stretches[0];
            calls.heard.push({ path: p.path, ...(mine ? { heard: { startSec: mine.startSec, endSec: mine.endSec, words: mine.words.length } } : {}), ...(stretches.length > 1 ? { kept: stretches.slice(1).map((h) => [h.startSec, h.endSec] as [number, number]) } : {}) });
            if (p.path.endsWith("window.ogg")) {
              const w = calls.windows.at(-1) as { startSec: number; durSec: number; exactStart?: boolean };
              if (p.beforeChunk && !p.beforeChunk(w.durSec - 8)) throw new Error("the part was not sent");
              if (s.windowFailsAfterUsd !== undefined) {
                p.onChunk(1, 2, (w.durSec - 8) / 2, s.windowFailsAfterUsd);
                throw new Error("the speech model stopped answering");
              }
              const from = (w.exactStart ? w.startSec : w.startSec + 4) * 1000;
              const to = (w.startSec + w.durSec - 4) * 1000;
              const words = Array.from({ length: Math.ceil(FILM_SEC / 8) }, (_v, i) => line(i)).filter((x) => x.start >= from && x.end <= to).map((x) => ({ ...x, start: x.start - from, end: x.end - from }));
              p.onChunk(1, 1, w.durSec - 8, s.windowCostUnknown ? undefined : 0.03);
              return { cues: buildCues(words, { lang: "en" }), words, language: "en", ...(s.windowCostUnknown ? {} : { costUsd: 0.03 }) };
            }
            // six pieces, each asked before it is sent (nothing paid yet), then heard and paid
            for (let i = 1; i <= 6; i++) {
              if (p.beforeChunk && !p.beforeChunk(FILM_SEC / 6)) throw new Error(`piece ${i} was not sent`);
              calls.pieces += 1;
              p.onChunk(i, 6, FILM_SEC / 6, s.pieceUsd ?? 0.27 / 6);
            }
            const own = Array.from({ length: Math.ceil(FILM_SEC / 8) }, (_v, i) => line(i)).filter((x) => !stretches.some((h) => x.start >= h.startSec * 1000 && x.start < h.endSec * 1000));
            const words = [...own, ...stretches.flatMap((h) => h.words)].sort((a, b) => a.start - b.start);
            return { cues: buildCues(words, { lang: "en" }), words, language: "en", costUsd: 0.27 };
          },
        }
      : {}),
    ...(s.noReader
      ? {}
      : {
          readPage: async (pageUrl, o) => {
            calls.read.push(pageUrl);
            const reading = typeof s.reading === "function" ? s.reading(calls.read.length) : (s.reading ?? { candidates: [ADVERT, TRAILER, FILM] });
            calls.offered.push(reading.candidates.map((c) => c.url));
            const i = await o.accept(reading.candidates);
            // a real reader puts the accepted stream first
            return i === undefined ? reading : { ...reading, candidates: [reading.candidates[i] as PageStreamCandidate, ...reading.candidates.filter((_c, k) => k !== i)] };
          },
          streamLength: async (url) => {
            calls.measured.push(url);
            const v = lengths[url];
            if (v instanceof Error) throw v;
            return v;
          },
        }),
  };
  const settings: Settings = { ...defaultSettings(), subtitleLang: "bg", ...s.settings };
  const jobs = new JobManager({ deps, settings: () => settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", ...s.ctx });
  const price = estimateUsd("transcribe", FILM_SEC, { translationModel: settings.translationModel, transcriptionModel: settings.transcriptionModel, reviewPass: settings.reviewPass });
  const start = (req: Parameters<JobManager["create"]>[0] = {}) => jobs.create({ url: PAGE, pageSound: { durationSec: FILM_SEC }, title: "A Film (2020)", source: "overlay", confirmPaid: true, approvedUsd: maxUsdFor(price), ...req });
  const run = async (req?: Parameters<JobManager["create"]>[0]): Promise<Job> => {
    const job = start(req);
    await jobs.whenIdle();
    return jobs.get(job.id) as Job;
  };
  return { jobs, log, cache, calls, run, start, price, settings };
}

const dirs: string[] = [];
afterEach(async () => {
  // (a ledger file may still be on its way to the disk: the removal is tried again)
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a page job: the stream of the video the person watches", () => {
  it("takes the stream whose length is the video's, not the advert or the trailer, and listens to it with the player's headers", async () => {
    const s = setup();
    const job = await s.run();
    expect(job.state).toBe("done");
    expect(job.input).toEqual({ kind: "page", title: "A Film (2020)" });
    expect(job.route).toBe("transcribe");
    expect(s.calls.read).toEqual([PAGE]);
    // measured best first, until one fits
    expect(s.calls.measured).toEqual([ADVERT.url, TRAILER.url, FILM.url]);
    expect(s.log.stream).toEqual([{ url: FILM.url, headers: FILM.headers }]);
    expect(s.log.transcribe).toHaveLength(1);
    expect(job.costUsd).toBeCloseTo(0.32, 5);
    expect(job.output?.path).toBe(join("C:\\Subtitly", "A Film (2020).bg.srt"));
    expect(job.steps.map((x) => x.state)).toEqual(["done", "skipped", "done", "done", "done"]);
  });

  it("the length may differ by a few seconds (another encode), never by a trailer's worth", () => {
    expect(lengthFits(5400, 5400)).toBe(true);
    expect(lengthFits(5397.5, 5400)).toBe(true);
    expect(lengthFits(5460, 5400)).toBe(true); // within 2 %
    expect(lengthFits(5600, 5400)).toBe(false);
    expect(lengthFits(150, 5400)).toBe(false);
    expect(lengthFits(32, 30)).toBe(true); // 3 s for a short clip
    expect(lengthFits(40, 30)).toBe(false);
  });

  it("without a length from the player the long stream is the video; a page with only short ones gives its longest", async () => {
    const long = setup();
    const a = await long.run({ pageSound: {}, approvedUsd: 1e9 });
    expect(a.state).toBe("done");
    expect(long.log.stream[0]?.url).toBe(FILM.url);
    const short = setup({ reading: { candidates: [ADVERT, TRAILER] }, probeSec: 150 });
    const b = await short.run({ pageSound: {}, approvedUsd: 1e9 });
    expect(b.state).toBe("done");
    expect(short.log.stream[0]?.url).toBe(TRAILER.url);
  });
});

describe("a page job never pays without the yes, and never for the wrong thing", () => {
  it("no yes: the price question comes back before the page is even opened", async () => {
    const s = setup();
    const job = await s.run({ confirmPaid: false, approvedUsd: undefined });
    expect(job.state).toBe("error");
    expect(job.error?.code).toBe("confirmPaid");
    expect(job.error?.estimateUsd).toBeCloseTo(s.price, 6);
    expect(s.calls.read).toEqual([]);
    expect(s.log.transcribe).toEqual([]);
  });

  it("a yes for less than it costs is no yes", async () => {
    const s = setup();
    const job = await s.run({ approvedUsd: s.price / 3 });
    expect(job.error?.code).toBe("confirmPaid");
    expect(s.calls.read).toEqual([]);
  });

  it("the monthly limit stops it before the page is opened, and says what was spent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "subtitly-page-"));
    dirs.push(dir);
    const ledger = new SpendLedger(dir);
    await ledger.load();
    ledger.add(0.9);
    const s = setup({ ctx: { ledger, capUsd: () => 1 } });
    const job = await s.run();
    expect(job.error).toMatchObject({ code: "cap", fix: "settings", capUsd: 1, spentUsd: 0.9 });
    expect(s.calls.read).toEqual([]);
    expect(s.log.transcribe).toEqual([]);
    expect(await s.jobs.paidBlock(s.price)).toEqual({ code: "cap", capUsd: 1, spentUsd: 0.9 });
    expect(await s.jobs.paidBlock(0.05)).toBeUndefined();
  });

  it("no OpenRouter key: said before the page is opened", async () => {
    const s = setup({ hasKey: false });
    const job = await s.run();
    expect(job.error?.code).toBe("noKey");
    expect(s.calls.read).toEqual([]);
    expect(await s.jobs.paidBlock(s.price)).toEqual({ code: "noKey" });
  });

  const live = new UnsupportedHlsError("a live playlist");
  const protectedStream = new UnsupportedHlsError("a protected (DRM) manifest");
  const cases: Array<[string, Setup, string]> = [
    ["the player asked for a key system (DRM)", { reading: { candidates: [], drm: true } }, "pageDrm"],
    ["the manifest says it is protected", { reading: { candidates: [FILM] }, lengths: { [FILM.url]: protectedStream } }, "pageDrm"],
    ["a live stream", { reading: { candidates: [FILM] }, lengths: { [FILM.url]: live } }, "liveStream"],
    ["another video than the one that is watched (only an advert and a trailer came)", { reading: { candidates: [ADVERT, TRAILER] } }, "pageOtherVideo"],
    ["the page wants a sign-in or a robot check", { reading: { candidates: [], problem: "blocked" } }, "pageBlocked"],
    ["the page did not open", { reading: { candidates: [], problem: "failed" } }, "pageFailed"],
    ["the page is on the local network", { reading: { candidates: [], problem: "local" } }, "pageLocal"],
    ["a page without a video", { reading: { candidates: [] } }, "pageNoVideo"],
    ["streams that cannot be measured", { reading: { candidates: [FILM] }, lengths: { [FILM.url]: new StreamFetchError("HTTP 403") } }, "pageNoVideo"],
    // the connection dropped while the page's player was loading: not "no video", and it can be tried again
    ["streams that could not be reached at all", { reading: { candidates: [FILM] }, lengths: { [FILM.url]: new StreamFetchError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }) } }, "streamFetch"],
    ["this build has no page reader", { noReader: true }, "pageFailed"],
  ];
  for (const [name, how, code] of cases) {
    it(`${name}: ${code}, nothing listened to, nothing paid`, async () => {
      const s = setup(how);
      const job = await s.run();
      expect(job.state).toBe("error");
      expect(job.error?.code).toBe(code);
      expect(s.log.stream).toEqual([]);
      expect(s.log.transcribe).toEqual([]);
      expect(job.costUsd).toBe(0);
    });
  }

  it("the sound that came is not as long as the video after all: stopped before listening", async () => {
    const s = setup({ probeSec: 30 });
    const job = await s.run();
    expect(job.error?.code).toBe("pageOtherVideo");
    expect(s.log.stream).toHaveLength(1);
    expect(s.log.transcribe).toEqual([]);
    expect(job.costUsd).toBe(0);
  });

  it("a protected stream is its own plain error wherever it is found", () => {
    expect(classifyError(new UnsupportedHlsError("encryption SAMPLE-AES")).code).toBe("pageDrm");
    expect(classifyError(new UnsupportedHlsError("a live playlist")).code).toBe("liveStream");
    expect(classifyError(new UnsupportedHlsError("no pieces")).code).toBe("liveStream");
  });
});

describe("a page job is robust and frugal", () => {
  it("an address that had run out: the page is opened once more for a fresh one (once, and only while nothing was paid)", async () => {
    const s = setup({ streamFails: 1 });
    const job = await s.run();
    expect(job.state).toBe("done");
    expect(s.calls.read).toEqual([PAGE, PAGE]);
    expect(s.log.stream).toHaveLength(2);
    expect(s.log.transcribe).toHaveLength(1);
    const twice = setup({ streamFails: 2 });
    const failed = await twice.run();
    expect(failed.error?.code).toBe("streamFetch");
    expect(twice.calls.read).toHaveLength(2);
    expect(twice.log.transcribe).toEqual([]);
  });

  it("the same page again is free and the page is not opened at all (tracking parameters do not make it another page)", async () => {
    const s = setup();
    await s.run();
    const again = await s.run({ url: "https://films.example/watch/7?utm_campaign=y#t=5" });
    expect(again.state).toBe("done");
    expect(again.route).toBe("cached");
    expect(again.costUsd).toBe(0);
    expect(s.calls.read).toHaveLength(1);
    expect(s.log.transcribe).toHaveLength(1);
  });

  it("another episode under the same address is another video: it never gets the first one's subtitles", async () => {
    // a player that changes the episode without changing the address; the page opens on the first episode
    const s = setup();
    expect((await s.run()).state).toBe("done");
    const next = await s.run({ title: "A Film (2020)", pageSound: { durationSec: FILM_SEC - 700 } });
    expect(next.route).not.toBe("cached");
    expect(next.error?.code).toBe("pageOtherVideo");
    expect(next.costUsd).toBe(0);
    expect(s.log.transcribe).toHaveLength(1);
    // the first one is still free, also when the player gives its length a fraction differently
    const back = await s.run({ pageSound: { durationSec: FILM_SEC + 0.6 } });
    expect(back.route).toBe("cached");
    expect(back.costUsd).toBe(0);
  });

  it("what was heard of one episode is not used for another under the same address: not its words, not its first minutes", async () => {
    // the listening is paid, then the translation fails: the words are kept for a second try
    const s = setup({ fake: { translateFailsOnce: true } });
    expect((await s.run()).state).toBe("error");
    expect((await s.run({ pageSound: { durationSec: FILM_SEC - 700 } })).error?.code).toBe("pageOtherVideo");
    expect(await s.run()).toMatchObject({ state: "done", route: "translate" });
    expect(s.log.transcribe).toHaveLength(1);
    // minutes heard ahead of a stream that never came
    const w = setup({ window: true, streamFails: 2, probeSec: FILM_SEC, lengths: { [FILM.url]: FILM_SEC } });
    expect((await w.run()).error?.code).toBe("streamFetch");
    const windows = w.calls.windows.length;
    // (the next episode is a little longer: near enough for the stream to fit, not the same video)
    expect((await w.run({ pageSound: { durationSec: FILM_SEC + 4 } })).state).toBe("done");
    expect(w.calls.windows.length).toBeGreaterThan(windows);
  });

  it("a click for another episode under the same address while the first is being made starts its own job", async () => {
    const s = setup({ fake: { delayMs: 30 } });
    const a = s.start();
    const b = s.start({ pageSound: { durationSec: FILM_SEC - 700 } });
    expect(b.id).not.toBe(a.id);
    await s.jobs.whenIdle();
    expect(s.jobs.get(a.id)?.state).toBe("done");
    expect(s.jobs.get(b.id)?.error?.code).toBe("pageOtherVideo");
  });

  it("a second click while it runs joins the same job", async () => {
    const s = setup({ fake: { delayMs: 30 } });
    const a = s.start();
    const b = s.start();
    expect(b.id).toBe(a.id);
    await s.jobs.whenIdle();
    expect(s.calls.read).toHaveLength(1);
  });

  it("the first minutes are saved while the rest is still being heard, under the result's own name", async () => {
    const s = setup({ fake: { firstPart: true, spokenLanguage: "en" } });
    const partials: Array<{ path: string; cues: number; untilMs: number }> = [];
    s.jobs.subscribe((j) => {
      if (j.partial && !partials.some((p) => p.cues === j.partial?.cues)) partials.push({ path: j.partial.path, cues: j.partial.cues, untilMs: j.partial.untilMs });
    });
    const job = await s.run();
    expect(job.state).toBe("done");
    expect(partials).toHaveLength(1);
    expect(partials[0]?.path).toBe(join("C:\\Subtitly", "A Film (2020).bg.srt"));
    expect(partials[0]?.cues).toBeGreaterThan(50);
    expect(job.partial).toBeUndefined();
    const [quick, full] = s.log.translateCalls;
    expect(quick?.quick).toBe(true);
    // the lines of the first minutes are not sent (or paid for) again
    expect(full?.prefilled).toBeGreaterThanOrEqual((quick?.n ?? 0) - 2);
  });

  it("a title with dots keeps its whole name in the file", async () => {
    const s = setup({ fake: { firstPart: true } });
    const job = await s.run({ title: "Show eps2.6 succ3ss0r.p12" });
    expect(job.output?.path).toBe(join("C:\\Subtitly", "Show eps2.6 succ3ss0r.p12.bg.srt"));
  });

  it("Try again in the window opens the same page again; after a restart the address is gone and it says so", async () => {
    const s = setup({ reading: (n) => (n === 1 ? { candidates: [], problem: "failed" } : { candidates: [FILM] }) });
    const first = await s.run();
    expect(first.error?.code).toBe("pageFailed");
    const again = await s.run({ url: "https://elsewhere.example/ignored", resendOf: first.id, pageSound: undefined });
    expect(again.state).toBe("done");
    expect(s.calls.read).toEqual([PAGE, PAGE]);
  });
});

describe("a long video someone is watching: the minutes they are at come first", () => {
  const partialsOf = (jobs: JobManager) => {
    const seen: Array<{ cues: number; fromMs?: number; untilMs: number }> = [];
    jobs.subscribe((j) => {
      if (j.partial && !seen.some((p) => p.untilMs === j.partial?.untilMs)) seen.push({ cues: j.partial.cues, untilMs: j.partial.untilMs, ...(j.partial.fromMs ? { fromMs: j.partial.fromMs } : {}) });
    });
    return seen;
  };

  it("a part of the stream from where they are is heard and translated at once; the rest of the job neither hears nor translates it again", async () => {
    const s = setup({ window: true });
    const partials = partialsOf(s.jobs);
    // 47 minutes into an hour and a half
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(job.state).toBe("done");
    // a short first part from a little before where they are, then the next eight minutes from where it ended (they
    // would be 3 minutes ahead of the person otherwise); the whole stream is fetched once, as before
    expect(s.calls.windows).toEqual([
      { startSec: 2820 - AHEAD_BACK_SEC, durSec: AHEAD_BACK_SEC + AHEAD_FIRST_SEC },
      { startSec: 2820 + AHEAD_FIRST_SEC - 4, durSec: AHEAD_SEC, exactStart: true },
    ]);
    expect(s.log.stream).toHaveLength(1);
    // over the video: first the short part, then both, in the film's own time
    const from = (2820 - AHEAD_BACK_SEC + 4) * 1000;
    expect(partials.map((p) => [p.fromMs, p.untilMs])).toEqual([
      [from, (2820 + AHEAD_FIRST_SEC - 4) * 1000],
      [from, (2820 + AHEAD_FIRST_SEC - 4 + AHEAD_SEC - 4) * 1000],
    ]);
    expect(partials[1]?.cues).toBeGreaterThan((partials[0]?.cues ?? 0) * 2);
    const partialFiles = s.log.writes.filter((w) => w.path.endsWith(".bg.srt")).map((w) => w.text);
    expect(partialFiles[0]).toMatch(/00:46:4\d,\d+ --> /);
    expect(partialFiles[0]).not.toMatch(/00:0\d:\d\d,\d+ --> /);
    // the second file holds the first part's lines and the next ones, each once, numbered through
    expect(partialFiles[1]?.match(/Line 352\./g)).toHaveLength(1);
    expect(partialFiles[1]?.match(/Line 400\./g)).toHaveLength(1);
    // the speech model heard the two parts, then the whole film around them (that stretch handed in, not sent again)
    expect(s.calls.heard.map((h) => h.path)).toEqual(["C:\\work\\window.ogg", "C:\\work\\window.ogg", "C:\\work\\1.ogg"]);
    expect(s.calls.heard[2]?.heard).toMatchObject({ startSec: 2804, endSec: 2820 + AHEAD_FIRST_SEC - 4 + AHEAD_SEC - 4 });
    expect(s.calls.heard[2]?.heard?.words).toBeGreaterThan(70);
    // what the listening and the translations cost is on the job, once each; the quick notes were made once
    const [quick1, quick2, full] = s.log.translateCalls;
    expect([quick1?.quick, quick2?.quick, full?.quick]).toEqual([true, true, false]);
    expect(full?.prefilled).toBeGreaterThanOrEqual((quick1?.n ?? 0) + (quick2?.n ?? 0) - 4);
    expect(job.costUsd).toBeCloseTo(0.03 + 0.03 + 0.02 + 0.02 + 0.27 + 0.02, 6);
    // the saved film: every line once, in order
    const srt = s.log.writes.at(-1)?.text ?? "";
    expect(srt.match(/Line 352\./g)).toHaveLength(1);
    expect(srt.match(/Line 400\./g)).toHaveLength(1);
    expect(srt.match(/Line 10\./g)).toHaveLength(1);
    expect(job.partial).toBeUndefined();
  });

  it("the watched minutes get the connection first: the whole stream starts to come only when the first part's sound is here", async () => {
    const s = setup({ window: true });
    await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(s.calls.order).toEqual(["a part", "the whole stream", "a part"]);
    // a stream that cannot give a part: the whole stream starts at once after that is known
    const none = setup({ window: new UnsupportedHlsError("the stream does not say where its pieces are in time") });
    await none.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(none.calls.order).toEqual(["a part", "the whole stream"]);
  });

  it("a slow stream: the parts follow one another, three at most (19 minutes), and then the whole stream is waited for", async () => {
    const s = setup({ window: true, streamSlowMs: 300 });
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 600 } });
    expect(job.state).toBe("done");
    expect(AHEAD_MAX_PARTS).toBe(3);
    expect(s.calls.windows.map((w) => [w.startSec, w.durSec])).toEqual([
      [600 - AHEAD_BACK_SEC, AHEAD_BACK_SEC + AHEAD_FIRST_SEC],
      [600 + AHEAD_FIRST_SEC - 4, AHEAD_SEC],
      [600 + AHEAD_FIRST_SEC - 4 + AHEAD_SEC - 4, AHEAD_SEC],
    ]);
    // the film around those 19 minutes is heard once, and every line is in the result once
    expect(s.calls.heard.at(-1)?.heard).toMatchObject({ startSec: 584, endSec: 600 + AHEAD_FIRST_SEC - 4 + 2 * (AHEAD_SEC - 4) });
    const srt = s.log.writes.at(-1)?.text ?? "";
    for (const n of [10, 80, 150, 200, 600]) expect(srt.match(new RegExp(`Line ${n}\\.`, "g"))).toHaveLength(1);
  });

  it("at the start of the video the part is its first minutes", async () => {
    const s = setup({ window: true });
    const partials = partialsOf(s.jobs);
    const job = await s.run();
    expect(job.state).toBe("done");
    expect(s.calls.windows).toEqual([
      { startSec: 0, durSec: AHEAD_FIRST_SEC },
      { startSec: AHEAD_FIRST_SEC - 4, durSec: AHEAD_SEC, exactStart: true },
    ]);
    expect(partials[0]?.untilMs).toBe((AHEAD_FIRST_SEC - 4) * 1000);
  });

  it("near the end the part stops where the video does", async () => {
    const s = setup({ window: true });
    await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: FILM_SEC - 5 } });
    expect(s.calls.windows).toEqual([{ startSec: FILM_SEC - 60 - AHEAD_BACK_SEC, durSec: 60 + AHEAD_BACK_SEC }]);
  });

  it("a short video is heard whole, as before", async () => {
    const s = setup({ window: true, lengths: { [FILM.url]: 300 }, probeSec: 300, reading: { candidates: [FILM] } });
    const job = await s.run({ pageSound: { durationSec: 300, positionSec: 100 } });
    expect(job.state).toBe("done");
    expect(s.calls.windows).toEqual([]);
    expect(s.calls.heard).toEqual([{ path: "C:\\work\\1.ogg" }]);
  });

  it("a stream that cannot hand out a part of itself: the job goes on without it and the film is heard whole", async () => {
    const s = setup({ window: new UnsupportedHlsError("the stream does not say where its pieces are in time") });
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(job.state).toBe("done");
    expect(s.calls.windows).toHaveLength(1);
    expect(s.calls.heard).toEqual([{ path: "C:\\work\\1.ogg" }]);
    expect(job.costUsd).toBeCloseTo(0.27 + 0.02, 6);
  });

  it("the whole stream's address had run out: the page is opened once more, and the part that was heard is neither fetched nor heard again", async () => {
    const s = setup({ window: true, streamFails: 1 });
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(job.state).toBe("done");
    expect(s.calls.read).toHaveLength(2);
    // (two parts, fetched once each: the second look at the page fetches no part again)
    expect(s.calls.windows).toHaveLength(2);
    expect(s.calls.heard.map((h) => h.path)).toEqual(["C:\\work\\window.ogg", "C:\\work\\window.ogg", "C:\\work\\2.ogg"]);
    expect(s.calls.heard[2]?.heard?.startSec).toBe(2804);
    expect(job.costUsd).toBeCloseTo(0.03 + 0.03 + 0.02 + 0.02 + 0.27 + 0.02, 6);
  });

  it("the stream cannot be fetched at all: the job fails once, with what the part cost and nothing more", async () => {
    const s = setup({ window: true, streamFails: 2 });
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(job.error?.code).toBe("streamFetch");
    expect(s.calls.windows).toHaveLength(2);
    expect(s.calls.heard.map((h) => h.path)).toEqual(["C:\\work\\window.ogg", "C:\\work\\window.ogg"]);
    expect(job.costUsd).toBeCloseTo(0.03 + 0.03 + 0.02 + 0.02, 6);
  });

  it("the part fails after some of it was paid: that money counts against the yes, so the whole job still never costs more than the button said", async () => {
    // the first piece of the part cost far more than its list price, then the speech model stopped answering
    const s = setup({ window: true, windowFailsAfterUsd: 0.45 });
    const most = maxUsdFor(s.price);
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    // the film is heard from the start as far as the yes still reaches, and then the job stops: not one piece more
    expect(job.error?.code).toBe("overBudget");
    expect(s.calls.pieces).toBeGreaterThan(0);
    expect(s.calls.pieces).toBeLessThan(6);
    expect(job.costUsd).toBeGreaterThanOrEqual(0.45);
    expect(job.costUsd).toBeLessThanOrEqual(most * 1.05 + 1e-9);
    // (without counting it the film would have been heard whole: 0.45 + 0.27 + its translation, more than "at most")
    expect(0.45 + 0.27 + 0.02).toBeGreaterThan(most * 1.05);
  });

  it("the part and its quick translation count against the yes as well when all goes well", async () => {
    const s = setup({ window: true });
    const job = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(job.state).toBe("done");
    expect(s.calls.pieces).toBe(6);
    expect(job.costUsd).toBeLessThanOrEqual(maxUsdFor(s.price) * 1.05);
  });

  it("a part whose cost the provider did not say counts at its list price, and minutes an earlier job paid for count as nothing", async () => {
    const models = { ...defaultSettings() };
    const perHour = pricePerHour({ translationModel: models.translationModel, transcriptionModel: models.transcriptionModel, reviewPass: models.reviewPass });
    const most = maxUsdFor(estimateUsd("transcribe", FILM_SEC, { translationModel: models.translationModel, transcriptionModel: models.transcriptionModel, reviewPass: models.reviewPass }));
    // six pieces that fit the yes by a cent, when nothing was spent before them
    const pieceUsd = (most * 1.05 - (perHour.translate * FILM_SEC) / 3600 - 0.01) / 6;
    const unknown = setup({ window: true, windowCostUnknown: true, pieceUsd, fake: { translateCost: 0 } });
    const job = await unknown.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    // the eleven minutes heard ahead were paid too, whatever the provider says: the last piece is not sent
    expect(job.error?.code).toBe("overBudget");
    expect(unknown.calls.pieces).toBe(5);
    // the same minutes kept from a job that failed were paid by THAT job: the new yes is for the rest, and reaches it
    const kept = setup({ window: true, windowCostUnknown: true, pieceUsd, streamFails: 2, fake: { translateCost: 0 } });
    expect((await kept.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } })).error?.code).toBe("streamFetch");
    await kept.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2900 } });
    expect(kept.calls.pieces).toBe(6);
  });

  it("the translation is held to the yes too: it is told what the yes still covers, and what a translation that stopped there had paid is counted", async () => {
    const s = setup({ fake: { translateError: () => Object.assign(new OverBudgetError(), { paidUsd: 0.07 }) } });
    const job = await s.run();
    expect(job.error?.code).toBe("overBudget");
    // the listening (0.30) and the answers the translation got before it stopped
    expect(job.costUsd).toBeCloseTo(0.3 + 0.07, 6);
    expect(s.log.translateCalls.at(-1)?.maxUsd).toBeCloseTo(maxUsdFor(s.price) * 1.05 - 0.3, 6);
  });

  it("minutes that were heard before the job failed are kept: the next try on that page neither fetches nor hears them again", async () => {
    const s = setup({ window: true, streamFails: 2 });
    const failed = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(failed.error?.code).toBe("streamFetch");
    const heardBefore = s.calls.heard.length;
    const windowsBefore = s.calls.windows.length;
    // "Try again": the stream comes this time
    const again = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2900 } });
    expect(again.state).toBe("done");
    expect(s.calls.windows).toHaveLength(windowsBefore);
    expect(s.calls.heard.slice(heardBefore).map((h) => h.path)).toEqual(["C:\\work\\3.ogg"]);
    expect(s.calls.heard.at(-1)?.heard?.startSec).toBe(2804);
    // only the rest of the film and its translation are paid this time
    expect(again.costUsd).toBeCloseTo(0.27 + 0.02, 6);
  });

  it("a translation the yes no longer covers is asked for BEFORE it starts, with the price of what is left; the yes to that pays for the translation only", async () => {
    const limit = maxUsdFor(setup().price) * 1.05;
    // the listening cost almost all of what the person agreed to
    const s = setup({ fake: { transcribeCost: limit - 0.001, translateCost: 0.004 } });
    const asked = await s.run();
    expect(asked.error?.code).toBe("confirmPaid");
    expect(asked.error?.ask).toMatchObject({ where: "heard" });
    // the price of the text itself: a fraction of a cent for these few lines, not the film's price
    expect(asked.error?.estimateUsd).toBeGreaterThan(0.001);
    expect(asked.error?.estimateUsd).toBeLessThan(0.02);
    expect(s.log.translateCalls).toEqual([]);
    expect(asked.costUsd).toBeCloseTo(limit - 0.001, 6);
    // the yes: the page is not opened again, nothing is heard again, only the translation is paid
    const reads = s.calls.read.length;
    const heard = s.log.transcribe.length;
    const done = await s.run({ approvedUsd: asked.error?.maxUsd });
    expect(done.state).toBe("done");
    expect(s.calls.read).toHaveLength(reads);
    expect(s.log.transcribe).toHaveLength(heard);
    expect(done.costUsd).toBeCloseTo(0.004, 6);
  });

  it("the price of a translation comes from its text once the text exists: a talkative hour costs more than a quiet one", () => {
    const models = { translationModel: defaultSettings().translationModel, transcriptionModel: defaultSettings().transcriptionModel, reviewPass: false };
    const perHour = pricePerHour(models).translate;
    // an ordinary film's hour of speech (30,000 characters) costs the hourly price, plus the fixed part of every translation
    expect(translateUsdForText(30_000, models)).toBeCloseTo(perHour * 1.03, 9);
    expect(translateUsdForText(90_000, models)).toBeGreaterThan(translateUsdForText(30_000, models) * 2.8);
    expect(translateUsdForText(900, models)).toBeLessThan(perHour * 0.07);
    expect(translateUsdForText(0, models)).toBe(0);
  });

  it("a new try from another place in the film: the part where the person is NOW comes first, the kept minutes are not heard again", async () => {
    const s = setup({ window: true, streamFails: 2 });
    const failed = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    expect(failed.error?.code).toBe("streamFetch");
    const windowsBefore = s.calls.windows.length;
    const partials: Array<[number | undefined, number]> = [];
    s.jobs.subscribe((j) => {
      if (j.partial && !partials.some((p) => p[1] === j.partial?.untilMs)) partials.push([j.partial.fromMs, j.partial.untilMs]);
    });
    // the person went back to minute 10 and tries again
    const again = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 600 } });
    expect(again.state).toBe("done");
    // parts where they are now...
    expect(s.calls.windows.slice(windowsBefore).map((w) => w.startSec)).toEqual([600 - AHEAD_BACK_SEC, 600 + AHEAD_FIRST_SEC - 4]);
    expect(partials[0]).toEqual([(600 - AHEAD_BACK_SEC + 4) * 1000, (600 + AHEAD_FIRST_SEC - 4) * 1000]);
    // ...and the film around both: where they are now, and what was kept from minute 47
    const whole = s.calls.heard.at(-1);
    expect(whole?.heard).toMatchObject({ startSec: 584, endSec: 600 + AHEAD_FIRST_SEC - 4 + AHEAD_SEC - 4 });
    expect(whole?.kept).toEqual([[2804, 2820 + AHEAD_FIRST_SEC - 4 + AHEAD_SEC - 4]]);
    // paid this time: the two new parts, their quick translations, the rest of the film and its translation; not minute 47 again
    expect(again.costUsd).toBeCloseTo(0.03 + 0.03 + 0.02 + 0.02 + 0.27 + 0.02, 6);
    const srt = s.log.writes.at(-1)?.text ?? "";
    for (const n of [10, 80, 150, 352, 400, 600]) expect(srt.match(new RegExp(`Line ${n}\\.`, "g"))).toHaveLength(1);
  });

  it("a new try just before the kept minutes: the part stops where they begin", async () => {
    const s = setup({ window: true, streamFails: 2 });
    await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2820 } });
    const windowsBefore = s.calls.windows.length;
    const again = await s.run({ pageSound: { durationSec: FILM_SEC, positionSec: 2700 } });
    expect(again.state).toBe("done");
    // from 20 s before the person to where the kept stretch begins (2804 s), and no part after it
    expect(s.calls.windows.slice(windowsBefore).map((w) => [w.startSec, w.durSec])).toEqual([[2680, 124]]);
  });

  it("no yes, no part: nothing of the stream is fetched before the price question is answered", async () => {
    const s = setup({ window: true });
    const job = await s.run({ confirmPaid: false, approvedUsd: undefined });
    expect(job.error?.code).toBe("confirmPaid");
    expect(s.calls.windows).toEqual([]);
    expect(s.log.stream).toEqual([]);
  });
});

describe("a player that does not say how long its video is", () => {
  it("the page says it: opened once, nothing listened to, nothing paid", async () => {
    const s = setup();
    expect(await s.jobs.pageLength(PAGE)).toBe(FILM_SEC);
    expect(s.calls.read).toEqual([PAGE]);
    expect(s.log.stream).toEqual([]);
    expect(s.log.transcribe).toEqual([]);
    expect(s.jobs.list()).toEqual([]);
  });

  it("a page without a video, or with a live one, says so instead of a price", async () => {
    const none = setup({ reading: { candidates: [] } });
    await expect(none.jobs.pageLength(PAGE)).rejects.toMatchObject({ name: "PageSoundError" });
    const live = setup({ reading: { candidates: [FILM] }, lengths: { [FILM.url]: new UnsupportedHlsError("a live playlist") } });
    expect(classifyError(await live.jobs.pageLength(PAGE).catch((e: unknown) => e)).code).toBe("liveStream");
    const noReader = setup({ noReader: true });
    await expect(noReader.jobs.pageLength(PAGE)).rejects.toMatchObject({ name: "PageSoundError" });
  });
});

describe("a stream from the extension: work kept for a page goes by the address and the video's length", () => {
  const stream = (s: ReturnType<typeof setup>, videoSec: number | undefined) =>
    s.run({ url: PAGE, streamUrl: FILM.url, pageSound: undefined, ...(videoSec ? { videoSec } : {}), source: "extension", title: "An Episode" } as never);

  it("the next episode at the same address is heard on its own; the same episode again is free", async () => {
    const s = setup();
    const one = await stream(s, 1500);
    expect(one.state).toBe("done");
    expect(one.route).toBe("transcribe");
    // the player now says another length at the same address: another video, heard and paid on its own
    const two = await stream(s, 1620);
    expect(two.state).toBe("done");
    expect(two.route).toBe("transcribe");
    expect(s.log.transcribe).toHaveLength(2);
    // the first episode again (the player's number moves by a fraction): what was made for it, free
    const again = await stream(s, 1501);
    expect(again.route).toBe("cached");
    expect(s.log.transcribe).toHaveLength(2);
  });

  it("an extension that does not say the length keeps working as before (by the address)", async () => {
    const s = setup();
    expect((await stream(s, undefined)).route).toBe("transcribe");
    expect((await stream(s, undefined)).route).toBe("cached");
  });
});

describe("a translation is priced from its text when the text says more than the film's length", () => {
  it("subtitles handed over for translation: a talkative ten minutes is asked for at the price of its text", async () => {
    const s = setup();
    const models = { translationModel: s.settings.translationModel, transcriptionModel: s.settings.transcriptionModel, reviewPass: false };
    // ten minutes of film with an hour's worth of talk
    const cues = Array.from({ length: 600 }, (_v, i) => ({ id: i + 1, start: i * 1000, end: i * 1000 + 900, text: `Line ${i}: a sentence of some fifty characters, said fast.` }));
    const chars = cues.reduce((n, c) => n + c.text.length, 0);
    const job = s.jobs.create({ cues, sourceLang: "en", title: "A Talk", lang: "bg", source: "extension" });
    await s.jobs.whenIdle();
    const asked = s.jobs.get(job.id) as Job;
    expect(asked.error?.code).toBe("confirmPaid");
    expect(translateUsdForText(chars, models)).toBeGreaterThan(estimateUsd("translate", 600, models) * 3);
    expect(asked.error?.estimateUsd).toBeCloseTo(translateUsdForText(chars, models), 6);
    expect(s.log.translateCalls).toEqual([]);
  });

  it("a quiet film is never priced below its price by length", async () => {
    const s = setup();
    const models = { translationModel: s.settings.translationModel, transcriptionModel: s.settings.transcriptionModel, reviewPass: false };
    const cues = Array.from({ length: 20 }, (_v, i) => ({ id: i + 1, start: i * 180_000, end: i * 180_000 + 2000, text: `Quiet ${i}.` }));
    const job = s.jobs.create({ cues, sourceLang: "en", title: "A Quiet Film", lang: "bg", source: "extension" });
    await s.jobs.whenIdle();
    const span = (19 * 180_000 + 2000) / 1000;
    expect((s.jobs.get(job.id) as Job).error?.estimateUsd).toBeCloseTo(estimateUsd("translate", span, models), 6);
  });
});

describe("the page's address never reaches the disk", () => {
  it("jobs.json has the title of a job the person asked for, never the page's or the stream's address", async () => {
    const dir = await mkdtemp(join(tmpdir(), "subtitly-page-"));
    dirs.push(dir);
    const file = join(dir, "jobs.json");
    const s = setup({ ctx: { persistFile: file } });
    const job = await s.run();
    expect(job.state).toBe("done");
    // (the list is written a moment after the job is done, later on a busy PC: wait for the file, not for a time)
    const text = await vi.waitFor(async () => {
      const saved = await readFile(file, "utf8");
      expect(saved).toContain("A Film (2020)");
      expect(saved).toMatch(/"state":\s*"done"/);
      return saved;
    }, { timeout: 10_000, interval: 25 });
    for (const word of ["films.example", "cdn.example", "watch/7", "master.m3u8", "Referer"]) expect(text).not.toContain(word);
    // a restart: the job is in the history, its page is not; sending it again says there is nothing to send
    const later = new JobManager({ deps: fakeDeps().deps, settings: () => s.settings, workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", persistFile: file });
    await later.load();
    expect(later.get(job.id)?.input).toEqual({ kind: "page", title: "A Film (2020)" });
    const resent = later.create({ resendOf: job.id, confirmPaid: true, approvedUsd: 1e9 });
    expect(resent.state).toBe("error");
    expect(resent.error?.code).toBe("noSource");
  });
});
