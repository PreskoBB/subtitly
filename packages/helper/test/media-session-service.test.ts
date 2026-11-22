import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Job, freshSteps } from "../src/jobs.js";
import { MediaSessionService, type OverlayVideo, matchedTitle } from "../src/media-session-service.js";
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
  precheckThrows?: boolean;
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
  const jobs = {
    precheck: async () => {
      if (o.precheckThrows) throw new Error("Unsupported URL");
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
  return { svc, created, searches, home };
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
    expect(await svc.wasOffered(video.key)).toBe(false);
    await svc.markOffered(video.key);
    await svc.setOffset(video.key, -1500);
    const fresh = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home });
    expect(await fresh.wasOffered(video.key)).toBe(true);
    expect(await fresh.offset(video.key)).toBe(-1500);
    expect(await fresh.offset("other")).toBe(0);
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
