/**
 * "From the sound" for a video that plays in any browser, in the real Electron app (hidden: SUBTITLY_TEST=1, nothing is
 * ever shown). The test hands in what Windows would report about a playing browser tab (the media session: title,
 * length, position) and the tab's address; from there on everything is real: the card, the click on the priced offer,
 * the app's own hidden page window that opens the page (page-reader.ts), the checked proxy, the stream picked by its
 * length, ffmpeg on the local relay, the saved subtitles over the video on the session's clock. Only the speech model
 * is a stand-in (a local answer instead of OpenRouter: nothing is paid, and the test counts every call).
 * The pages come from a local test site (sound-site.ts) that plays one short "film" in every way real pages do.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { type ElectronApplication, _electron } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";
import { FILM_SEC, type SoundSite, startSoundSite } from "./sound-site.js";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = process.env.SUBTITLY_TEST_APP_DIR || join(here, "..");
const ffmpeg = join(here, "..", "bin", "ffmpeg", process.platform === "win32" ? "win32" : "linux", "bin", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
const notLaunchable = process.platform === "win32" ? launchProblem(appDir) : undefined;
if (notLaunchable) console.warn(`page-sound-electron: skipped, Electron not launched: ${notLaunchable}`);
if (!existsSync(ffmpeg)) console.warn(`page-sound-electron: skipped, the app's ffmpeg is not at ${ffmpeg} (node packages/app/scripts/fetch-ffmpeg.mjs)`);
/** One reading may take this long in this run (the app's own limit is a minute). */
const READ_LIMIT_MS = 14_000;
const FIREFOX = "308046B0AF4A39CB";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The free ways start yt-dlp first (issue 5): seconds on a fast PC, more than ten on a busy one or a GitHub runner. */
const FREE_WAYS_MS = 40_000;

describe.runIf(process.platform === "win32" && !notLaunchable && existsSync(ffmpeg))("the sound of a page a browser plays (hidden app, real page window)", () => {
  let dir: string;
  let app: ElectronApplication;
  let site: SoundSite;
  let videos = 0;
  const main = <T>(code: string): Promise<T> => app.evaluate((_e, c) => (0, eval)(c), code) as Promise<T>;
  const ov = <T>(expr: string): Promise<T> => main<T>(`(async () => { const o = globalThis.__subtitlyOverlay; return ${expr}; })()`);
  type Debug = { following: { phase: string; cues: number; partialUntil: number; failure: string; sound: string; percent: number } | null; surface: { visible: boolean } | null; card: { visible: boolean; state: string } | null };
  const debug = () => ov<Debug>("o.control.debug()");
  const cardText = () => ov<string>("o.card() ? o.card().evaluate('document.body.innerText') : ''");
  const cardState = () => ov<string>("o.card() ? o.card().evaluate('window.subtitly.state()') : ''");
  type Status = { state: string; sound?: { state: string; price?: string; max?: string; why?: string; block?: string; cap?: string; left?: string }; work?: { percent: number; step: string; minutes?: number }; failure?: { code: string; fix: string }; lines?: number; canAsk: boolean };
  const status = () => main<Status>("globalThis.__subtitly.handle.mediaSessions.panelStatus()");
  const paid = () => main<{ asr: number; chat: number; blocked: string[] }>("globalThis.__fakeOpenRouter");
  const stats = () => main<{ opened: boolean; closed: boolean; ms: number; popupsRefused: number; downloadsRefused: number; permissionsRefused: number; navigationsStopped: number; localRefused: number; clicks: number; streams: number; endedBy: string } | undefined>("globalThis.__subtitly.pageReader().stats()");
  /** How many windows the page reader has open right now (its own session's): none, except while it reads. */
  const readerWindows = () => app.evaluate(({ BrowserWindow, session }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.webContents.session === session.fromPartition("subtitly-page-reader")).length);
  const tray = () => ov<{ label: string }[]>("o.menuItems((k) => k).map((i) => ({ label: i.label }))");
  const shown = () => ov<string[]>("o.surface() ? o.surface().evaluate('window.subtitly.shown()') : []");
  async function until(what: () => Promise<boolean>, ms = 8000, step = 150): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) if (await what()) return true;
    return what();
  }

  /** A browser starts to play a video: what Windows reports, and (after the click) the tab's address. */
  async function play(address: string | undefined, o: { endMs?: number; title?: string; pos?: number } = {}): Promise<string> {
    videos += 1;
    const title = o.title ?? `Test Film ${videos} (2020) - Some Site`;
    await ov(`o.setAddress(${JSON.stringify(address ?? null)} || undefined)`);
    const now = Date.now();
    await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: now, current: FIREFOX, sessions: [{ app: FIREFOX, title, artist: "", album: "", status: "playing", rate: 1, pos: o.pos ?? 0, end: o.endMs ?? FILM_SEC * 1000, upd: now, recv: now }] })})`);
    return title;
  }
  /** The person clicks "Need subtitles?" and the free ways come up empty: the card that offers the sound. */
  async function ask(address: string | undefined, o: { endMs?: number } = {}): Promise<void> {
    await play(address, o);
    expect(await until(async () => (await debug()).following?.phase === "asking", 8000)).toBe(true);
    await ov("o.onCardCommand('accept')");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
  }
  /** From "video starts" to the end of the paid job: the phase it ends in, and what was paid for. */
  async function fromTheSound(page: string, o: { endMs?: number } = {}): Promise<{ phase: string; failure: string; cues: number; asr: number; text: string }> {
    const before = (await paid()).asr;
    await ask(site.page(page), o);
    expect((await status()).sound?.state).toBe("ready");
    await ov("o.onCardCommand('sound')");
    await until(async () => ["on", "failed", "none"].includes((await debug()).following?.phase ?? ""), READ_LIMIT_MS * 2 + 30_000, 250);
    const d = await debug();
    return { phase: d.following?.phase ?? "", failure: d.following?.failure ?? "", cues: d.following?.cues ?? 0, asr: (await paid()).asr - before, text: await cardText() };
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-page-sound-"));
    const home = join(dir, "home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.json"), JSON.stringify({ setupDone: true, overlay: true, overlayMinMinutes: 0, subtitleLang: "en", uiLang: "en", uiLangChosen: true, monthlyCapEur: 5 }));
    // the media is kept between runs (a few seconds of ffmpeg the first time)
    site = await startSoundSite({ dir: join(here, "..", "..", "..", ".tmp", "sound-site"), ffmpeg });
    app = await _electron.launch({
      executablePath: electronPath as unknown as string,
      args: [appDir],
      env: {
        ...process.env,
        SUBTITLY_TEST: "1",
        SUBTITLY_HOME: home,
        SUBTITLY_PORT: String(await freePort()),
        SUBTITLY_WORK_DIR: join(dir, "work"),
        SUBTITLY_OUTPUT_DIR: join(dir, "out"),
        SUBTITLY_TEST_NO_KEY: "1",
        SUBTITLY_NO_ONLINE_SEARCH: "1",
        SUBTITLY_TEST_REG_ROOT: "HKCU\\Software\\SubtitlyTest\\PageSound",
        SUBTITLY_TEST_VLC_DIR: join(dir, "vlc"),
        SUBTITLY_MEDIA_SESSION_EXE: "none",
        SUBTITLY_TEST_NET: site.net(),
        SUBTITLY_TEST_READ_LIMIT_MS: String(READ_LIMIT_MS),
        ELECTRON_ENABLE_LOGGING: "1",
      },
    });
    for (let i = 0; i < 80 && !(await main<boolean>("!!globalThis.__subtitlyOverlay && !!globalThis.__subtitly").catch(() => false)); i++) await sleep(250);
    // the speech model's stand-in: every call to OpenRouter is answered here, counted, and never leaves this PC
    await main(`(() => {
      const real = globalThis.fetch;
      const stat = (globalThis.__fakeOpenRouter = { asr: 0, chat: 0, blocked: [] });
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      globalThis.fetch = async (input, init) => {
        const url = String(typeof input === "string" ? input : input && input.url);
        if (!/^https:\\/\\/openrouter\\.ai\\//.test(url)) return real(input, init);
        if (/\\/audio\\/transcriptions$/.test(url)) {
          stat.asr += 1;
          // one word every two seconds, in the subtitle language (so nothing is left to translate)
          const words = Array.from({ length: ${Math.floor(FILM_SEC / 2)} }, (_v, i) => ({ word: (i % 5 === 4 ? "word" + i + "." : "word" + i) + " ", start: i * 2, end: i * 2 + 1.4 }));
          return json({ text: words.map((w) => w.word).join(""), language: "en", duration: ${FILM_SEC}, words, usage: { cost: 0.0004, seconds: ${FILM_SEC} } });
        }
        if (/\\/chat\\/completions$/.test(url)) stat.chat += 1;
        if (/\\/models$/.test(url)) return json({ data: [] });
        stat.blocked.push(url.replace(/^https:\\/\\/openrouter\\.ai/, ""));
        return json({ error: { message: "not in this test", code: 403 } }, 403);
      };
    })()`);
    await main(`globalThis.__subtitly.handle.keys.save("sk-or-v1-not-a-real-key-for-the-page-sound-test")`);
    await ov("o.setPointer({ x: 5, y: 5 })");
  }, 180_000);

  afterAll(async () => {
    // the app's own log of this run, for whoever has to look into a failure (it names no page and no title)
    await readFile(join(dir, "home", "helper.log"), "utf8").then((t) => writeFile(join(here, "..", "..", "..", ".tmp", "page-sound-electron.log"), t), () => undefined);
    await app?.close().catch(() => undefined);
    await site?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("video starts, one click on the priced offer, subtitles over the video in time with it (the player in an iframe, HLS)", { timeout: 120_000 }, async () => {
    await ask(site.page("hls-iframe"));
    // nothing found for free: the sound is offered at once, priced from the length the player reports; nothing was opened yet
    expect(await cardState()).toBe("none");
    const text = await cardText();
    expect(text).toContain("No subtitles found");
    expect(text).toMatch(/Make them from the sound · about €\s?0[.,]\d+/);
    expect(text).toMatch(/At most €\s?0[.,]\d+/);
    expect(await stats()).toBeUndefined();
    expect(site.hits).toEqual([]);
    const st = await status();
    expect(st).toMatchObject({ state: "none", sound: { state: "ready" } });
    // the same offer in the tray, its price in the label
    expect((await tray()).map((i) => i.label)).toEqual(["tray.overlayGet", "tray.overlaySound", "tray.overlayMode"]);

    // the click on the price: the page is opened hidden, its stream found by its length, listened to
    await ov("o.onCardCommand('sound')");
    const steps = new Set<string>();
    expect(
      await until(async () => {
        const s = await status();
        if (s.work?.step) steps.add(s.work.step);
        return s.state === "showing";
      }, 60_000, 40),
    ).toBe(true);
    // the card said what it was doing (the page, then the sound or the listening)
    expect([...steps].some((s) => s === "page")).toBe(true);
    const d = await debug();
    expect(d.following).toMatchObject({ phase: "on" });
    expect(d.following?.cues).toBeGreaterThan(5);
    expect(d.surface?.visible).toBe(true);
    expect((await paid()).asr).toBe(1);
    // the hidden window is gone again, and it clicked nothing (the player started by itself)
    expect(await readerWindows()).toBe(0);
    expect(await stats()).toMatchObject({ opened: true, closed: true, endedBy: "stream", localRefused: 0 });
    // in time with the video: the line of second 20 while the session is at 20.3 s, the one of second 62 after a seek
    const at = async (pos: number): Promise<string[]> => {
      const now = Date.now();
      await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: now, current: FIREFOX, sessions: [{ app: FIREFOX, title: `Test Film ${videos} (2020) - Some Site`, artist: "", album: "", status: "paused", rate: 1, pos, end: FILM_SEC * 1000, upd: now, recv: now }] })})`);
      await sleep(250);
      return shown();
    };
    expect((await at(20_300)).join(" ")).toContain("word10");
    expect((await at(62_500)).join(" ")).toContain("word31");
    // the page's address and the stream's are nowhere on disk: not in the log, not in the history
    const log = await readFile(join(dir, "home", "helper.log"), "utf8");
    const jobs = await readFile(join(dir, "home", "jobs.json"), "utf8");
    for (const word of ["example.test", "hls-iframe", "master.m3u8", String(site.port)]) {
      expect(log, `log has ${word}`).not.toContain(word);
      expect(jobs, `jobs.json has ${word}`).not.toContain(word);
    }
    expect(jobs).toContain("Test Film");
    expect(log).toContain("overlay: page reader: closed after");
    expect(log).toContain("overlay: from the sound: started after the click on its price");
  });

  it("the same video again shows its subtitles at once: the page is not opened and nothing is paid a second time", { timeout: 60_000 }, async () => {
    const hits = site.hits.length;
    const before = (await paid()).asr;
    await play(site.page("hls-iframe"), { title: "Test Film 1 (2020) - Some Site" });
    expect(await until(async () => (await debug()).following?.phase === "on", 8000)).toBe(true);
    expect(site.hits.length).toBe(hits);
    expect((await paid()).asr).toBe(before);
  });

  // every way a real page plays its video ends in subtitles
  for (const [page, what] of [
    ["aes", "HLS with AES-128 pieces"],
    ["dash", "a DASH manifest"],
    ["mp4", "a plain video file"],
    ["blob", "a Media Source player"],
    ["click", "a player that waits for a click"],
    ["popup", "a first click that only opens a popup"],
    ["ad", "an advert before the video"],
    ["multi", "a trailer and another video next to it"],
    ["token", "a stream address with a token"],
    ["token-stale", "an address that runs out half way (the page is opened once more)"],
    ["referer", "a stream that wants the page's Referer"],
  ] as const) {
    it(`${what}: subtitles (${page})`, { timeout: 120_000 }, async () => {
      const r = await fromTheSound(page);
      expect(r, JSON.stringify(r)).toMatchObject({ phase: "on", asr: 1 });
      expect(r.cues).toBeGreaterThan(5);
      const s = await stats();
      expect(s?.closed).toBe(true);
      if (page === "click") expect(s?.clicks).toBeGreaterThanOrEqual(1);
      if (page === "popup") expect(s?.clicks).toBeGreaterThanOrEqual(2);
      // an advert or a trailer was never listened to: the stream that was fetched is the film's
      expect(site.localHits).toEqual([]);
    });
  }

  // every page that cannot give its sound ends in one plain, true sentence, with nothing paid
  for (const [page, code, sentence] of [
    ["drm", "pageDrm", "This video is protected"],
    ["drm-eme", "pageDrm", "This video is protected"],
    ["live", "liveStream", "Subtitly can't listen to this stream"],
    ["other", "pageOtherVideo", "The page played a different video"],
    ["novideo", "pageNoVideo", "No video Subtitly can listen to on that page"],
    ["login", "pageBlocked", "The page wants a sign-in or a robot check"],
    ["robot", "pageBlocked", "The page wants a sign-in or a robot check"],
    ["fail", "pageFailed", "The page didn't open"],
    ["hang", "pageFailed", "The page didn't open"],
    ["to-lan", "pageLocal", "This page is on your home network"],
    ["to-this-pc", "pageLocal", "This page is on your home network"],
    ["to-rebind", "pageLocal", "This page is on your home network"],
  ] as const) {
    it(`${page}: "${sentence}", nothing paid`, { timeout: 120_000 }, async () => {
        const r = await fromTheSound(page);
      expect(r, JSON.stringify(r)).toMatchObject({ phase: "failed", failure: code, asr: 0 });
      expect(r.text).toContain(sentence);
      expect(await cardState()).toBe("failed");
      expect((await status()).failure?.code).toBe(code);
      // whatever the page did, its window is gone, within the time limit
      const s = await stats();
      expect(s?.closed).toBe(true);
      expect(s?.ms ?? 0).toBeLessThan(READ_LIMIT_MS + 3000);
      expect(await readerWindows()).toBe(0);
      expect(site.localHits).toEqual([]);
    });
  }

  it("a page on this PC or the local network is never opened at all", { timeout: 60_000 }, async () => {
    for (const address of [`http://127.0.0.1:${site.localPort}/secret`, `http://localhost:${site.localPort}/secret`, "http://192.168.1.50/watch"]) {
      const before = (await paid()).asr;
      await ask(address);
      await ov("o.onCardCommand('sound')");
      expect(await until(async () => (await debug()).following?.phase === "failed", 20_000)).toBe(true);
      expect((await debug()).following?.failure).toBe("pageLocal");
      expect((await stats())?.opened).toBe(false);
      expect((await paid()).asr).toBe(before);
    }
    expect(site.localHits).toEqual([]);
  });

  it("a page that tries everything gets nothing: no permission, no popup, no download, no request to this PC, and still its subtitles", { timeout: 120_000 }, async () => {
    const r = await fromTheSound("nasty");
    expect(r, JSON.stringify(r)).toMatchObject({ phase: "on", asr: 1 });
    const s = await stats();
    // this PC by address, by "localhost", by a name that resolves to it, a LAN address, a WebSocket to this PC
    expect(s?.localRefused ?? 0).toBeGreaterThanOrEqual(4);
    // and WebRTC, whose own sockets do not go through a proxy by themselves: tried for real, and nothing arrived
    expect(site.hits.some((h) => h.includes("/tried/webrtc"))).toBe(true);
    expect(site.localHits).toEqual([]);
    expect(await readerWindows()).toBe(0);
    // the download never started (nothing was saved anywhere under the test's folders)
    expect(existsSync(join(dir, "out", "file.bin"))).toBe(false);
  });

  it("the guards and the page hook are in place before the page's first script runs (the window's preload)", { timeout: 60_000 }, async () => {
    await main(`(async () => { await globalThis.__subtitly.pageReader().read(${JSON.stringify(site.page("first"))}, { signal: AbortSignal.timeout(4000), accept: async () => undefined }).catch(() => undefined); })()`);
    const probe = site.hits.filter((h) => h.includes("/probe/"));
    // no print dialog can be asked for, and the hook sees the page's requests from the start
    expect(probe.map((h) => h.split(" ")[1])).toEqual(["/probe/guards-on-hook-on-print-off"]);
  });

  it.each(["slow-iframe", "slow-start"])("a player that needs 20 s is waited for with the app's real time limit (%s)", { timeout: 90_000 }, async (name) => {
    const r = await main<{ n: number; kind?: string; problem?: string }>(`(async () => {
      const p = globalThis.__subtitly.pageReader();
      const was = p.o.limitMs;
      p.o.limitMs = 60000;
      try {
        const r = await p.read(${JSON.stringify(site.page(name))}, { signal: new AbortController().signal, accept: async (c) => (c.length ? 0 : undefined) });
        return { n: r.candidates.length, kind: r.candidates[0]?.kind, problem: r.problem };
      } finally {
        p.o.limitMs = was;
      }
    })()`);
    expect(r).toMatchObject({ kind: "hls" });
    expect(await stats()).toMatchObject({ endedBy: "stream" });
  });

  it("the time limit is hard: the window of a page that never ends is destroyed when it runs out", { timeout: 60_000 }, async () => {
    const t0 = Date.now();
    const out = await main<{ problem?: string; n: number }>(`(async () => { const r = await globalThis.__subtitly.pageReader().read(${JSON.stringify(site.page("hang"))}, { signal: new AbortController().signal, accept: async () => undefined }); return { problem: r.problem, n: r.candidates.length }; })()`);
    const took = Date.now() - t0;
    expect(out).toEqual({ problem: "failed", n: 0 });
    expect(took).toBeGreaterThanOrEqual(READ_LIMIT_MS - 500);
    expect(took).toBeLessThan(READ_LIMIT_MS + 8000);
    expect(await stats()).toMatchObject({ opened: true, closed: true, endedBy: "limit" });
    expect(await readerWindows()).toBe(0);
  });

  it("Stop on the card ends the job: the page window closes, nothing is paid, and the offer is back", { timeout: 90_000 }, async () => {
    const before = (await paid()).asr;
    await ask(site.page("hang"));
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => (await status()).work?.step === "page", 10_000, 50)).toBe(true);
    expect(await cardText()).toContain("Opening the page");
    await ov("o.onCardCommand('stop')");
    expect(await until(async () => (await debug()).following?.phase === "none", 10_000)).toBe(true);
    expect(await cardText()).toContain("Stopped. Nothing more is paid.");
    expect((await stats())?.endedBy).toBe("stopped");
    expect((await paid()).asr).toBe(before);
    expect((await status()).sound?.state).toBe("ready");
  });

  it("the monthly limit is said plainly before the click, with what is left; nothing is opened", { timeout: 60_000 }, async () => {
    // one cent a month: less than what this run has already "spent" plus this video
    await main(`globalThis.__subtitly.handle.settings.update({ monthlyCapEur: 0.01 })`);
    try {
      const hits = site.hits.length;
      await ask(site.page("mp4"));
      const st = await status();
      expect(st.sound).toMatchObject({ state: "blocked", block: "cap" });
      const text = await cardText();
      expect(text).toMatch(/From the sound costs about €\s?0[.,]\d+, and this month's limit of €\s?0[.,]01 has €\s?0[.,]\d+ left\./);
      expect(text).toContain("Open Settings");
      expect(text).not.toContain("Make them from the sound");
      expect(site.hits.length).toBe(hits);
    } finally {
      await main(`globalThis.__subtitly.handle.settings.update({ monthlyCapEur: 5 })`);
    }
  });

  it("no address (the tab is not in front) and no length (a live player): the card says why there is no sound", { timeout: 60_000 }, async () => {
    await ask(undefined);
    expect((await status()).sound).toEqual({ state: "no", why: "noAddress" });
    expect(await cardText()).toContain("To make them from the sound, keep the video's tab in front and try again.");
    // "Try again" reads the address once more: now it is there, and the offer comes
    await ov(`o.setAddress(${JSON.stringify(site.page("mp4"))})`);
    await ov("o.onCardCommand('again')");
    expect(await until(async () => (await status()).sound?.state === "ready", 10_000)).toBe(true);
    // a player that reports no length gets no card by itself; "Get subtitles" (the tray, the Home page) still answers:
    // no price can be shown yet, so the card offers one free look at the page
    await play(site.page("live"), { endMs: 0 });
    await ov("o.control.offerNow()");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
    expect((await status()).sound).toEqual({ state: "measure" });
    expect(await cardText()).toContain("From the sound · see the price");
    expect(await cardText()).toContain("This player doesn't say how long the video is. Subtitly looks at the page to find out; that costs nothing.");
    // the page is live: the look says so, nothing was listened to, and no price is offered after it
    const before = (await paid()).asr;
    await ov("o.onCardCommand('measure')");
    expect(await until(async () => (await debug()).following?.phase === "failed", READ_LIMIT_MS + 20_000, 250)).toBe(true);
    expect((await debug()).following?.failure).toBe("liveStream");
    expect((await paid()).asr).toBe(before);
    expect((await status()).sound).toEqual({ state: "no", why: "live" });
  });

  it("a player that reports no length, on a page with an ordinary video: the free look gives the price, the click on it makes the subtitles", { timeout: 120_000 }, async () => {
    const before = (await paid()).asr;
    await play(`${site.page("hls-iframe")}?from=nolength`, { endMs: 0 });
    await ov("o.control.offerNow()");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
    expect((await status()).sound).toEqual({ state: "measure" });
    await ov("o.onCardCommand('measure')");
    // while the page is read the card says it is looking; then the usual offer with a price from the stream's own length
    expect(await until(async () => (await status()).sound?.state === "ready", READ_LIMIT_MS + 20_000, 250)).toBe(true);
    expect((await debug()).following?.phase).toBe("none");
    expect(await cardText()).toMatch(/Make them from the sound · about €0\.0\d/);
    expect((await paid()).asr).toBe(before);
    expect(await readerWindows()).toBe(0);
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => (await debug()).following?.phase === "on", READ_LIMIT_MS * 2 + 30_000, 250)).toBe(true);
    expect((await paid()).asr).toBe(before + 1);
  });

  it("a tab that is not titled after the video (the address in front is a guess): used when the video there is as long as what plays, refused with a plain next step when it is not", { timeout: 150_000 }, async () => {
    // the right page under another name: the stream there is as long as what plays
    await play(undefined);
    await ov(`o.setAddress(${JSON.stringify(`${site.page("hls-iframe")}?from=guess`)}, true)`);
    expect(await until(async () => (await debug()).following?.phase === "asking", 8000)).toBe(true);
    await ov("o.onCardCommand('accept')");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
    // the card names the site before the click: nobody has to guess whose page would be opened
    const host = new URL(site.page("hls-iframe")).hostname;
    expect((await status()).sound).toMatchObject({ state: "ready", site: host });
    expect(await cardText()).toContain(`Uses the tab in front: ${host}.`);
    // another site is in front by the time of the click: nothing of it is opened or paid, the card names it and asks again
    const asrBefore = (await paid()).asr;
    const hitsBefore = site.hits.length;
    await ov("o.setAddress('https://private.example.org/reset?token=abc', true)");
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => (await cardText()).includes("Uses the tab in front: private.example.org."), 10_000)).toBe(true);
    expect((await debug()).following?.phase).toBe("none");
    expect(await readerWindows()).toBe(0);
    expect((await paid()).asr).toBe(asrBefore);
    expect(site.hits.length).toBe(hitsBefore);
    // back to the video's tab: the same once more, then the click on its own site goes through
    await ov(`o.setAddress(${JSON.stringify(`${site.page("hls-iframe")}?from=guess`)}, true)`);
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => (await cardText()).includes(`Uses the tab in front: ${host}.`), 10_000)).toBe(true);
    expect(await readerWindows()).toBe(0);
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => ["on", "failed"].includes((await debug()).following?.phase ?? ""), READ_LIMIT_MS * 2 + 30_000, 250)).toBe(true);
    expect((await debug()).following?.phase).toBe("on");

    // another tab in front (its video is not as long): nothing is listened to, and the card says what to do
    const before = (await paid()).asr;
    await play(undefined, { endMs: 1_234_000 });
    await ov(`o.setAddress(${JSON.stringify(`${site.page("hls-iframe")}?from=guess2`)}, true)`);
    expect(await until(async () => (await debug()).following?.phase === "asking", 8000)).toBe(true);
    await ov("o.onCardCommand('accept')");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
    await ov("o.onCardCommand('sound')");
    expect(await until(async () => (await debug()).following?.phase === "failed", READ_LIMIT_MS * 2 + 40_000, 250)).toBe(true);
    expect((await debug()).following?.failure).toBe("pageOtherVideo");
    expect(await cardText()).toContain("The page played a different video");
    expect(await cardText()).toContain("To make them from the sound, keep the video's tab in front and try again.");
    // ...with the button that does it (the address is read anew)
    expect(await cardText()).toContain("Try again");
    expect((await paid()).asr).toBe(before);
    // a guess without a length proves nothing: no sound is offered, and the card says to bring the tab in front
    await play(undefined, { endMs: 0 });
    await ov(`o.setAddress(${JSON.stringify(`${site.page("hls-iframe")}?from=guess3`)}, true)`);
    await ov("o.control.offerNow()");
    expect(await until(async () => (await debug()).following?.phase === "none", FREE_WAYS_MS)).toBe(true);
    expect((await status()).sound).toEqual({ state: "no", why: "noAddress" });
  });

  it("the Home page offers the same one click, says how far it is, and why it failed", { timeout: 120_000 }, async () => {
    const panelJs = "(() => { const b = document.getElementById('nowplaying'); return b && !b.hidden ? b.innerText : ''; })()";
    const panel = () => main<string>(`(async () => { const w = globalThis.__subtitly.getWindow(); return w ? await w.webContents.executeJavaScript(${JSON.stringify(panelJs)}) : ''; })()`);
    const press = (ovAction: string) => main(`(async () => { const w = globalThis.__subtitly.getWindow(); await w.webContents.executeJavaScript(${JSON.stringify(`document.querySelector('[data-ov="${ovAction}"]').click()`)}); })()`);
    // (another address of the same page: what was made for a page before is reused, and this one has to be made)
    await ask(`${site.page("blob")}?from=home`);
    expect(await until(async () => /Make them from the sound · about €/.test(await panel()), 8000)).toBe(true);
    expect(await panel()).toMatch(/No subtitles found\. At most €/);
    const before = (await paid()).asr;
    await press("sound");
    expect(await until(async () => /Showing \d+ lines/.test(await panel()), 60_000)).toBe(true);
    expect((await paid()).asr).toBe(before + 1);
    // a failure: the plain sentence and what helps, on the Home page too
    await ask(site.page("novideo"));
    expect(await until(async () => /Make them from the sound · about €/.test(await panel()), 8000)).toBe(true);
    await press("sound");
    expect(await until(async () => /No video Subtitly can listen to on that page/.test(await panel()), READ_LIMIT_MS * 2 + 20_000)).toBe(true);
    expect(await panel()).toContain("Search again");
  });
});
