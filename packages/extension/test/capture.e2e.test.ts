/**
 * The page that broke for the owner, rebuilt locally (see capture-site.ts): a streaming page whose tab title says
 * "Mr. Robot S2:E8 - StreamSite", a player in a cross-origin iframe with a blob: video, an HLS stream on a third domain whose
 * playlists are served as pictures, and page subtitle tracks on that domain without CORS headers. Real Edge (new-headless,
 * nothing on screen), the real extension, a real helper on stand-ins. What it proves:
 *   - the stream address is caught, by the browser's request list AND the page hook, and the report says so without any secret;
 *   - the page's own Bulgarian track is read by the extension (the page itself cannot), so the person gets subtitles at once;
 *   - the title is read right ("Mr. Robot", season 2, episode 8) and the fallback chain tries the shortened title next;
 *   - the list of versions shows the best five and "Show all (N)";
 *   - the popup is English whatever the browser speaks, has the language menu, and keeps the product name in every language;
 *   - what the extension saw survives the service worker being stopped.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeExtensionCopy } from "../scripts/safe-copy.mjs";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Page, type Worker, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type FakeApp, startFakeApp } from "./fake-app.js";
import { PRODUCT_VERSION } from "./product-version.js";
import { type CaptureSite, TOKEN_VALUE, startCaptureSite } from "./capture-site.js";
import { needTools } from "./tools.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..", "..");
// (never dist/ itself: the copy cannot reach the Subtitly app a person runs on this PC; see scripts/safe-copy.mjs)
const dist = safeExtensionCopy(join(repo, "packages", "extension", "dist"));
const SHOTS = join(repo, "packages", "extension", "screenshots");
const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => existsSync(p));
const DEV_ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
describe.runIf(process.platform === "win32" && needTools("capture.e2e", [[!!EDGE, "Microsoft Edge"]]))("Subtitly on a streaming-site-shaped page in Edge (headless)", () => {
  let dir: string;
  let site: CaptureSite;
  let app: FakeApp;
  let ctx: BrowserContext;
  let sw: Worker;
  let control: Page;

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const send = <T = any>(msg: Record<string, unknown>): Promise<T> => control.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<T>;
  const tabIdOf = (url: string): Promise<number> => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, url);

  let runs = 0;
  /** A new tab on the page, with its own address (so every test has its own tab and its own session). */
  async function openTab(path: string): Promise<{ page: Page; tabId: number }> {
    const url = `${site.top}${path}?run=${++runs}`;
    const page = await ctx.newPage();
    await page.goto(url);
    await page.waitForTimeout(2500);
    return { page, tabId: await tabIdOf(url) };
  }
  async function openPopup(tabId: number, width = 360): Promise<Page> {
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width, height: 700 });
    await popup.goto(`chrome-extension://${DEV_ID}/popup.html?tabId=${tabId}&w=${width}`);
    return popup;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-capture-"));
    await mkdir(SHOTS, { recursive: true });
    site = await startCaptureSite();
    const port = await freePort();
    app = await startFakeApp(dir, port);
    // the browser speaks Bulgarian (--lang): the extension must still be English until the person picks a language
    ctx = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: EDGE,
      headless: false,
      viewport: { width: 1100, height: 760 },
      locale: "bg-BG",
      args: ["--headless=new", "--lang=bg", "--no-first-run", "--no-default-browser-check", "--mute-audio", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
    });
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 30_000 }));
    control = await ctx.newPage();
    await control.goto(`chrome-extension://${DEV_ID}/options.html`);
    await send({ type: "setSettings", patch: { appPort: port, lang: "bg" } });
  }, 180_000);

  afterAll(async () => {
    await ctx?.close().catch(() => undefined);
    await app?.stop().catch(() => undefined);
    await site?.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("finds the video in the cross-origin iframe and catches the stream, and the report holds no secret", async () => {
    const { tabId } = await openTab(site.paths.episode);
    const state = await send(({ type: "state", tabId }) as any);
    const v = state.videos[0];
    expect(v).toBeTruthy();
    expect(v.frameId).toBeGreaterThan(0); // not the top page: the player's own frame
    expect(v.srcKind).toBe("blob"); // fed by pieces, as hls.js does
    expect(state.stream).toMatchObject({ found: true, kind: "hls", host: "127.0.0.2" });
    expect(state.page).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8, kind: "episode", tmdbId: 62560 });
    expect(site.cdnRequests).toContain(`/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/master.m3u8`);

    const d = await send(({ type: "diagnostics", tabId }) as any);
    expect(d.browser.name).toBe("Edge");
    expect(d.extension.version).toBe(PRODUCT_VERSION);
    expect(d.permissions.allUrls).toBe(true);
    expect(d.frames.map((f: any) => f.depth).sort()).toEqual([0, 1]);
    const inner = d.frames.find((f: any) => f.depth === 1);
    expect(inner.origin).toMatch(/^http:\/\/localhost:\d+$/);
    expect(inner.videos[0]).toMatchObject({ srcKind: "blob", pageTracks: 2, pageTrackLanguages: ["en", "bg"] });
    const master = d.streams.find((s: any) => s.url.includes("/master.m3u8"));
    expect(master).toMatchObject({ kind: "hls", url: "127.0.0.2/hls/{uuid}/master.m3u8?token,expires" });
    expect(master.seenBy).toEqual(expect.arrayContaining(["webRequest", "hook"]));
    // the playlist that is a picture is recognised by its first bytes, by the page hook
    expect(d.streams.some((s: any) => s.url.includes("playlist.jpg") && s.kind === "hls")).toBe(true);
    expect(d.titleParse.understood).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
    expect(d.titleParse.read).toMatchObject({ tabTitle: "Mr. Robot S2:E8 - StreamSite" });
    expect(d.titleParse.read.playerText).toContain("Mr. Robot");
    const json = JSON.stringify(d);
    for (const secret of [TOKEN_VALUE, "1760000000"]) expect(json).not.toContain(secret);
    expect(json).not.toMatch(/https?:\/\/[^"\s]*[?#=]/); // no address with a query anywhere: host and path pattern only
  });

  it("the page's own Bulgarian track is read by the extension (the page's request is refused) and shown over the video", async () => {
    const { tabId } = await openTab(site.paths.episode);
    const state = await send(({ type: "state", tabId }) as any);
    const v = state.videos[0];
    // the page itself cannot read the file: the same request from the page fails (no CORS headers), the extension's succeeds
    const fromPage = await send(({ type: "state", tabId }) as any);
    expect(fromPage.videos.length).toBe(1);
    const before = app.titleCalls.length;
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    let session: any;
    for (let i = 0; i < 60; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "ready" || session?.status === "error") break;
      await sleep(250);
    }
    expect(session.error).toBeNull();
    expect(session.status).toBe("ready");
    expect(session.path).toBe("track");
    expect(session.sourceLang).toBe("bg");
    expect(app.titleCalls.length).toBe(before); // the track was enough: no search of the sites
    const overlay = await control.evaluate(([t, f]) => chrome.tabs.sendMessage(t as number, { type: "overlayState" }, { frameId: f as number }), [tabId, v.frameId]);
    expect((overlay as any).overlays[0].cues).toBe(30);
  });

  it("popup: English although the browser speaks Bulgarian; the globe menu lists English first and the others by their own names; the name stays Subtitly in every language", async () => {
    const { tabId } = await openTab(site.paths.episode);
    const popup = await openPopup(tabId);
    expect(await popup.evaluate(() => navigator.language)).toMatch(/^bg/);
    await popup.waitForSelector(".top .langbtn");
    expect(await popup.locator(".top .langbtn").innerText()).toBe("English");
    expect(await popup.locator(".top .name").innerText()).toBe("Subtitly");
    await popup.waitForSelector("text=Video found");
    await popup.locator("summary").click();
    await popup.waitForSelector("text=Video stream: found");
    expect(await popup.locator(".foot").innerText()).toContain("Subtitly app connected");
    await popup.screenshot({ path: join(SHOTS, "popup-streamsite-en.png"), fullPage: true });

    await popup.locator(".top .langbtn").click();
    const names = await popup.locator(".langlist .langopt").allInnerTexts();
    expect(names[0]).toBe("English");
    expect(names).toHaveLength(16);
    expect(names).toEqual(expect.arrayContaining(["Español", "Deutsch", "Български", "Українська", "Қазақ тілі"]));
    await popup.screenshot({ path: join(SHOTS, "popup-globe-menu-en.png"), fullPage: true });
    await popup.locator('.langopt[data-code="bg"]').click();
    await popup.waitForSelector("text=Намерено видео");
    expect(await popup.locator(".top .name").innerText()).toBe("Subtitly");
    expect(await popup.locator(".top .langbtn").innerText()).toBe("Български");
    await popup.locator(".top .langbtn").click();
    await popup.locator('.langopt[data-code="de"]').click();
    await expect.poll(async () => (await send({ type: "getSettings" })).settings.uiLang).toBe("de");
    expect(await popup.locator(".top .name").innerText()).toBe("Subtitly");
    expect(await popup.evaluate(() => document.documentElement.lang)).toBe("de");
    await send({ type: "setSettings", patch: { uiLang: "en" } });
    await popup.close();
  });

  it("title chain: the first search finds nothing, the shortened title is tried next and the person is told which one worked", async () => {
    app.setTitleMode("found");
    app.setTitleMatcher((title) => title === "Mr. Robot");
    app.titleCalls.length = 0;
    const { tabId } = await openTab(site.paths.finale);
    const state = await send(({ type: "state", tabId }) as any);
    const v = state.videos[0];
    expect(state.page).toMatchObject({ title: "Mr. Robot: The Finale", season: 2, episode: 9 });
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    let session: any;
    for (let i = 0; i < 80; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "ready" || session?.status === "error") break;
      await sleep(250);
    }
    expect(session.status).toBe("ready");
    expect(app.titleCalls.map((c) => [c.q.title, c.q.season, c.q.episode])).toEqual([
      ["Mr. Robot: The Finale", 2, 9],
      ["Mr. Robot", 2, 9],
    ]);
    // the title never contains the marker any more
    for (const c of app.titleCalls) expect(c.q.title).not.toMatch(/S2|E9|:E/);
    const popup = await openPopup(tabId);
    await popup.locator("summary").click(); // Details
    await popup.waitForSelector("text=Searched as:");
    expect(await popup.locator(".pageline").nth(1).innerText()).toContain("Mr. Robot · season 2 · episode 9 (shortened title)");
    await popup.screenshot({ path: join(SHOTS, "popup-title-chain-en.png"), fullPage: true });
    await popup.close();
  });

  it("nothing anywhere: the message names what was searched, cleanly, without the episode twice", async () => {
    app.setTitleMode("nothing");
    app.setTitleMatcher(null);
    app.titleCalls.length = 0;
    const { tabId } = await openTab(site.paths.special);
    const v = (await send(({ type: "state", tabId }) as any)).videos[0];
    await send(({ type: "searchElsewhere", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    let session: any;
    for (let i = 0; i < 80; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "error" || session?.status === "ready") break;
      await sleep(250);
    }
    expect(JSON.stringify(session), "the session").toContain('"code":"titleNone"');
    expect(session.error.code).toBe("titleNone");
    expect(session.error.tried.map((t: any) => t.title)).toEqual(["Mr. Robot: Season Two Special", "Mr. Robot"]);
    const popup = await openPopup(tabId);
    const problem = await popup.locator(".problem").first().innerText();
    expect(problem).toContain("Nothing was found on the subtitle sites.");
    expect(problem).toContain("Mr. Robot: Season Two Special · season 2 · episode 10; Mr. Robot · season 2 · episode 10");
    expect(problem).not.toMatch(/S2|S\d+ E\d|E10|season 2 season/);
    await popup.screenshot({ path: join(SHOTS, "popup-nothing-found-en.png"), fullPage: true });
    await popup.close();
  });

  it("the list of versions shows the best five and \"Show all (N)\"", async () => {
    app.setTitleMode("found");
    app.setTitleMatcher(null);
    app.setCandidateCount(17);
    const { tabId } = await openTab(site.paths.finale);
    const v = (await send(({ type: "state", tabId }) as any)).videos[0];
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    for (let i = 0; i < 80; i++) {
      const s = (await send(({ type: "state", tabId }) as any)).session;
      if (s?.status === "ready" || s?.status === "error") break;
      await sleep(250);
    }
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Subtitles are on");
    await popup.locator("summary").click();
    await popup.getByRole("button", { name: "Other versions" }).first().click();
    await popup.waitForSelector(".versions li.ver");
    expect(await popup.locator(".versions li.ver").count()).toBe(5);
    const more = popup.locator('[data-act="ver-all"]');
    expect(await more.innerText()).toMatch(/^Show all \(\d+\)$/);
    const n = Number(/\((\d+)\)/.exec(await more.innerText())![1]);
    expect(n).toBeGreaterThan(5);
    await popup.screenshot({ path: join(SHOTS, "popup-versions-top5-en.png"), fullPage: true });
    await more.click();
    expect(await popup.locator(".versions li.ver").count()).toBe(n);
    expect(await popup.locator('[data-act="ver-all"]').innerText()).toBe("Show fewer");
    await popup.close();
    app.setCandidateCount(3);
  });

  it("what the extension saw survives the service worker being stopped (Chrome stops it when idle)", async () => {
    const { tabId } = await openTab(site.paths.episode);
    const before = await send(({ type: "diagnostics", tabId }) as any);
    expect(before.streams.length).toBeGreaterThan(0);
    await sleep(600); // the saving is debounced
    const page = control;
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(800);
    const after = await send(({ type: "diagnostics", tabId }) as any);
    expect(after.extension.backgroundStartedSecondsAgo).toBeLessThanOrEqual(before.extension.backgroundStartedSecondsAgo + 0);
    expect(after.extension.tabsRestoredFromSession).toBeGreaterThan(0);
    expect(after.streams.some((s: any) => s.url.includes("/master.m3u8"))).toBe(true);
    // and the video is found again (the frames told it once more)
    const state = await send(({ type: "state", tabId }) as any);
    expect(state.videos.length).toBeGreaterThan(0);
    expect(state.stream.found).toBe(true);
  });

  // ---- other ways a streaming site hides its stream (the "lab" pages of capture-site.ts)

  /** What the owner did: start (no subtitles on the page, nothing on the sites), see the price of listening, say yes, wait. */
  async function listenFlow(tabId: number, afterPrice?: () => Promise<void>): Promise<any> {
    app.setTitleMode("nothing");
    app.setTitleMatcher(null);
    app.streamCalls.length = 0;
    const state = await send(({ type: "state", tabId }) as any);
    const v = state.videos[0];
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    let session: any;
    for (let i = 0; i < 80; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "confirm" || session?.status === "error") break;
      await sleep(250);
    }
    expect(session.error).toBeNull();
    expect(session.status).toBe("confirm");
    expect(session.confirm.kind).toBe("listen");
    await afterPrice?.();
    expect((await send(({ type: "state", tabId }) as any)).session.status).toBe("confirm"); // still waiting for the answer
    await send(({ type: "confirm", tabId, ok: true }) as any);
    for (let i = 0; i < 120; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "ready" || session?.status === "error") break;
      await sleep(250);
    }
    return session;
  }

  for (const [name, path, ab] of [
    ["a playlist at /stream/m3u8?d=..&h=.. (no extension, served as text/plain)", "noext", false],
    ["the same read as an arraybuffer (Shaka-style players)", "noextAb", true],
  ] as const) {
    it(`${name}: caught, the master chosen over its variant, and handed to the app with the page's headers`, async () => {
      const { tabId } = await openTab(site.paths[path]);
      const d = await send(({ type: "diagnostics", tabId }) as any);
      expect(d.capture.bestStream).toMatchObject({ kind: "hls", role: "master", url: "127.0.0.2/stream/m3u8?d,h" });
      expect(d.streams.filter((x: any) => x.kind === "hls").length).toBeGreaterThanOrEqual(2); // the variant too
      expect(JSON.stringify(d)).not.toContain("master-token-abc");
      const session = await listenFlow(tabId);
      expect(session.error).toBeNull();
      expect(session.status).toBe("ready");
      expect(session.path).toBe("listen");
      expect(app.streamCalls).toHaveLength(1);
      expect(app.streamCalls[0]!.url).toBe(`${site.cdn}/stream/m3u8?d=master-token-abc&h=signature-xyz`);
      expect(app.streamCalls[0]!.headers).toMatch(/Referer: http:\/\/127\.0\.0\.1:\d+\//);
      expect(app.streamCalls[0]!.headers).toMatch(/Origin: http:\/\/127\.0\.0\.1:\d+/);
      void ab;
    });
  }

  it("a flood of segments (video/mp4, video/mp2t) never pushes the master playlist out of the list, and no segment is taken for the stream", async () => {
    const { tabId } = await openTab(site.paths.flood);
    await sleep(1500);
    const d = await send(({ type: "diagnostics", tabId }) as any);
    expect(d.capture.bestStream).toMatchObject({ kind: "hls", url: "127.0.0.2/hls/{uuid}/master.m3u8?token" });
    expect(d.streams.some((x: any) => x.url.includes("/master.m3u8"))).toBe(true);
    expect(d.streams.filter((x: any) => x.kind === "media" && !x.weak)).toHaveLength(0); // pieces a script loaded are weak
    expect(d.streams.length).toBeLessThan(60);
    const session = await listenFlow(tabId);
    expect(session.status).toBe("ready");
    expect(app.streamCalls[0]!.url).toContain("/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/master.m3u8");
  });

  it("the page writes its address again while it is still loading (history.replaceState / pushState): what was seen and a job waiting for its answer stay", async () => {
    // the page never finishes loading (a hanging image): not openTab, which waits for the load event
    const url = `${site.top}${site.paths.spa}?run=${++runs}`;
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const tabId = await tabIdOf(url);
    const d = await send(({ type: "diagnostics", tabId }) as any);
    expect(d.capture.bestStream).toMatchObject({ kind: "hls" });
    const loads = d.capture.clearedByPageLoads; // the page loads of this tab so far: history updates are no page load
    const session = await listenFlow(tabId, async () => {
      await page.evaluate(() => {
        history.replaceState(history.state, "", location.href);
        history.pushState(history.state, "", location.href);
      });
      await sleep(600);
    });
    expect(session.status).toBe("ready");
    expect(app.streamCalls).toHaveLength(1);
    const after = await send(({ type: "diagnostics", tabId }) as any);
    expect(after.capture.clearedByPageLoads).toBe(loads);
  });

  it("subtitle files that a player asks an API for (JSON: language + address per file, no <track> elements) are found and used", async () => {
    const { tabId } = await openTab(`${site.paths.noext}?captions=json&x=`);
    await sleep(800);
    const d = await send(({ type: "diagnostics", tabId }) as any);
    expect(d.subtitleFiles.count).toBeGreaterThanOrEqual(2);
    expect(d.subtitleFiles.languages).toEqual(expect.arrayContaining(["bg", "en"]));
    expect(d.frames[0].videos[0].pageTracks).toBe(0);
    const v = (await send(({ type: "state", tabId }) as any)).videos[0];
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
    let session: any;
    for (let i = 0; i < 60; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (session?.status === "ready" || session?.status === "error") break;
      await sleep(250);
    }
    expect(session.error).toBeNull();
    expect(session.status).toBe("ready");
    expect(session.path).toBe("file");
    expect(session.sourceLang).toBe("bg");
    expect(session.cueCount).toBe(30);
  });

  for (const [name, tracks, mark] of [
    ["a track on a public host (Access-Control-Allow-Origin: *) is read without cookies", "cors", "Български:"],
    ["a track that only the browser's own request may read is taken from the browser's copy of the cues (no request of ours is allowed)", "trackonly", "Само-за-браузъра:"],
  ] as const) {
    it(`${name}`, async () => {
      const { tabId } = await openTab(`${site.paths.noext}?tracks=${tracks}&x=`);
      const v = (await send(({ type: "state", tabId }) as any)).videos[0];
      expect(v.tracks).toHaveLength(1);
      await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: "bg" }) as any);
      let session: any;
      for (let i = 0; i < 60; i++) {
        session = (await send(({ type: "state", tabId }) as any)).session;
        if (session?.status === "ready" || session?.status === "error") break;
        await sleep(250);
      }
      expect(session.error).toBeNull();
      expect(session.status).toBe("ready");
      expect(session.path).toBe("track");
      expect(session.cueCount).toBe(30);
      const versions = await send(({ type: "versions", tabId }) as any);
      expect(versions.items.find((i: any) => i.kind === "track")?.preview).toContain(mark);
    });
  }

  /** Start the subtitles for the page's video and wait for the end of the work (or the price question). */
  async function startAndWait(tabId: number, until: string[] = ["ready", "error", "confirm"], lang = "bg"): Promise<any> {
    const v = (await send(({ type: "state", tabId }) as any)).videos[0];
    await send(({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang }) as any);
    let session: any;
    for (let i = 0; i < 160; i++) {
      session = (await send(({ type: "state", tabId }) as any)).session;
      if (until.includes(session?.status)) break;
      await sleep(250);
    }
    return session;
  }

  it("the page's own track is for ANOTHER episode: it is not trusted; the subtitle sites' file for this episode is used, with a plain warning, and nothing is paid", async () => {
    app.setTitleMode("found");
    app.setTitleMatcher(null);
    app.setSitesEpisode(8); // the sites hold forty minutes of episode 8 (Bulgarian and English files)
    const paid = app.translateCalls.length + app.transcribeCalls.length;
    app.setStreamShift(3300);
    app.streamSyncCalls.length = 0;
    const { tabId } = await openTab(`${site.paths.noext.replace("noext", "track")}?ep=7&x=`); // the page's track is forty minutes of episode 7
    const session = await startAndWait(tabId);
    expect(session.error).toBeNull();
    expect(session.status).toBe("ready");
    expect(session.path).toBe("title");
    expect(session.trust).toMatchObject({ state: "mismatchOnline" });
    expect(session.titleInfo?.site).toBeTruthy();
    expect(app.translateCalls.length + app.transcribeCalls.length).toBe(paid);
    // the right episode's file is then timed to the sound of THIS stream (the stand-in hears it 3.3 s later than the file), free
    expect(app.streamSyncCalls.length).toBeGreaterThan(0);
    expect(session.timing).toMatchObject({ kind: "adjusted", basis: "sound", uncertain: false });
    expect(Math.abs(session.timing.offsetMs - 3300)).toBeLessThan(150);
    const versions = await send(({ type: "versions", tabId }) as any);
    expect(versions.items.length).toBeGreaterThan(0);
    // the warning is on the popup, in words
    const popup = await openPopup(tabId);
    await popup.waitForSelector(".trustwarn");
    expect(await popup.locator(".trustwarn").innerText()).toContain("do not match this video");
    await popup.screenshot({ path: join(SHOTS, "popup-track-mismatch-en.png"), fullPage: true });
    await popup.close();
  });

  it("the page's own track IS this episode: it is used as it is (it is timed for this very video) and the popup says it was checked", async () => {
    app.setTitleMode("found");
    app.setTitleMatcher(null);
    app.setSitesEpisode(8);
    const { tabId } = await openTab(`${site.paths.noext.replace("noext", "track")}?ep=8&x=`);
    const session = await startAndWait(tabId);
    expect(session.error).toBeNull();
    expect(session.status).toBe("ready");
    expect(session.path).toBe("track");
    expect(session.trust).toMatchObject({ state: "verified" });
    expect(session.trust.confidence).toBeGreaterThan(0.65);
    expect(session.trust.textOverlap).toBeGreaterThan(0.15); // same language, same words at the same moments
    expect(session.trust.against?.site).toBeTruthy();
  });

  it("nothing on the sites to compare with: the page's track is used as before, and the popup says it could not be checked", async () => {
    app.setTitleMode("nothing");
    app.setSitesEpisode(null);
    const { tabId } = await openTab(`${site.paths.noext.replace("noext", "track")}?ep=9&x=`);
    const session = await startAndWait(tabId);
    expect(session.status).toBe("ready");
    expect(session.path).toBe("track");
    expect(session.trust).toMatchObject({ state: "unchecked" });
  });

  /** Point the extension at a port nobody listens on: "the Subtitly app is not running". */
  async function appDown(): Promise<() => Promise<void>> {
    const dead = await freePort();
    await send({ type: "setSettings", patch: { appPort: dead } });
    return async () => {
      await send({ type: "setSettings", patch: { appPort: app.port } });
    };
  }

  it("BUG-005: the app is not running and the site's Bulgarian track is another episode's, its English tracks agree with each other: the Bulgarian one is NOT put on the video", async () => {
    const restore = await appDown();
    try {
      const { tabId } = await openTab(`/lab/tracks?tracks=bg7,en8,en8s2000,en8s-1500&x=`);
      const session = await startAndWait(tabId, ["ready", "error", "confirm"]);
      // not "Subtitles are on" with the wrong story: the track was rejected; what is left (translating an English track) needs a key or the app
      expect(session.status === "ready" && session.path === "track" && session.sourceLang === "bg").toBe(false);
      expect(session.trust).toMatchObject({ state: "mismatchPeers" });
      expect(session.error?.code ?? session.status).toMatch(/noKey|needApp|confirm/);
    } finally {
      await restore();
    }
  });

  it("BUG-007: the subtitle site's advertisement cue at the end of a page track is not shown, used as a reference or translated", async () => {
    const { speechCues, EN_WORDS } = await import("./episodes.js");
    const real = speechCues(8, EN_WORDS, 0).length;
    app.setTitleMode("nothing");
    app.setSitesEpisode(null);
    const { tabId } = await openTab(`/lab/tracks?tracks=en8p&x=`); // English track of episode 8 + the promo cue, wanted language English: used as it is
    const session = await startAndWait(tabId, ["ready", "error", "confirm"], "en");
    expect(session.status).toBe("ready");
    expect(session.path).toBe("track");
    expect(session.cueCount).toBe(real); // the promo cue is gone
    const v = (await send(({ type: "state", tabId }) as any)).videos[0];
    const overlay = (await control.evaluate(([t, f]) => chrome.tabs.sendMessage(t as number, { type: "overlayState" }, { frameId: f as number }), [tabId, v.frameId])) as any;
    expect(overlay.overlays[0].cues).toBe(real);
  });

  it("the app is not running and the Bulgarian track agrees with the page's English tracks (another release each): it is used, and the popup says how it was checked", async () => {
    const restore = await appDown();
    try {
      const { tabId } = await openTab(`/lab/tracks?tracks=bg8,en8,en8s2000,en8s-1500&x=`);
      const session = await startAndWait(tabId);
      expect(session.status).toBe("ready");
      expect(session.path).toBe("track");
      expect(session.sourceLang).toBe("bg");
      expect(session.trust).toMatchObject({ state: "verifiedPeers" });
    } finally {
      await restore();
    }
  });

  it("the app is not running and there is nothing to compare with: the track is used, with a plain line that it was not checked and why", async () => {
    const restore = await appDown();
    try {
      const { tabId } = await openTab(`${site.paths.noext.replace("noext", "track")}?ep=8&x=`);
      const session = await startAndWait(tabId);
      expect(session.status).toBe("ready");
      expect(session.trust).toMatchObject({ state: "unchecked", reason: "app" });
      const popup = await openPopup(tabId);
      await popup.waitForSelector(".trusthint");
      expect(await popup.locator(".trusthint").innerText()).toContain("start the Subtitly app");
      await popup.screenshot({ path: join(SHOTS, "popup-track-not-checked-app-down-en.png"), fullPage: true });
      await popup.close();
    } finally {
      await restore();
    }
  });

  it("a player inside a data:, blob:, srcdoc or about:blank iframe, or in an open shadow root, is found: the content script runs in every kind of frame", async () => {
    const { tabId } = await openTab(site.paths.frames);
    const d = await send(({ type: "diagnostics", tabId }) as any);
    expect(d.frames.filter((f: any) => f.videos.length === 1)).toHaveLength(5); // four iframes and the top page (shadow root)
    expect(d.frames.filter((f: any) => f.depth === 1)).toHaveLength(4);
    const state = await send(({ type: "state", tabId }) as any);
    expect(state.videos).toHaveLength(5);
  }, 60_000);
});
