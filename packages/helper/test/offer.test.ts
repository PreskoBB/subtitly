import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Job, type JobManager, freshSteps } from "../src/jobs.js";
import { OfferManager } from "../src/offer.js";
import { defaultSettings } from "../src/settings.js";

const film = "file:///F:/Films/%D0%A4%D0%B8%D0%BB%D0%BC%20%D0%BE%D0%BD%D0%B5.mp4"; // F:\Films\Филм оне.mp4

function setup(o: { route?: string; jobs?: Job[]; vlcOffer?: boolean; clock?: { t: number }; home?: string } = {}) {
  const clock = o.clock ?? { t: 1_000_000 };
  const shown: Array<{ id: string; title: string; hint?: unknown }> = [];
  const hidden: string[] = [];
  const created: Job[] = [];
  const jobs = {
    list: () => [...(o.jobs ?? []), ...created],
    precheck: async (r: { path?: string }) => ({ route: o.route ?? "transcribe", title: "Филм оне", estimateUsd: 0.1, durationSec: 100, path: r.path }),
    create: (r: { path?: string; uri?: string; source?: string }) => {
      const job = { id: `j${created.length + 1}`, state: "running", createdAt: clock.t, source: r.source ?? "api", input: { kind: "file", path: r.path, title: "x" }, lang: "bg", force: false, steps: freshSteps(), costUsd: 0, costKnown: true, ...(r.uri ? { videoUri: r.uri } : {}) } as unknown as Job;
      created.push(job);
      return job;
    },
    get: (id: string) => [...(o.jobs ?? []), ...created].find((j) => j.id === id),
  } as unknown as JobManager;
  const mgr = new OfferManager({
    jobs,
    settings: () => ({ ...defaultSettings(), subtitleLang: "bg", vlcOffer: o.vlcOffer ?? true }),
    desktop: { showOffer: (x) => void shown.push(x), hideOffer: (id) => void hidden.push(id) },
    ...(o.home ? { home: o.home } : {}),
    now: () => clock.t,
    fileExists: async () => true,
  });
  return { mgr, shown, hidden, created, clock };
}

describe("the Need-subtitles bubble: when it appears", () => {
  it("a film with no subtitles in the person's language: shown, with the film's name and VLC's window when it is known", async () => {
    const { mgr, shown } = setup();
    const r = await mgr.offer({ uri: film, hint: { x: 10, y: 20, w: 800, h: 600 } });
    expect(r).toMatchObject({ shown: true });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ title: "Филм оне", hint: { x: 10, y: 20, w: 800, h: 600 } });
  });

  for (const [route, why] of [
    ["existing", "has-subtitles"],
    ["cached", "has-subtitles"],
  ] as const) {
    it(`never when the film already has them (${route})`, async () => {
      const { mgr, shown } = setup({ route });
      expect(await mgr.offer({ uri: film })).toEqual({ shown: false, reason: why });
      expect(shown).toHaveLength(0);
    });
  }

  it("never when the setting is off, when the address is not a file, or when no desktop can show it", async () => {
    expect(await setup({ vlcOffer: false }).mgr.offer({ uri: film })).toEqual({ shown: false, reason: "off" });
    expect(await setup().mgr.offer({ uri: "http://example.com/a.mp4" })).toEqual({ shown: false, reason: "not-a-file" });
    expect(await setup().mgr.offer({})).toEqual({ shown: false, reason: "not-a-file" });
    // a song is no film
    expect(await setup().mgr.offer({ uri: "file:///F:/Music/Song.mp3" })).toEqual({ shown: false, reason: "not-a-video" });
    const bare = new OfferManager({ jobs: {} as JobManager, settings: () => defaultSettings(), desktop: {} });
    expect(await bare.offer({ uri: film })).toEqual({ shown: false, reason: "unsupported" });
  });

  it("never when a job for the film is running or finished (VLC has the subtitles already or will have them)", async () => {
    const job = { id: "old", state: "done", source: "shell", input: { kind: "file", path: "F:\\Films\\Филм оне.mp4", title: "x" }, createdAt: 1, steps: freshSteps() } as unknown as Job;
    const { mgr } = setup({ jobs: [job] });
    expect(await mgr.offer({ uri: film })).toEqual({ shown: false, reason: "has-job" });
  });

  it("at most once for each film, also after the bubble went away, and also after the app restarted", async () => {
    const home = await mkdtemp(join(tmpdir(), "subtitly-offer-"));
    try {
      const a = setup({ home });
      expect(await a.mgr.offer({ uri: film })).toMatchObject({ shown: true });
      const id = a.shown[0]!.id;
      a.mgr.dismiss(id);
      expect(await a.mgr.offer({ uri: film })).toEqual({ shown: false, reason: "already-offered" });
      // a new app process reads the list of films it has already asked about
      const b = setup({ home });
      expect(await b.mgr.offer({ uri: film })).toEqual({ shown: false, reason: "already-offered" });
      // the same film with different spelling of the address (case, percent escapes) is the same film
      expect(await b.mgr.offer({ uri: film.toLowerCase().replace(/%d0%a4/, "%D0%A4") })).toMatchObject({ shown: false });
      // another film is offered
      expect(await b.mgr.offer({ uri: "file:///F:/Films/Other.mp4" })).toMatchObject({ shown: true });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("the Need-subtitles bubble: what happens after", () => {
  it("a click starts the VLC job for that file; the bubble follows it to Done; a stale offer fades by itself", async () => {
    const { mgr, shown, created, clock } = setup();
    await mgr.offer({ uri: film });
    const id = shown[0]!.id;
    expect(mgr.view(id)).toMatchObject({ state: "asking", percent: 0 });
    const v = mgr.accept(id)!;
    expect(v.state).toBe("working");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ source: "vlc", input: { path: "F:\\Films\\Филм оне.mp4" }, videoUri: film });
    // a second click does not start a second job
    mgr.accept(id);
    expect(created).toHaveLength(1);
    // the job finishes: Done
    (created[0] as { state: string }).state = "done";
    expect(mgr.view(id)).toMatchObject({ state: "done", percent: 100 });

    // an offer nobody answered is gone after a while
    const other = setup();
    await other.mgr.offer({ uri: "file:///F:/Films/Ignored.mp4" });
    const oid = other.shown[0]!.id;
    other.clock.t += 20_000;
    expect(other.mgr.view(oid)?.state).toBe("gone");
    expect(other.hidden).toContain(oid);
    expect(clock.t).toBeGreaterThan(0);
  });

  it("a job that needs the person's OK (a paid step) is said so in the bubble; a failed job shows as failed", async () => {
    const { mgr, shown, created } = setup();
    await mgr.offer({ uri: film });
    const id = shown[0]!.id;
    mgr.accept(id);
    Object.assign(created[0] as object, { state: "error", error: { code: "confirmPaid", fix: "confirm" } });
    expect(mgr.view(id)).toMatchObject({ state: "failed", needsOk: true });
    const second = setup();
    await second.mgr.offer({ uri: film });
    second.mgr.accept(second.shown[0]!.id);
    Object.assign(second.created[0] as object, { state: "error", error: { code: "network", fix: "retry" } });
    expect(second.mgr.view(second.shown[0]!.id)).toMatchObject({ state: "failed", needsOk: false });
  });
});
