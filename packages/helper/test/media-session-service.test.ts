import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LiveStreamError } from "../src/errors.js";
import { type Job, freshSteps } from "../src/jobs.js";
import { MediaSessionService, type OverlayVideo, matchedTitle, pageKind } from "../src/media-session-service.js";
import { defaultSettings } from "../src/settings.js";
import type { TitleRequest, TitleResponse } from "../src/title-search.js";

const SRT = "1\n00:00:01,000 --> 00:00:02,000\nЗдравей\n\n2\n00:00:03,000 --> 00:00:04,000\nСвят\n";
const video: OverlayVideo = { key: "chrome|a film|360", rawTitle: "A Film (2020) - Some Site", guesses: [{ title: "A Film", year: 2020 }], durationSec: 3600 };
const homes: string[] = [];

afterEach(async () => {
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true });
});

interface Setup {
  route?: string;
  estimate?: number;
  precheckThrows?: boolean | (() => Error);
  search?: (r: TitleRequest) => Partial<TitleResponse>;
  /** how each created job ends: done (with the file), or an error code with the job's own estimate */
  jobEnds?: (n: number) => { state: "done" } | { state: "error"; code: string; estimateUsd?: number };
}

async function setup(o: Setup = {}) {
  const home = await mkdtemp(join(tmpdir(), "subtitly-overlay-"));
  homes.push(home);
  const srt = join(home, "out.bg.srt");
  await writeFile(srt, SRT, "utf8");
  const created: Array<Record<string, unknown>> = [];
  const subs: Array<(j: Job) => void> = [];
  const searches: TitleRequest[] = [];
  const prechecks: string[] = [];
  const jobs = {
    precheck: async (r: { url?: string }) => {
      prechecks.push(r.url ?? "");
      if (o.precheckThrows) throw typeof o.precheckThrows === "function" ? o.precheckThrows() : new Error("Unsupported URL");
      return { route: (o.route ?? "transcribe") as "transcribe", estimateUsd: o.estimate ?? 0.12, title: "x" };
    },
    create: (r: Record<string, unknown>) => {
      created.push(r);
      const job = { id: `j${created.length}`, state: "running", createdAt: 1, source: r.source, input: { kind: r.url ? "url" : "cues", url: r.url, title: "x" }, lang: "bg", force: false, steps: freshSteps(), costUsd: 0, costKnown: true } as unknown as Job;
      const how = o.jobEnds?.(created.length) ?? { state: "done" };
      setTimeout(() => {
        const end = (how.state === "error" ? { ...job, state: "error", error: { code: how.code }, ...(how.estimateUsd !== undefined ? { estimateUsd: how.estimateUsd } : {}) } : { ...job, state: "done", output: { path: srt, cues: 2, besideVideo: false, onlineSource: undefined } }) as unknown as Job;
        for (const fn of subs) fn(end);
      }, 5);
      return job;
    },
    get: () => undefined,
    subscribe: (fn: (j: Job) => void) => {
      subs.push(fn);
      return () => subs.splice(subs.indexOf(fn), 1);
    },
  };
  const titleSearch = {
    find: async (r: TitleRequest) => {
      searches.push(r);
      return { outcome: "none", searchedAt: 1, lang: r.lang, query: { title: r.title, ...(r.year ? { year: r.year } : {}), kind: "movie" }, identity: {}, sources: [], candidates: [], ...(o.search?.(r) ?? {}) } as unknown as TitleResponse;
    },
  };
  const settings = { ...defaultSettings(), subtitleLang: "bg" };
  const svc = new MediaSessionService({ jobs: jobs as never, titleSearch, settings: () => settings, home });
  return { svc, created, searches, prechecks, home };
}

const chosen = (o: Record<string, unknown> = {}): Partial<TitleResponse> => ({
  identity: { title: "A Film", year: 2020 },
  chosen: { id: "s:1", lang: "bg", languageMeasured: true, needsTranslation: false, site: "SubSite", name: "A.Film.2020", timing: "uncertain", timingBasis: "none", timingUncertain: true, cues: [{ start: 1000, end: 2000, text: "Здравей" }], ...o } as TitleResponse["chosen"],
  candidates: [
    { id: "s:1", site: "SubSite", name: "A.Film.2020", fit: "film", needsTranslation: false, hearingImpaired: false, machineTranslated: false, state: "ready" },
    { id: "s:2", site: "OtherSite", name: "A.Film.2020.BluRay", fit: "film", needsTranslation: false, hearingImpaired: false, machineTranslated: false, state: "ready" },
    { id: "s:3", site: "SubSite", name: "A.Film.2020.WEB", fit: "film", needsTranslation: false, hearingImpaired: false, machineTranslated: false, state: "failed" },
  ] as TitleResponse["candidates"],
});

describe("subtitles for what's playing", () => {
  it("a match by title alone waits for the person: the matched title is shown, nothing shows before the yes", async () => {
    const { svc, searches, created } = await setup({ search: () => chosen() });
    const r = await svc.find(video);
    expect(r).toMatchObject({ state: "confirm", matched: "A Film (2020)", subs: { kind: "online", name: "SubSite", timing: "uncertain" } });
    expect(searches[0]).toMatchObject({ title: "A Film", year: 2020, lang: "bg", durationSec: 3600 });
    expect(created).toEqual([]);
    // not remembered before the yes
    expect(await svc.known(video.key)).toBeUndefined();
    expect(await svc.confirm(video)).toMatchObject({ state: "found", subs: { kind: "online" } });
    expect(await svc.known(video.key)).toMatchObject({ kind: "online" });
  });

  it("takes the page's own subtitles first when the address works with the link path (free, no question)", async () => {
    const { svc, created, searches } = await setup({ route: "existing" });
    const r = await svc.find({ ...video, url: "https://video.example/watch?v=1" });
    expect(r).toMatchObject({ state: "found", subs: { kind: "page", timing: "exact" } });
    expect(r.state === "found" && r.subs.cues.map((c) => c.text)).toEqual(["Здравей", "Свят"]);
    expect(created[0]).toMatchObject({ url: "https://video.example/watch?v=1", source: "overlay" });
    expect(created[0]?.confirmPaid).toBeUndefined();
    expect(searches).toEqual([]);
  });

  it("goes on with the title search when the link path cannot read the page", async () => {
    const { svc } = await setup({ precheckThrows: true, search: () => chosen() });
    expect((await svc.find({ ...video, url: "https://stream.example/film/1" })).state).toBe("confirm");
  });

  it("asks yt-dlp once about a kind of page it has no extractor for (2 to 3 seconds each time), and goes on asking about others", async () => {
    let says = "ERROR: No suitable extractor found for URL https://x.example/watch/tv/1/2/8";
    const { svc, prechecks } = await setup({ precheckThrows: () => new Error(says), search: () => chosen() });
    const at = (url: string, n: number): OverlayVideo => ({ ...video, key: `chrome|film ${n}|360`, url });
    await svc.find(at("https://x.example/watch/tv/1/2/8", 1));
    const steps: string[] = [];
    expect((await svc.find(at("https://x.example/watch/tv/62560/1/3", 2), (s) => steps.push(s))).state).toBe("confirm");
    expect(prechecks).toEqual(["https://x.example/watch/tv/1/2/8"]);
    expect(steps).toEqual(["search"]);
    // another kind of page of the same site may be one yt-dlp reads, and a failure of another kind says nothing for the next time
    says = "ERROR: unable to download webpage: timed out";
    await svc.find(at("https://x.example/news/5", 3));
    await svc.find(at("https://x.example/news/6", 4));
    expect(prechecks.slice(1)).toEqual(["https://x.example/news/5", "https://x.example/news/6"]);
  });

  it("a page's kind is its site and path without the names and numbers", () => {
    expect(pageKind("https://www.x.example/watch/tv/62560/2/8?t=1")).toBe("x.example/watch/tv/*/*/*");
    expect(pageKind("https://x.example/watch/mr-robot-season-2")).toBe("x.example/watch/*");
    expect(pageKind("https://x.example/")).toBe("x.example");
  });

  it("never searches the subtitle sites by title on a video platform page", async () => {
    // the address is unknown (a browser whose address bar cannot be read): say so plainly
    const a = await setup({ search: () => chosen() });
    expect(await a.svc.find({ ...video, platform: "YouTube" })).toEqual({ state: "platform" });
    expect(a.searches).toEqual([]);
    // the address is known: only the link path (page captions, or its price)
    const b = await setup({ route: "existing", search: () => chosen() });
    expect((await b.svc.find({ ...video, platform: "YouTube", url: "https://www.youtube.com/watch?v=x" })).state).toBe("found");
    const c = await setup({ route: "translate", estimate: 0.02, search: () => chosen() });
    expect((await c.svc.find({ ...video, platform: "YouTube", url: "https://www.youtube.com/watch?v=x" })).state).toBe("paid");
    const d = await setup({ precheckThrows: true, search: () => chosen() });
    expect(await d.svc.find({ ...video, platform: "YouTube", url: "https://www.youtube.com/watch?v=x" })).toEqual({ state: "none" });
    expect([...b.searches, ...c.searches, ...d.searches]).toEqual([]);
  });

  it("No: the match is dropped, not offered again; other files the search saw can be picked (and are then shown)", async () => {
    const { svc, searches } = await setup({ search: (r) => (r.pick?.[0] === "s:2" ? { ...chosen({ id: "s:2", site: "OtherSite" }) } : chosen()) });
    await svc.find(video);
    await svc.reject(video);
    const alts = svc.alternatives(video);
    expect(alts.map((a) => a.id)).toEqual(["s:2"]); // not the rejected one, not the one that failed
    const picked = await svc.pick(video, "s:2");
    expect(picked).toMatchObject({ state: "found", subs: { name: "OtherSite" } });
    expect(searches.at(-1)?.pick).toEqual(["s:2"]);
    expect(await svc.known(video.key)).toMatchObject({ name: "OtherSite" });
    // a later search does not bring the rejected file back
    await svc.forget(video.key);
    expect((await svc.find(video)).state).toBe("none");
  });

  it("never pays on its own: a paid way comes back with its price, and the job carries the price the person saw", async () => {
    const { svc, created } = await setup({ route: "transcribe", estimate: 0.12 });
    const r = await svc.find({ ...video, url: "https://video.example/watch?v=2" });
    expect(r).toEqual({ state: "paid", option: { route: "transcribe", estimateUsd: 0.12, estimateEur: expect.any(Number), maxUsd: expect.closeTo(0.18, 6), maxEur: expect.any(Number) } });
    expect(created).toEqual([]);
    const made = await svc.makePaid(video);
    expect(made).toMatchObject({ state: "found", subs: { kind: "made" } });
    expect(created).toEqual([expect.objectContaining({ url: "https://video.example/watch?v=2", confirmPaid: true, approvedUsd: expect.closeTo(0.18, 6), source: "overlay" })]);
  });

  it("a step dearer than the approved price is asked again with the new price (nothing paid), then runs with it", async () => {
    const { svc, created } = await setup({ route: "transcribe", estimate: 0.12, jobEnds: (n) => (n === 1 ? { state: "error", code: "confirmPaid", estimateUsd: 0.2 } : { state: "done" }) });
    await svc.find({ ...video, url: "https://video.example/watch?v=3" });
    const again = await svc.makePaid(video);
    expect(again).toMatchObject({ state: "paid", option: { route: "transcribe", estimateUsd: 0.2 } });
    const made = await svc.makePaid(video);
    expect(made.state).toBe("found");
    // each yes is for the most the price shown can come to ("about X, at most 1.5 X")
    expect(created.map((c) => Math.round((c.approvedUsd as number) * 1000) / 1000)).toEqual([0.18, 0.3]);
  });

  it("offers to translate subtitles found in another language, priced first, naming the matched title", async () => {
    const { svc, created } = await setup({ search: () => chosen({ lang: "en", needsTranslation: true }) });
    const r = await svc.find(video);
    expect(r.state).toBe("paid");
    expect(r.state === "paid" && r.option).toMatchObject({ route: "translate", matched: "A Film (2020)", fromLang: "en" });
    expect(r.state === "paid" && r.option.estimateUsd).toBeGreaterThan(0);
    expect(created).toEqual([]);
    await svc.makePaid(video);
    expect(created[0]).toMatchObject({ sourceLang: "en", confirmPaid: true, source: "overlay", approvedUsd: r.state === "paid" ? r.option.maxUsd : -1 });
  });

  it("says none when nothing is found and no paid way exists", async () => {
    const { svc } = await setup();
    expect(await svc.find(video)).toEqual({ state: "none" });
    expect(await svc.makePaid(video)).toEqual({ state: "none" });
  });

  it("reuses what the person confirmed for the same video (no second search)", async () => {
    const { svc, searches } = await setup({ search: () => chosen() });
    await svc.find(video);
    await svc.confirm(video);
    const again = await svc.find(video);
    expect(again.state).toBe("found");
    expect(searches).toHaveLength(1);
  });

  it("remembers offers and nudges per video, on disk", async () => {
    const { svc, home } = await setup();
    expect(await svc.mayAsk(video.key)).toBe(true);
    await svc.markAnswered(video.key);
    await svc.setOffset(video.key, -1500);
    const fresh = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home });
    expect(await fresh.mayAsk(video.key)).toBe(false);
    expect(await fresh.offset(video.key)).toBe(-1500);
    expect(await fresh.offset("other")).toBe(0);
  });

  it("a question nobody answered may be asked again, three times at most; an answer is final", async () => {
    const { svc, home } = await setup();
    await svc.markIgnored(video.key);
    expect(await svc.mayAsk(video.key)).toBe(true);
    await svc.markIgnored(video.key);
    // kept on disk, and only for this video
    const fresh = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home });
    expect(await fresh.mayAsk(video.key)).toBe(true);
    await fresh.markIgnored(video.key);
    expect(await fresh.mayAsk(video.key)).toBe(false);
    expect(await fresh.mayAsk("firefox|another film|720")).toBe(true);
    // answered once: ignoring it later does not bring the question back
    await fresh.markAnswered("firefox|another film|720");
    await fresh.markIgnored("firefox|another film|720");
    expect(await fresh.mayAsk("firefox|another film|720")).toBe(false);
  });

  it("the list of 0.2.6 (every video the card was ever shown for) is dropped: those videos may be asked about again", async () => {
    const { svc, home } = await setup();
    await svc.setOffset(video.key, 500); // makes the folder and the salt
    const old = join(home, "overlay", "offered.json");
    await writeFile(old, JSON.stringify(["0123456789abcdef0123456789abcdef"]));
    expect(await svc.mayAsk(video.key)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("shows a subtitle file the person picked", async () => {
    const { svc, home } = await setup();
    const f = join(home, "mine.srt");
    await writeFile(f, SRT, "utf8");
    expect(await svc.useFile(video, f)).toMatchObject({ state: "found", subs: { kind: "file", name: "mine.srt" } });
  });

  it("names the matched title with its year, or season and episode", () => {
    expect(matchedTitle({ identity: { title: "Interstellar", year: 2014 }, query: { title: "interstellar", kind: "movie" } }, "x")).toBe("Interstellar (2014)");
    expect(matchedTitle({ identity: {}, query: { title: "Mr. Robot", season: 2, episode: 8, kind: "episode" } }, "x")).toBe("Mr. Robot S2E8");
    expect(matchedTitle({ identity: {}, query: { title: "", kind: "movie" } }, "Some.File.Name")).toBe("Some.File.Name");
  });

  it("the Home panel goes to the app's overlay when one is attached", async () => {
    const { svc } = await setup();
    expect(svc.panelStatus()).toEqual({ supported: false });
    const calls: string[] = [];
    svc.attachPanel({ status: () => ({ supported: true, state: "nothing" }), action: (n) => void calls.push(n) });
    expect(await svc.panelAction("get")).toEqual({ supported: true, state: "nothing" });
    expect(calls).toEqual(["get"]);
  });
});

describe("from the sound: one click away wherever the person could end up without subtitles", () => {
  const PAGE = "https://films.example/watch/7";
  const watched: OverlayVideo = { ...video, url: PAGE, durationSec: 5400 };

  /** A job engine whose jobs the test ends by hand, and that says what a page job was asked to do. */
  async function engine(o: { reader?: boolean; block?: { code: "noKey" } | { code: "cap"; capUsd: number; spentUsd: number }; precheck?: () => unknown; pageLength?: (url: string) => Promise<number> } = {}) {
    const home = await mkdtemp(join(tmpdir(), "subtitly-overlay-"));
    homes.push(home);
    const created: Array<Record<string, unknown>> = [];
    const cancelled: string[] = [];
    const subs: Array<(j: Job) => void> = [];
    const emit = (j: Partial<Job>): void => {
      const job = { id: `j${created.length}`, state: "running", createdAt: 1, source: "overlay", input: { kind: "page", title: "x" }, lang: "bg", force: false, steps: freshSteps(), costUsd: 0, costKnown: true, ...j } as unknown as Job;
      for (const fn of [...subs]) fn(job);
    };
    const jobs = {
      precheck: async () => {
        if (o.precheck) return o.precheck();
        throw Object.assign(new Error("Unsupported URL"), { name: "YtdlpError" });
      },
      create: (r: Record<string, unknown>) => {
        created.push(r);
        return { id: `j${created.length}`, state: "running", steps: freshSteps(), input: { kind: "page", title: "x" }, lang: "bg" } as unknown as Job;
      },
      get: () => undefined,
      subscribe: (fn: (j: Job) => void) => {
        subs.push(fn);
        return () => subs.splice(subs.indexOf(fn), 1);
      },
      cancel: (id: string) => {
        cancelled.push(id);
        return true;
      },
      canReadPages: () => o.reader !== false,
      paidBlock: async () => o.block,
      ...(o.pageLength ? { pageLength: o.pageLength } : {}),
    };
    const settings = { ...defaultSettings(), subtitleLang: "bg" };
    const svc = new MediaSessionService({ jobs: jobs as never, settings: () => settings, home });
    const file = async (name: string, text: string): Promise<string> => {
      const p = join(home, name);
      await writeFile(p, text, "utf8");
      return p;
    };
    return { svc, created, cancelled, emit, file, home };
  }

  it("the price comes from the length the player reports, before any page is opened: about X, at most 1.5 x X", async () => {
    const { svc, created } = await engine();
    expect(await svc.find(watched)).toEqual({ state: "none" });
    const offer = await svc.sound(watched);
    expect(offer.state).toBe("ready");
    if (offer.state !== "ready") return;
    expect(offer.option.route).toBe("transcribe");
    // an hour and a half of listening and translating: cents, not euros
    expect(offer.option.estimateUsd).toBeGreaterThan(0.1);
    expect(offer.option.estimateUsd).toBeLessThan(1);
    expect(offer.option.maxUsd).toBeCloseTo(offer.option.estimateUsd * 1.5, 6);
    expect(offer.option.maxEur).toBeGreaterThan(offer.option.estimateEur);
    expect(created).toEqual([]);
  });

  it("says why there is no sound: no address, no length, too long, a video site, no page reader, a live video", async () => {
    const { svc } = await engine();
    expect(await svc.sound({ ...watched, url: undefined })).toEqual({ state: "no", why: "noAddress" });
    expect(await svc.sound({ ...watched, url: "ftp://files.example/film" })).toEqual({ state: "no", why: "noAddress" });
    expect(await svc.sound({ ...watched, durationSec: undefined })).toEqual({ state: "no", why: "noLength" });
    expect(await svc.sound({ ...watched, durationSec: 7 * 3600 })).toEqual({ state: "no", why: "tooLong" });
    expect(await svc.sound({ ...watched, platform: "YouTube" })).toEqual({ state: "no", why: "platform" });
    expect(await (await engine({ reader: false })).svc.sound(watched)).toEqual({ state: "no", why: "unavailable" });
    const live = await engine({ precheck: () => { throw Object.assign(new Error("live"), { name: "LiveStreamError" }); } });
    await live.svc.find(watched);
    expect(await live.svc.sound(watched)).toEqual({ state: "no", why: "live" });
  });

  it("a player that does not say how long the video is: one free look at the page, then the price, then the click", async () => {
    const looked: string[] = [];
    const e = await engine({ pageLength: async (url) => (looked.push(url), 5400) });
    const silent: OverlayVideo = { ...watched, durationSec: undefined };
    expect(await e.svc.sound(silent)).toEqual({ state: "measure" });
    // a click on a price that was never shown starts nothing
    expect(await e.svc.makeSound(silent)).toEqual({ state: "none" });
    expect(e.created).toEqual([]);
    expect(await e.svc.measureSound(silent)).toEqual({ state: "none" });
    expect(looked).toEqual([PAGE]);
    const offer = await e.svc.sound(silent);
    expect(offer.state).toBe("ready");
    void e.svc.makeSound(silent, undefined, 2820);
    await new Promise((r) => setTimeout(r, 10));
    // the job gets the length the page said (only a stream that long is listened to) and where the person is
    expect(e.created[0]).toMatchObject({ url: PAGE, pageSound: { durationSec: 5400, positionSec: 2820 }, confirmPaid: true });
    if (offer.state === "ready") expect(e.created[0]?.approvedUsd).toBe(offer.option.maxUsd);
  });

  it("the page cannot say it either: the reason, in the error's own words, and no price", async () => {
    const e = await engine({ pageLength: async () => { throw new LiveStreamError(); } });
    const silent: OverlayVideo = { ...watched, durationSec: undefined };
    expect(await e.svc.measureSound(silent)).toEqual({ state: "failed", failure: { code: "liveStream", fix: "none" } });
    expect(await e.svc.sound(silent)).toEqual({ state: "no", why: "live" });
  });

  it("an address that is only a guess (the tab in front is not titled after the video) is used only where the length proves it", async () => {
    const guess: OverlayVideo = { ...watched, urlGuess: true };
    // the link path reads the page in front and finds another video there: what plays is in a tab behind
    const other = await engine({ precheck: () => ({ route: "existing", estimateUsd: 0, durationSec: 212, title: "Another video" }) });
    expect(await other.svc.find(guess)).toEqual({ state: "none" });
    expect(other.created).toEqual([]);
    expect(await other.svc.sound(guess)).toEqual({ state: "no", why: "noAddress" });
    // the same page, as long as what plays: it is the video, under another name
    const same = await engine({ precheck: () => ({ route: "transcribe", estimateUsd: 0.4, durationSec: 5398, title: "Episode 5" }) });
    expect(await same.svc.find(guess)).toMatchObject({ state: "paid" });
    expect(await same.svc.sound(guess)).toMatchObject({ state: "ready" });
    // a page the link path cannot read: the page reader takes only a stream as long as what plays, so a length is needed
    const reader = await engine({ pageLength: async () => 5400 });
    expect(await reader.svc.sound(guess)).toMatchObject({ state: "ready" });
    expect(await reader.svc.sound({ ...guess, durationSec: undefined })).toEqual({ state: "no", why: "noAddress" });
  });

  it("says what stops it before the click: no OpenRouter key, or the monthly limit with what is left", async () => {
    const noKey = await engine({ block: { code: "noKey" } });
    expect(await noKey.svc.sound(watched)).toMatchObject({ state: "blocked", block: "noKey" });
    const cap = await engine({ block: { code: "cap", capUsd: 1.1628, spentUsd: 0.93 } });
    const offer = await cap.svc.sound(watched);
    expect(offer).toMatchObject({ state: "blocked", block: "cap", capEur: 1, leftEur: 0.2 });
    // a click all the same (the Home page, a card that was still up): nothing starts, the reason comes back
    expect(await cap.svc.makeSound(watched)).toEqual({ state: "failed", failure: { code: "cap", fix: "settings", capEur: 1, leftEur: 0.2 } });
    expect(cap.created).toEqual([]);
  });

  it("the click on the price starts a page job with the yes for the most it can cost; the result is remembered for the video", async () => {
    const e = await engine();
    const offer = await e.svc.sound(watched);
    const seen: Array<{ percent: number; step?: string; detail?: string; partial?: number }> = [];
    const made = e.svc.makeSound(watched, (p) => seen.push({ percent: p.percent, ...(p.step ? { step: p.step } : {}), ...(p.detail ? { detail: p.detail.key } : {}), ...(p.partial ? { partial: p.partial.subs.cues.length } : {}) }));
    await new Promise((r) => setTimeout(r, 10));
    expect(e.created).toHaveLength(1);
    expect(e.created[0]).toMatchObject({ url: PAGE, pageSound: { durationSec: 5400 }, title: video.rawTitle, lang: "bg", source: "overlay", confirmPaid: true });
    expect(e.created[0]?.approvedUsd).toBeCloseTo(offer.state === "ready" ? offer.option.maxUsd : -1, 6);
    // how far it is: the step and its detail, as the job reports them
    const steps = freshSteps();
    steps[0] = { id: "find", state: "active", detail: { key: "detail.pageOpen" } };
    e.emit({ steps });
    steps[0] = { id: "find", state: "done" };
    steps[2] = { id: "read", state: "active", detail: { key: "detail.streamAudio" } };
    e.emit({ steps });
    // the first minutes are saved while the rest is being heard: handed over at once
    const partial = await e.file("first.bg.srt", SRT);
    e.emit({ steps, partial: { path: partial, cues: 2, untilMs: 300_000, besideVideo: false, at: 5 } });
    await new Promise((r) => setTimeout(r, 30));
    const out = await e.file("out.bg.srt", `${SRT}\n3\n00:10:00,000 --> 00:10:02,000\nКрай\n`);
    e.emit({ state: "done", output: { path: out, cues: 3, besideVideo: false } });
    const r = await made;
    expect(r.state).toBe("found");
    if (r.state === "found") expect(r.subs).toMatchObject({ kind: "made", timing: "exact", lang: "bg" });
    expect(seen.find((s) => s.step === "find")?.detail).toBe("detail.pageOpen");
    expect(seen.find((s) => s.step === "read")?.detail).toBe("detail.streamAudio");
    expect(seen.filter((s) => s.partial)).toEqual([expect.objectContaining({ partial: 2 })]);
    // the same video later: shown at once, nothing started
    expect((await e.svc.known(video.key))?.cues).toHaveLength(3);
    expect(await e.svc.find(watched)).toMatchObject({ state: "found" });
    expect(e.created).toHaveLength(1);
  });

  it("a job that fails comes back with the error's own code and what helps, never as a bare 'could not'", async () => {
    for (const [error, failure] of [
      [{ code: "pageDrm", fix: "none" }, { code: "pageDrm", fix: "none" }],
      [{ code: "pageBlocked", fix: "none" }, { code: "pageBlocked", fix: "none" }],
      [{ code: "cap", fix: "settings", capUsd: 1.1628, spentUsd: 1.0 }, { code: "cap", fix: "settings", capEur: 1, leftEur: 0.14 }],
      [{ code: "noCredit", fix: "credit" }, { code: "noCredit", fix: "credit" }],
    ] as const) {
      const e = await engine();
      const made = e.svc.makeSound(watched);
      await new Promise((r) => setTimeout(r, 10));
      e.emit({ state: "error", error: error as never });
      expect(await made).toEqual({ state: "failed", failure });
      // nothing is remembered for the video: the next search starts clean
      expect(await e.svc.known(video.key)).toBeUndefined();
    }
  });

  it("Stop ends the job that runs for the video", async () => {
    const e = await engine();
    const made = e.svc.makeSound(watched);
    await new Promise((r) => setTimeout(r, 10));
    e.svc.stopPaid(watched);
    expect(e.cancelled).toEqual(["j1"]);
    e.emit({ state: "cancelled" });
    expect(await made).toEqual({ state: "none" });
    // nothing runs any more: a second Stop does nothing
    e.svc.stopPaid(watched);
    expect(e.cancelled).toEqual(["j1"]);
  });

  it("the app is quit while it makes subtitles: after the next start the card asks about that video again (issue 4)", async () => {
    const e = await engine();
    await e.svc.markAnswered(watched.key);
    void e.svc.makeSound(watched);
    await new Promise((r) => setTimeout(r, 60));
    e.svc.appQuits();
    e.emit({ state: "cancelled" });
    await new Promise((r) => setTimeout(r, 30));
    const settings = { ...defaultSettings(), subtitleLang: "bg" };
    const start = () => new MediaSessionService({ jobs: {} as never, settings: () => settings, home: e.home });
    expect(await start().mayAsk(watched.key)).toBe(true);
    // the list was taken over, not forgotten: it holds for the start after that too, and an answer is an answer again
    const third = start();
    expect(await third.mayAsk(watched.key)).toBe(true);
    await third.markAnswered(watched.key);
    expect(await start().mayAsk(watched.key)).toBe(false);
  });

  it("a job that ended by itself, or by Stop, leaves the answer as it is", async () => {
    for (const state of ["cancelled", "error"] as const) {
      const e = await engine();
      await e.svc.markAnswered(watched.key);
      const made = e.svc.makeSound(watched);
      await new Promise((r) => setTimeout(r, 30));
      e.emit({ state });
      await made;
      const settings = { ...defaultSettings(), subtitleLang: "bg" };
      expect(await new MediaSessionService({ jobs: {} as never, settings: () => settings, home: e.home }).mayAsk(watched.key), state).toBe(false);
    }
  });

  it("a page the link path reads keeps the link path's own way to its sound (yt-dlp), with its price", async () => {
    const e = await engine({ precheck: () => ({ route: "transcribe", estimateUsd: 0.2, title: "x" }) });
    const found = await e.svc.find({ ...watched, platform: "YouTube" });
    expect(found).toMatchObject({ state: "paid", option: { route: "transcribe", estimateUsd: 0.2 } });
    const offer = await e.svc.sound({ ...watched, platform: "YouTube" });
    expect(offer).toMatchObject({ state: "ready", option: { estimateUsd: 0.2 } });
    void e.svc.makeSound({ ...watched, platform: "YouTube" });
    await new Promise((r) => setTimeout(r, 10));
    expect(e.created[0]).toMatchObject({ url: PAGE, confirmPaid: true });
    expect(e.created[0]?.pageSound).toBeUndefined();
  });
});
