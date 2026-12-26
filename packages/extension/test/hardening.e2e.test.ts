/**
 * "Any site", the hard shapes (hardening-site.ts), in a real Chromium browser: Edge, new-headless, a throwaway profile,
 * muted, nothing on screen; the real extension and a real helper on stand-ins (nothing paid, no network).
 *   strict Content-Security-Policy, a player two cross-origin iframes deep, a closed shadow root, a single-page site
 *   that plays the next video in the same element, fullscreen of the player's box / of the <video> itself / inside an
 *   iframe (the subtitles stay visible: the overlay is in the top layer), DRM (calm message, no listening), two videos.
 * Screenshots: packages/extension/screenshots/hardening-*.png
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { safeExtensionCopy } from "../scripts/safe-copy.mjs";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Page, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type FakeApp, startFakeApp } from "./fake-app.js";
import { type HardeningSite, startHardeningSite, testVideos } from "./hardening-site.js";
import { MEDIA, REPO } from "./test-media.js";
import { needTools } from "./tools.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..", "..");
// (never dist/ itself: the copy cannot reach the Subtitly app a person runs on this PC; see scripts/safe-copy.mjs)
const dist = safeExtensionCopy(join(repo, "packages", "extension", "dist"));
const SHOTS = join(repo, "packages", "extension", "screenshots");
const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => existsSync(p));
const DEV_ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";

/* eslint-disable @typescript-eslint/no-explicit-any */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
describe.runIf(process.platform === "win32" && needTools("hardening.e2e", [[!!EDGE, "Microsoft Edge"]]))("any site: the hard shapes (Edge, headless)", () => {
  let dir: string;
  let site: HardeningSite;
  let app: FakeApp;
  let ctx: BrowserContext;
  let control: Page;
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const send = <T = any>(msg: Record<string, unknown>): Promise<T> => control.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<T>;
  const tabIdOf = (url: string): Promise<number> => control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, url);
  const overlay = (tabId: number, frameId: number): Promise<any> => control.evaluate(([t, f]) => chrome.tabs.sendMessage(t, { type: "overlayState" }, { frameId: f }), [tabId, frameId] as const);

  async function open(path: string): Promise<{ page: Page; tabId: number }> {
    const page = await ctx.newPage();
    const url = `${site.top}${path}`;
    await page.goto(url);
    await page.waitForTimeout(1500);
    // the person pressed play (muted)
    await page.evaluate(() => {
      for (const f of [document, ...[...document.querySelectorAll("iframe")].map((i) => { try { return i.contentDocument; } catch { return null; } })]) for (const v of f?.querySelectorAll("video") ?? []) { (v as HTMLVideoElement).muted = true; void (v as HTMLVideoElement).play().catch(() => undefined); }
    });
    await page.waitForTimeout(1200);
    return { page, tabId: await tabIdOf(url) };
  }
  async function subtitles(tabId: number, pick = (vs: any[]) => vs[0], lang = "en"): Promise<{ v: any; session: any }> {
    let state: any;
    for (let i = 0; i < 30; i++) {
      state = await send({ type: "state", tabId });
      if (state.videos.length) break;
      await sleep(400);
    }
    const v = pick(state.videos);
    expect(v, JSON.stringify(state.videos)).toBeTruthy();
    await send({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang });
    let session: any;
    for (let i = 0; i < 80; i++) {
      session = (await send({ type: "state", tabId })).session;
      if (session?.status === "ready" || session?.status === "error") break;
      await sleep(250);
    }
    return { v, session };
  }

  beforeAll(async () => {
    await mkdir(join(REPO, ".tmp"), { recursive: true });
    dir = await mkdtemp(join(process.env.SUBTITLY_E2E_TMP || join(REPO, ".tmp"), "subtitly-hard-"));
    await mkdir(SHOTS, { recursive: true });
    site = await startHardeningSite(await testVideos(MEDIA));
    const { createServer } = await import("node:net");
    const port: number = await new Promise((r) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => r(p));
      });
    });
    app = await startFakeApp(dir, port);
    ctx = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: EDGE,
      headless: false,
      viewport: { width: 1000, height: 640 },
      args: ["--headless=new", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
    });
    control = await ctx.newPage();
    await control.goto(`chrome-extension://${DEV_ID}/options.html`);
    await send({ type: "setSettings", patch: { appPort: port, lang: "en" } });
  });

  afterAll(async () => {
    await ctx?.close().catch(() => undefined);
    await app?.stop().catch(() => undefined);
    await site?.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("a strict Content-Security-Policy page: the track is read and the subtitles are drawn", async () => {
    const { page, tabId } = await open("/csp.html");
    const { v, session } = await subtitles(tabId);
    expect(session.status).toBe("ready");
    await page.evaluate(() => { const x = document.getElementById("v") as HTMLVideoElement; x.pause(); x.currentTime = 5.2; });
    await sleep(600);
    const o = await overlay(tabId, v.frameId);
    expect(o.overlays[0]).toMatchObject({ shown: true, text: "Line 3 at 4 s" });
    await page.screenshot({ path: join(SHOTS, "hardening-csp.png") });
  });

  it("a player two cross-origin iframes deep", async () => {
    const { tabId } = await open("/nested.html");
    const { v, session } = await subtitles(tabId);
    expect(v.frameId).toBeGreaterThan(0);
    expect(v.frameUrl).toContain(site.deep);
    expect(session.status).toBe("ready");
    const o = await overlay(tabId, v.frameId);
    expect(o.overlays[0].shown).toBe(true);
  });

  it("a video inside a CLOSED shadow root of a web component", async () => {
    const { page, tabId } = await open("/shadow.html");
    await page.evaluate(() => { const x = (window as any).player(); x.muted = true; return x.play().catch(() => undefined); });
    const { v, session } = await subtitles(tabId);
    expect(session.status).toBe("ready");
    await page.evaluate(() => { const x = (window as any).player(); x.pause(); x.currentTime = 9.1; });
    await sleep(600);
    expect((await overlay(tabId, v.frameId)).overlays[0]).toMatchObject({ shown: true, text: "Line 5 at 8 s" });
    // BUG-202: the player's wrapper INSIDE the shadow root goes fullscreen (document.fullscreenElement is the host)
    await page.click("#fswrap");
    await sleep(900);
    expect((await overlay(tabId, v.frameId)).overlays[0]).toMatchObject({ shown: true, fullscreen: true, topLayer: true, text: "Line 5 at 8 s" });
    await page.screenshot({ path: join(SHOTS, "hardening-fullscreen-shadow.png") });
    await page.evaluate(() => document.exitFullscreen());
  });

  it("BUG-201: the background is stopped (as Chrome does after half a minute of quiet): the popup still has the subtitles, off/on and Later work", async () => {
    const { page, tabId } = await open("/csp.html");
    const { v, session } = await subtitles(tabId);
    expect(session.status).toBe("ready");
    await page.evaluate(() => { const x = document.getElementById("v") as HTMLVideoElement; x.pause(); x.currentTime = 7.1; });
    const cdp = await ctx.newCDPSession(control);
    await cdp.send("ServiceWorker.enable").catch(() => undefined);
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(1500);
    const after = await send({ type: "state", tabId });
    expect(after.session).toMatchObject({ status: "ready", videoId: v.id, path: "track" });
    expect(await send({ type: "overlay", tabId, on: false })).toMatchObject({ ok: true });
    await sleep(400);
    expect((await overlay(tabId, v.frameId)).overlays[0]).toMatchObject({ on: false, shown: false });
    await send({ type: "overlay", tabId, on: true });
    expect(await send({ type: "shift", tabId, deltaMs: 500 })).toMatchObject({ ok: true, shiftMs: 500 });
    expect((await overlay(tabId, v.frameId)).overlays[0]).toMatchObject({ shiftMs: 500 });
    // and once more, the shift survives a second stop
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(1500);
    expect((await send({ type: "state", tabId })).session).toMatchObject({ status: "ready", shiftMs: 500 });
  });

  it("a single-page site plays the next video in the same element: its subtitles come off and the popup says why", async () => {
    const { page, tabId } = await open("/swap.html");
    const { session } = await subtitles(tabId);
    expect(session.status).toBe("ready");
    await page.evaluate(() => (window as any).next());
    let s: any;
    for (let i = 0; i < 20; i++) {
      s = (await send({ type: "state", tabId })).session;
      if (s?.status === "idle") break;
      await sleep(300);
    }
    expect(s).toMatchObject({ status: "idle", ended: "videoChanged" });
  });

  it("fullscreen of the player's box, of the <video> itself, and inside an iframe: the subtitles stay on top", async () => {
    const { page, tabId } = await open("/fullscreen.html");
    const { v } = await subtitles(tabId);
    await page.evaluate(() => { const x = document.getElementById("v") as HTMLVideoElement; x.pause(); x.currentTime = 3.1; });
    for (const [button, shot] of [["#fsbox", "hardening-fullscreen-box.png"], ["#fsvideo", "hardening-fullscreen-video.png"]] as const) {
      await page.click(button);
      await sleep(900);
      const o = (await overlay(tabId, v.frameId)).overlays[0];
      expect(o, button).toMatchObject({ shown: true, fullscreen: true, topLayer: true, text: "Line 2 at 2 s" });
      await page.screenshot({ path: join(SHOTS, shot) });
      await page.evaluate(() => document.exitFullscreen());
      await sleep(500);
    }
    const f = await open("/fsframe.html");
    const r = await subtitles(f.tabId);
    expect(r.session.status).toBe("ready");
    await f.page.frameLocator("#f").locator("#fs").click();
    await sleep(900);
    const o = (await overlay(f.tabId, r.v.frameId)).overlays[0];
    expect(o).toMatchObject({ shown: true, fullscreen: true, topLayer: true });
    await f.page.screenshot({ path: join(SHOTS, "hardening-fullscreen-iframe.png") });
  });

  it("DRM: the video is known to be protected; no listening is offered, and the message says what is possible", async () => {
    app.setTitleMode("nothing");
    const { page, tabId } = await open("/drm.html");
    for (let i = 0; i < 20 && !(await page.evaluate(() => (window as any).drmReady)); i++) await sleep(250);
    expect(await page.evaluate(() => (window as any).drmReady)).toBe(true);
    await sleep(1500);
    const state = await send({ type: "state", tabId });
    expect(state.videos[0].drm).toBe(true);
    const { session } = await subtitles(tabId, (vs) => vs[0], "bg");
    expect(session).toMatchObject({ status: "error", error: { code: "drm" } });
    expect(app.streamCalls).toHaveLength(0);
  });

  it("BUG-206: an advert playing before the film is listed after the film's own video (the one with subtitles and a real length)", async () => {
    const { tabId } = await open("/advert.html");
    let state: any;
    for (let i = 0; i < 20; i++) {
      state = await send({ type: "state", tabId });
      if (state.videos.length >= 2) break;
      await sleep(400);
    }
    expect(state.videos.length, JSON.stringify(state.videos)).toBe(2);
    expect(state.videos[0]).toMatchObject({ visible: false });
    expect(state.videos[0].tracks.length).toBeGreaterThan(0);
    expect(state.videos[1].tracks).toHaveLength(0);
  });

  it("two videos on one page: both are offered, and the second one gets its own subtitles", async () => {
    const { tabId } = await open("/multi.html");
    const state = await send({ type: "state", tabId });
    expect(state.videos).toHaveLength(2);
    const { v, session } = await subtitles(tabId, (vs) => vs.find((x: any) => x.width === 480));
    expect(session.status).toBe("ready");
    expect(session.videoId).toBe(v.id);
  });
});
