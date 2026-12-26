/**
 * The real extension in a real Chromium engine (Microsoft Edge in new-headless mode: nothing is shown on screen),
 * against a local test site and the real helper/engine. Covers: the app learns the extension exists (last seen),
 * the fast path through a <track> translated by the app, an HLS subtitle rendition found by sniffing and
 * translated with the extension's OWN OpenRouter key (a real call, about 20 short lines), the plain-words error
 * when nothing can be read and no app runs, and the overlay text on the video. The ladder's new rung is covered with a
 * stand-in for the subtitle sites: search by the page's title, the editable title, the early/late buttons, "Try the next
 * one", timing against the page's own track, the price question before every paid step, and the two manual ways
 * (translate / make from the sound) whose results are versions that can be switched to and back from.
 */
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeExtensionCopy } from "../scripts/safe-copy.mjs";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Page, type Worker, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cue, writeVtt } from "@subtitly/core";
import { syntheticCues, testClip } from "./test-media.js";
import type { FindByTitleOptions, FindByTitleResult, TitleFound, TitleQuery } from "@subtitly/core/node";
import { type EngineDeps, type HelperHandle, type TitleSearchDeps, createRealDeps, setLivePrices, startHelper } from "@subtitly/helper";
import { PRODUCT_VERSION } from "./product-version.js";
import { needTools } from "./tools.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..", "..");
// (never dist/ itself: the copy cannot reach the Subtitly app a person runs on this PC; see scripts/safe-copy.mjs)
const dist = safeExtensionCopy(join(repo, "packages", "extension", "dist"));
const SHOTS = join(repo, "packages", "extension", "screenshots");
const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => existsSync(p));
const DEV_ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";

async function freePort(): Promise<number> {
  const { createServer: net } = await import("node:net");
  return new Promise((resolve) => {
    const s = net();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

describe.runIf(process.platform === "win32" && needTools("extension.e2e", [[!!EDGE, "Microsoft Edge"]]))("Subtitly extension in Edge (headless)", () => {
  let dir: string;
  let site: Server;
  let siteUrl: string;
  let ctx: BrowserContext;
  let sw: Worker;
  let control: Page; // an extension page: the service worker cannot message itself
  let helper: HelperHandle | undefined;
  let helperPort: number;

  // a clip drawn by ffmpeg and made-up dialogue (test-media.ts): runs anywhere, in CI and in the public repository
  let clip = "";

  /** What the app was asked to translate (the model call itself is a local stand-in: this test never spends money). */
  const translateCalls: { from: string | undefined; to: string; n: number }[] = [];
  /** What the subtitle sites (a local stand-in, no network) were asked, and what is behind them. */
  const titleCalls: { q: TitleQuery; o: FindByTitleOptions }[] = [];
  const transcribeCalls: number[] = [];
  let titleMode: "nothing" | "found" = "nothing";
  // the stream's sound (a stand-in: the dialogue of the fake sites' files, heard `streamShiftMs` later; null = the stream cannot be read)
  const streamSyncCalls: Array<{ url: string; headers: string | undefined; startSec: number }> = [];
  let streamShiftMs: number | null = 3200;
  // who speaks when: irregular, like real dialogue (a perfectly regular rhythm cannot be lined up with sound)
  const fakeStarts = (() => {
    let t = 0;
    let x = 12345;
    return Array.from({ length: 40 }, () => {
      const at = t;
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      t += 1800 + (x % 3400);
      return at;
    });
  })();
  const bgLines = (tag: string): Cue[] => Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: fakeStarts[i]!, end: fakeStarts[i]! + 1700, text: `${tag}: Здравей, Елиът, къде беше цяла нощ? ${i}
Чакам те тук от часове` }));
  const fakeCands = [
    { id: "a", provider: "sab-bz", providerName: "Subs.Sab.bz", lang: "bg", name: "Mr. Robot - 02x08", downloads: 12124, episode: 8 },
    { id: "b", provider: "subsunacs", providerName: "Subsunacs", lang: "bg", name: "Mr. Robot - 02 - Complete Season", downloads: 7185, episode: undefined },
    { id: "c", provider: "opensubtitles-legacy", providerName: "OpenSubtitles", lang: "en", name: "Mr.Robot.S02E08.HDTV.x264-FLEET.srt", downloads: 8662, episode: 8 },
  ];
  const fakeFound = (c: (typeof fakeCands)[number], o: FindByTitleOptions, target: string): TitleFound => {
    const cues = c.lang === "en" ? Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: fakeStarts[i]!, end: fakeStarts[i]! + 1700, text: `English line number ${i} of the episode
and a second line` })) : bgLines(c.id);
    const withRef = Boolean(o.reference?.length);
    return {
      key: `${c.provider}:${c.id}`,
      candidate: { ...c, fingerprintMatch: false, idMatch: true, hearingImpaired: false, machineTranslated: false, score: 1, releaseMatch: 0, tier: "target", sourceRank: -1, reasons: [], downloadUrl: "x" },
      source: { provider: c.provider, providerName: c.providerName, name: c.name, downloadUrl: "x", pageUrl: `https://subs.example/${c.id}` },
      lang: c.lang,
      languageMeasured: true,
      needsTranslation: c.lang !== target,
      cues,
      srt: "",
      clean: {},
      timingUncertain: !withRef,
      timingBasis: withRef ? "reference" : "none",
      coverageOk: true,
      ...(withRef ? { sync: { applied: true, alreadyInSync: false, estimate: { offsetMs: 3200, ratio: 1, confidence: 0.9 } } } : {}),
    } as unknown as TitleFound;
  };
  const fakeTitle: TitleSearchDeps = {
    async find(q, o) {
      titleCalls.push({ q, o });
      const all = titleMode === "found" ? fakeCands : [];
      const want = o.only ? all.filter((c) => o.only!.includes(`${c.provider}:${c.id}`)) : o.fetchAll ? all.slice(0, o.maxDownloads ?? 4) : all.slice(0, 1);
      const found = want.map((c) => fakeFound(c, o, o.targetLang));
      return {
        searchedAt: new Date().toISOString(),
        outcome: found.length ? "found" : "nothing-found",
        query: { ...q, kind: q.season !== undefined ? "episode" : "movie" },
        search: { identity: { imdbId: "tt4158110", title: "Mr. Robot", kind: "episode", via: "title" }, reports: [{ provider: "fake", name: "Subtitle sites (stand-in)", status: "ok", count: all.length, ms: 1 }], candidates: all.map((c) => ({ ...fakeFound(c, o, o.targetLang).candidate })) },
        found,
        tried: found.map((f) => ({ provider: f.candidate.provider, name: f.candidate.name, ok: true })),
        ...(found[0] ? { best: found[0] } : {}),
      } as unknown as FindByTitleResult;
    },
    async prepare(c, _s, o) {
      return fakeFound(fakeCands.find((x) => x.id === c.id)!, o as FindByTitleOptions, o.targetLang);
    },
  };

  async function startApp(): Promise<void> {
    const home = join(dir, `home-${Date.now()}`);
    const env = { ...process.env, SUBTITLY_HOME: home, SUBTITLY_PORT: String(helperPort), SUBTITLY_WORK_DIR: join(dir, "work"), SUBTITLY_OUTPUT_DIR: join(dir, "out") } as NodeJS.ProcessEnv;
    const real = createRealDeps({ getKey: async () => undefined, settings: () => helper!.settings.get(), cacheDir: join(home, "cache"), workDir: join(dir, "work"), env });
    const deps: EngineDeps = {
      ...real,
      // the app checks the key before it downloads anything paid (BUG-294); the paid calls here are stand-ins, so there is one
      hasKey: async () => true,
      // the real job engine runs; only the paid model call is replaced by one that returns Cyrillic text at once
      translate: async (p) => {
        translateCalls.push({ from: p.from, to: p.to, n: p.cues.length });
        return { cues: p.cues.map((c) => ({ ...c, text: `Превод: ${c.text}` })), costUsd: 0, warnings: [] };
      },
      // listening to the sound is a stand-in too: English lines, no money
      transcribe: async () => {
        transcribeCalls.push(Date.now());
        return { cues: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `Heard line ${i}` })), words: [], language: "en" };
      },
    };
    const streamSync = {
      async window(url: string, headers: string | undefined, startSec: number, durSec: number) {
        streamSyncCalls.push({ url, headers, startSec });
        if (streamShiftMs === null) throw new Error("the stream refused");
        const frameMs = 20;
        const values = new Float32Array(Math.floor((durSec * 1000) / frameMs)).fill(0.04);
        for (let i = 0; i < 40; i++) {
          const a = Math.round((fakeStarts[i]! + 100 + streamShiftMs - startSec * 1000) / frameMs);
          const b = Math.round((fakeStarts[i]! + 1600 + streamShiftMs - startSec * 1000) / frameMs);
          for (let k = Math.max(0, a); k < Math.min(values.length, b); k++) values[k] = 0.9;
        }
        return { startSec, frameMs, values };
      },
    };
    helper = await startHelper({ env, deps, titleSearch: fakeTitle, streamSync, launch: { file: process.execPath, args: [] }, keyLoad: { searchFrom: [], env: {} }, refreshIntegrations: false, setup: { platform: "linux" } });
    // pretend the app is connected to OpenRouter (nothing is ever sent with this key)
    await helper.keys.save("sk-or-e2e-fake-key-0000").catch(() => undefined);
  }

  const tabIdOf = (url: string): Promise<number> => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? -1, url);
  const send = <T = unknown>(msg: Record<string, unknown>): Promise<T> => control.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<T>;
  const setSettings = (patch: Record<string, unknown>): Promise<unknown> => send({ type: "setSettings", patch });

  async function openPopup(tabId: number, width = 360): Promise<Page> {
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width, height: 640 });
    await popup.goto(`chrome-extension://${DEV_ID}/popup.html?tabId=${tabId}&w=${width}`);
    return popup;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-ext-"));
    await mkdir(SHOTS, { recursive: true });
    helperPort = await freePort();
    clip = testClip();
    const cues = syntheticCues();
    const vtt20 = writeVtt(cues.slice(0, 20));
    const vttAll = writeVtt(cues);
    const vttEnB = writeVtt(cues.slice(3, 24));
    // N1's page: an English track of its own (no translation of it is cached by an earlier test), the whole minute long
    const vttEnC = writeVtt(cues.slice(1, 60));
    const germanLines = ["Wohin gehst du so spät noch?", "Ich gehe nur ein wenig spazieren.", "Zu Hause gibt es nichts zu tun.", "Warum ruhst du dich nicht aus?", "Das kann ich nicht, ich muss das heute Abend fertig machen.", "Dann geh jetzt schlafen."];
    const vttDe = writeVtt(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, start: i * 2500, end: i * 2500 + 2000, text: germanLines[i % germanLines.length] as string })));
    const master = "#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"s\",NAME=\"English\",LANGUAGE=\"en\",DEFAULT=YES,URI=\"subs/en.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,SUBTITLES=\"s\"\nvideo.m3u8\n";
    const media = "#EXTM3U\n#EXT-X-TARGETDURATION:60\n#EXTINF:60.0,\nseg0.vtt\n#EXT-X-ENDLIST\n";
    const page = (extra: string, withTrack: boolean): string =>
      `<!doctype html><meta charset="utf-8"><title>The Test Film - Part 1</title><body style="margin:0;background:#111;color:#eee;font:16px sans-serif"><p style="margin:12px">Test page</p><video id="v" src="/clip.mp4" width="960" height="540" muted controls playsinline>${withTrack ? '<track kind="subtitles" srclang="en" label="English" src="/en.vtt" default>' : ""}</video>${extra}</body>`;
    // a streaming page whose tab title says what the video is; with a track it is the timing reference for a found file
    const titled = (title: string, track?: string): string =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0;background:#111;color:#eee;font:16px sans-serif"><p style="margin:12px">Test page</p><video id="v" src="/clip.mp4" width="960" height="540" muted controls playsinline>${track ? `<track kind="subtitles" srclang="en" label="English" src="${track}" default>` : ""}</video></body>`;
    // the page's own English track: the same dialogue as the sites' files (the same episode), a release half a second off
    const vttRef = writeVtt(fakeStarts.map((at, i) => ({ id: i + 1, start: at + 500, end: at + 2200, text: `The page's own English caption number ${i}` })));
    site = createServer((req, res) => {
      const url = (req.url || "/").split("?")[0] as string;
      const text = (body: string, type: string): void => void res.writeHead(200, { "Content-Type": type, "Access-Control-Allow-Origin": "*" }).end(body);
      if (url === "/track.html") return text(page("", true), "text/html; charset=utf-8");
      // a different English track than track.html's, so the app's cached translation of that one is not reused here
      if (url === "/tracks.html") return text(page("", false).replace("</video>", '<track kind="subtitles" srclang="en" label="English" src="/en-b.vtt" default><track kind="subtitles" srclang="de" label="Deutsch" src="/de.vtt"></video>'), "text/html; charset=utf-8");
      if (url === "/en-b.vtt") return text(vttEnB, "text/vtt; charset=utf-8");
      if (url === "/dear.html") return text(page("", false).replace("</video>", '<track kind="subtitles" srclang="en" label="English" src="/en-c.vtt" default></video>'), "text/html; charset=utf-8");
      if (url === "/en-c.vtt") return text(vttEnC, "text/vtt; charset=utf-8");
      if (url === "/de.vtt") return text(vttDe, "text/vtt; charset=utf-8");
      if (url === "/hls.html") return text(page("<script>fetch('/hls/master.m3u8').then(r=>r.text())</script>", false), "text/html; charset=utf-8");
      if (url === "/bare.html") return text(page("", false), "text/html; charset=utf-8");
      if (url === "/ep.html") return text(titled("Mr. Robot - Season 2 Episode 8 - StreamSite"), "text/html; charset=utf-8");
      if (url === "/ep-ref.html") return text(titled("Mr. Robot S2E8 | StreamSite", "/ref.vtt"), "text/html; charset=utf-8");
      if (url === "/ref.vtt") return text(vttRef, "text/vtt; charset=utf-8");
      // no address for the video at all (the player draws it some other way): only the page's own track to go by
      if (url === "/ep-ref-nostream.html") return text(titled("Mr. Robot S2E8 | StreamSite", "/ref.vtt").replace(' src="/clip.mp4"', ""), "text/html; charset=utf-8");
      if (url === "/en.vtt") return text(vtt20, "text/vtt; charset=utf-8");
      if (url === "/hls/master.m3u8") return text(master, "application/vnd.apple.mpegurl");
      if (url === "/hls/subs/en.m3u8") return text(media, "application/vnd.apple.mpegurl");
      if (url === "/hls/subs/seg0.vtt") return text(vttAll.split("\n\n").slice(0, 22).join("\n\n"), "text/vtt");
      if (url === "/clip.mp4") {
        void stat(clip).then((st) => {
          const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
          const start = range?.[1] ? Number(range[1]) : 0;
          const end = range?.[2] ? Number(range[2]) : st.size - 1;
          res.writeHead(range ? 206 : 200, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": end - start + 1, ...(range ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}) });
          createReadStream(clip, { start, end }).pipe(res);
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}`;

    ctx = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: EDGE,
      headless: false,
      viewport: { width: 1100, height: 760 },
      args: ["--headless=new", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--autoplay-policy=no-user-gesture-required", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
    });
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker", { timeout: 30_000 }));
    control = await ctx.newPage();
    await control.goto(`chrome-extension://${DEV_ID}/options.html`);
    await startApp();
    await send({ type: "setSettings", patch: { appPort: helperPort } }); // the test app is not on the default port
    // the extension was installed before the app ran: its next ping (the popup asks for one) finds the app
  }, 180_000);

  afterAll(async () => {
    await ctx?.close().catch(() => undefined);
    await helper?.stop().catch(() => undefined);
    await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("loads with the fixed id the app trusts, and the app learns it exists (last seen)", async () => {
    expect(new URL(sw.url()).host).toBe(DEV_ID);
    expect(helper!.settings.get().extension.lastSeen).toBe(0);
    const state = await send({ type: "ping" });
    expect(state).toMatchObject({ up: true });
    const e = helper!.settings.get().extension;
    expect(e.lastSeen).toBeGreaterThan(0);
    expect(e.version).toBe(PRODUCT_VERSION);
    expect(e.browser).toBe("Edge");
  });

  const goAhead = async (popup: Page): Promise<void> => {
    await popup.getByRole("button", { name: "Go ahead" }).click();
  };

  it("track path: finds the page's <track>, shows the price and waits, then the app translates it and our overlay shows Bulgarian over the video", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/track.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/track.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "nothing";
    translateCalls.length = 0;
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.screenshot({ path: join(SHOTS, "popup-idle-en.png") });
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    // the page has an English track only: translating it costs money, so the price comes first and nothing runs
    await popup.waitForSelector("text=This needs your OK", { timeout: 20_000 });
    await popup.screenshot({ path: join(SHOTS, "popup-confirm-en.png") });
    expect(await popup.locator(".confirm").innerText()).toMatch(/English subtitles costs (about|less than) .*€|€/);
    await popup.waitForTimeout(1500);
    expect(translateCalls).toHaveLength(0);
    await goAhead(popup);
    try {
      await popup.waitForSelector("text=Subtitles are on", { timeout: 90_000 });
    } catch (e) {
      console.log("POPUP TEXT:", (await popup.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 600), JSON.stringify(helper!.jobs.list().map((j) => ({ s: j.state, e: j.error, st: j.steps.map((x) => x.state) }))));
      await popup.screenshot({ path: join(SHOTS, "debug-popup.png") });
      throw e;
    }
    await popup.screenshot({ path: join(SHOTS, "popup-ready-en.png") });
    expect(await popup.locator("details").textContent()).toContain("Found subtitles on the page");
    expect(translateCalls).toHaveLength(1);
    // N1: the yes went to the app together with the price the popup showed
    expect(helper!.jobs.list().find((j) => j.source === "extension" && j.state === "done" && String(j.input.pageUrl ?? "").includes("/track.html"))?.approvedUsd).toBeGreaterThan(0);

    await page.evaluate(() => {
      const v = document.getElementById("v") as HTMLVideoElement;
      v.pause();
      v.currentTime = 2.2; // "Ah, your horse, it win" is on screen here
    });
    await page.waitForTimeout(800);
    const overlay = await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string; cues: number }[] }, tabId);
    expect(overlay.overlays).toHaveLength(1);
    expect(overlay.overlays[0]!.cues).toBeGreaterThan(10);
    expect(overlay.overlays[0]!.text).toMatch(/[Ѐ-ӿ]/); // Cyrillic: translated, on the video
    await page.screenshot({ path: join(SHOTS, "page-with-subtitles.png") });
    // the app did the work and counted it
    const job = helper!.jobs.list().find((j) => j.source === "extension");
    expect(job).toMatchObject({ state: "done", route: "translate", input: { kind: "cues" } });

    // turn off / on
    await popup.getByRole("button", { name: "Turn off" }).click();
    await popup.waitForSelector("text=Turn on");
    await popup.close();
    await page.close();
  }, 150_000);

  it("the answer 'Not now' to the price stops everything: nothing is spent and no subtitles appear", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/track.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/track.html`);
    await setSettings({ lang: "de", uiLang: "en" });
    translateCalls.length = 0;
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=This needs your OK", { timeout: 20_000 });
    await popup.getByRole("button", { name: "Not now" }).click();
    await popup.waitForSelector(".confirm", { state: "detached" });
    await popup.waitForTimeout(1500);
    expect(translateCalls).toHaveLength(0);
    expect(await popup.locator("text=Subtitles are on").count()).toBe(0);
    expect(await popup.getByRole("button", { name: "Subtitles", exact: true }).isEnabled()).toBe(true);
    await setSettings({ lang: "bg" });
    await popup.close();
    await page.close();
  }, 60_000);

  it("N1: the yes goes to the app with the price the person saw; a step that costs more shows the new price and asks again", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/dear.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/dear.html`);
    await setSettings({ lang: "fr", uiLang: "en" });
    titleMode = "nothing";
    translateCalls.length = 0;
    const before = helper!.settings.get().translationModel;
    const popup = await openPopup(tabId);
    try {
      await popup.waitForSelector("text=Video found");
      await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
      await popup.waitForSelector("text=This needs your OK", { timeout: 20_000 });
      // while the card is up, the model in the app becomes a far dearer one: the step now costs more than the most the card
      // showed (the yes covers "at most" 1.5 x the price, at least about a cent, so this one-minute page needs a big rise)
      await helper!.settings.update({ translationModel: "google/gemini-3.8-flash" });
      // (dear enough to pass the yes many times over, and still under the monthly limit: since 0.2.11 the price of a
      // translation whose text is in hand also carries the fixed part of every translation)
      setLivePrices({ "google/gemini-3.8-flash": 100 });
      await goAhead(popup);
      await popup.waitForSelector("text=This costs more than the price shown before", { timeout: 30_000 });
      expect(translateCalls).toHaveLength(0); // the first yes spent nothing
      const dear = () => helper!.jobs.list().filter((j) => j.source === "extension" && String(j.input.pageUrl ?? "").includes("/dear.html"));
      const first = dear().find((j) => j.state === "error")!;
      expect(first.approvedUsd).toBeGreaterThan(0);
      expect(first.error?.code).toBe("confirmPaid");
      await popup.screenshot({ path: join(SHOTS, "popup-confirm-higher-en.png") });
      await goAhead(popup);
      await popup.waitForSelector("text=Subtitles are on", { timeout: 90_000 });
      expect(translateCalls).toHaveLength(1);
      const second = dear().find((j) => j.state === "done")!;
      expect(second.state).toBe("done");
      expect(second.approvedUsd!).toBeGreaterThan(first.approvedUsd! * 1.05);
    } finally {
      setLivePrices({});
      await helper!.settings.update({ translationModel: before });
      await setSettings({ lang: "bg" });
      await popup.close();
      await page.close();
    }
  }, 150_000);

  it("version picker: Details lists the page's other subtitle sources with two lines each, and 'Use this' re-runs with the one chosen (after the price)", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/tracks.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/tracks.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "nothing";
    translateCalls.length = 0;
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=This needs your OK", { timeout: 20_000 });
    await goAhead(popup);
    await popup.waitForSelector("text=Subtitles are on", { timeout: 60_000 });
    // the page has no Bulgarian: its English track is used and the app translates it
    expect(translateCalls.at(-1)).toMatchObject({ from: "en", to: "bg" });

    // Details stays open once the person opens it (the popup refreshes itself every few seconds)
    await popup.locator("summary").click();
    await popup.waitForSelector("#usingtext");
    await popup.waitForTimeout(3200);
    expect(await popup.locator("details").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
    expect(await popup.locator("#usingtext").innerText()).toBe("English · Captions on the page · translated");

    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".versions .ver");
    const rows = await popup.locator(".versions .ver").evaluateAll((els) =>
      els.map((e) => ({ name: e.querySelector("strong")?.textContent, current: e.classList.contains("now"), hint: e.querySelector(".fit")?.textContent, preview: e.querySelector(".preview")?.textContent ?? "" })),
    );
    // the one in use first, then the other track the page offers
    expect(rows.map((r) => [r.name, r.current])).toEqual([
      ["English", true],
      ["German", false],
    ]);
    expect(rows[0]!.preview.split("\n")).toHaveLength(2);
    expect(rows[0]).toMatchObject({ hint: "Translated for you" });
    expect(rows[1]).toMatchObject({ hint: "Will be translated for you" });
    expect(rows[1]!.preview).toMatch(/Wohin|Ich gehe|Zu Hause|Warum|Das kann|Dann geh/); // real German dialogue from the middle of the track
    // the sites were asked by title and had nothing: the list says so
    expect(await popup.locator(".versions").innerText()).toContain("Nothing was found on the subtitle sites for this title.");
    // the two manual ways: the English subtitles are already the ones in use (translated), so only listening is offered
    expect(await popup.locator(".ways button.way").allInnerTexts()).toEqual(["Make subtitles from the sound"]);
    await popup.screenshot({ path: join(SHOTS, "popup-versions-en.png"), fullPage: true });

    // choose German: the price first, then the app translates from German and the overlay shows Cyrillic again
    await popup.locator(".versions .ver").nth(1).getByRole("button", { name: "Use this" }).click();
    await popup.waitForSelector("text=This needs your OK", { timeout: 20_000 });
    await goAhead(popup);
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 60_000 }).toBe("German · Captions on the page · translated");
    expect(translateCalls.at(-1)).toMatchObject({ from: "de", to: "bg" });
    await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).pause(), ((document.getElementById("v") as HTMLVideoElement).currentTime = 3)));
    await page.waitForTimeout(800);
    const o = await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string }[] }, tabId);
    expect(o.overlays[0]?.text).toMatch(/[Ѐ-ӿ]/);
    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".versions .ver");
    expect(await popup.locator(".versions .ver.now strong").innerText()).toBe("German");
    // back to English: it was translated already, so it is instant and free
    const calls = translateCalls.length;
    await popup.locator(".versions .ver").nth(1).getByRole("button", { name: "Use this" }).click();
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 20_000 }).toBe("English · Captions on the page · translated");
    expect(translateCalls).toHaveLength(calls);
    await popup.close();
    await page.close();
  }, 180_000);

  it("title search: the tab title is understood, the free sites are searched, a Bulgarian human-made file is on the video for nothing; the title can be corrected; early/late; 'Try the next one'", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/ep.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/ep.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "found";
    titleCalls.length = 0;
    translateCalls.length = 0;
    streamShiftMs = null; // the stream cannot be read here, so the timing stays unchecked: the early / later buttons are this test's subject
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    // before anything is pressed Details already says what the page was understood to be
    await popup.locator("summary").click();
    expect(await popup.locator("#pageline").innerText()).toContain("Mr. Robot · season 2 · episode 8");
    await popup.screenshot({ path: join(SHOTS, "popup-page-understood-en.png") });
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 40_000 });
    await popup.locator("summary").click();
    // free: no question, no translation; the search was asked for exactly this episode in the app's language
    expect(translateCalls).toHaveLength(0);
    expect(await popup.locator(".confirm").count()).toBe(0);
    expect(titleCalls[0]!.q).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
    expect(titleCalls[0]!.o.targetLang).toBe("bg");
    expect(titleCalls[0]!.o.reference).toBeUndefined(); // the page has no track of its own
    expect(await popup.locator("#usingtext").innerText()).toBe("Bulgarian · Subs.Sab.bz · found by title · Already in your language");
    expect(await popup.locator("details").textContent()).toContain("Searching the subtitle sites by title");
    // no track to time it against: the early / later buttons are prominent
    await popup.waitForSelector(".nudge");
    await popup.screenshot({ path: join(SHOTS, "popup-title-found-en.png"), fullPage: true });
    await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).pause(), ((document.getElementById("v") as HTMLVideoElement).currentTime = 3.2)));
    await page.waitForTimeout(700);
    const shown = async (): Promise<{ text: string; shiftMs: number }> => (await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string; shiftMs: number }[] }, tabId)).overlays[0]!;
    expect((await shown()).text).toContain("a: Здравей");
    await popup.getByRole("button", { name: "Later" }).click();
    await popup.waitForSelector("text=Now: +0.5 s");
    expect((await shown()).shiftMs).toBe(500);
    await popup.getByRole("button", { name: "Earlier" }).click();
    await popup.getByRole("button", { name: "Earlier" }).click();
    await popup.waitForSelector("text=Now: −0.5 s");
    expect((await shown()).shiftMs).toBe(-500);

    // "Try the next one": the second Bulgarian file
    await popup.getByRole("button", { name: "Try the next one" }).click();
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 30_000 }).toContain("Subsunacs");
    await page.waitForTimeout(500);
    expect((await shown()).text).toContain("b: Здравей");
    expect((await shown()).shiftMs).toBe(0);

    // the version list: everything the sites have, with fit hints and two-line previews
    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".versions .ver", { timeout: 30_000 });
    await popup.waitForFunction(() => document.querySelectorAll(".versions .ver").length >= 3, undefined, { timeout: 30_000 });
    const rows = await popup.locator(".versions .ver").evaluateAll((els) => els.map((e) => ({ name: e.querySelector("strong")?.textContent, site: e.querySelector(".site")?.textContent, current: e.classList.contains("now"), hint: e.querySelector(".fit")?.textContent ?? "", preview: e.querySelector(".preview")?.textContent ?? "" })));
    expect(rows.map((r) => [r.name, r.site, r.current])).toEqual([
      ["Bulgarian", "Subsunacs", true],
      ["Bulgarian", "Subs.Sab.bz", false],
      ["English", "OpenSubtitles", false],
    ]);
    expect(rows[1]!.hint).toContain("Made for this episode");
    expect(rows[0]!.hint).toContain("From a season pack");
    expect(rows[1]!.hint).toContain("12,124 downloads");
    expect(rows[1]!.preview.split("\n")).toHaveLength(2);
    expect(rows[2]!.hint).toContain("Will be translated for you");
    await popup.screenshot({ path: join(SHOTS, "popup-title-versions-en.png"), fullPage: true });

    // wrong guess? the pencil: correct the episode and search again; the sites are asked again with the correction
    await popup.getByRole("button", { name: "Correct the title" }).click();
    await popup.locator("#pe-episode").fill("9");
    await popup.screenshot({ path: join(SHOTS, "popup-title-edit-en.png"), fullPage: true });
    titleCalls.length = 0;
    await popup.getByRole("button", { name: "Search again" }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 40_000 });
    expect(titleCalls[0]!.q).toMatchObject({ title: "Mr. Robot", season: 2, episode: 9 });
    await expect.poll(() => popup.locator("#pageline").innerText(), { timeout: 10_000 }).toContain("episode 9"); // the line follows the corrected title a moment later
    // and the search found things again: the candidates are shown without asking
    await popup.waitForSelector(".versions .ver", { timeout: 30_000 });
    // no browser tab was opened by "Search elsewhere"
    expect(ctx.pages().filter((p) => /opensubtitles|google/.test(p.url()))).toHaveLength(0);
    await popup.close();
    await page.close();
  }, 180_000);

  it("no stream to listen to: the page's English track is the timing reference, but a shift taken from a track is never shown as checked (early / later buttons)", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/ep-ref-nostream.html`);
    const tabId = await tabIdOf(`${siteUrl}/ep-ref-nostream.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "found";
    titleCalls.length = 0;
    streamSyncCalls.length = 0;
    translateCalls.length = 0;
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 40_000 });
    expect(streamSyncCalls).toHaveLength(0); // nothing to listen to
    expect(await popup.locator(".timing.ok").count()).toBe(0); // not "checked"
    expect(await popup.locator(".nudge").count()).toBe(1);
    expect(await popup.locator(".nudge").innerText()).toContain("Subtitles early or late?");
    await popup.close();
    await page.close();
  });

  it("the stream cannot be read: the found file stays as found, the early / later buttons are offered, and nothing is claimed", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/ep-ref.html?refused=1`);
    const tabId = await tabIdOf(`${siteUrl}/ep-ref.html?refused=1`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "found";
    streamShiftMs = null;
    streamSyncCalls.length = 0;
    try {
      const popup = await openPopup(tabId);
      await popup.waitForSelector("text=Video found");
      await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
      await popup.waitForSelector("text=Subtitles are on", { timeout: 40_000 });
      expect(streamSyncCalls.length).toBeGreaterThan(0);
      expect(await popup.locator(".timing.ok").count()).toBe(0);
      expect(await popup.locator(".nudge").count()).toBe(1);
      await popup.close();
    } finally {
      streamShiftMs = 3200;
    }
    await page.close();
  });

  it("title search with a page track in another language: the found file is timed against it; the manual ways translate or listen only after a price, and their results are versions to switch between", async () => {
    const page = await ctx.newPage();
    streamShiftMs = 3200; // the stream can be read again: the found file is timed to its sound
    await page.goto(`${siteUrl}/ep-ref.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/ep-ref.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    titleMode = "found";
    titleCalls.length = 0;
    translateCalls.length = 0;
    transcribeCalls.length = 0;
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 40_000 });
    // free again. The page has a stream (the video's own address), so the found file is timed to ITS SOUND: the page's English
    // track is not sent as a timing reference (it is for some release, the stream is another)
    expect(translateCalls).toHaveLength(0);
    // (the app may answer from the search it remembers for a quarter of an hour, so there may be no new call to the sites at all)
    expect(titleCalls.every((c) => !c.o.reference)).toBe(true);
    expect(streamSyncCalls.length).toBeGreaterThan(0);
    expect(streamSyncCalls[0]!.url).toContain("/clip.mp4");
    expect(await popup.locator(".timing.ok").innerText()).toMatch(/^Timing checked against the video's sound \(moved \+3\.[12] s\)\.$/);
    expect(await popup.locator(".nudge").count()).toBe(0); // the timing was checked: no early/late block
    await popup.screenshot({ path: join(SHOTS, "popup-title-timed-en.png"), fullPage: true });

    // human-made Bulgarian is on the video; the two manual ways are still offered, with prices, never automatically
    await popup.locator("summary").click();
    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".ways");
    expect(await popup.locator(".ways button.way").allInnerTexts()).toEqual(["Translate the English subtitles instead", "Make subtitles from the sound"]);
    await popup.getByRole("button", { name: "Translate the English subtitles instead" }).click();
    await popup.waitForSelector(".ways .confirm");
    await popup.screenshot({ path: join(SHOTS, "popup-way-confirm-en.png"), fullPage: true });
    expect(await popup.locator(".ways .confirm").innerText()).toMatch(/Translating the English subtitles costs (about|less than) .*€|€/);
    await popup.waitForTimeout(1200);
    expect(translateCalls).toHaveLength(0); // nothing runs before the answer
    await goAhead(popup);
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 60_000 }).toBe("Made by Subtitly (AI) · Translated from English");
    expect(translateCalls.at(-1)).toMatchObject({ from: "en", to: "bg" });
    await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).pause(), ((document.getElementById("v") as HTMLVideoElement).currentTime = 4)));
    await page.waitForTimeout(700);
    const text = async (): Promise<string> => (await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string }[] }, tabId)).overlays[0]!.text;
    await expect.poll(() => text(), { timeout: 8000 }).toContain("Превод:"); // the new version reaches the page a moment after the popup says so

    // it is now a version: switch to the human-made one and back, for free
    await popup.waitForSelector(".versions .ver");
    const rows = await popup.locator(".versions .ver").evaluateAll((els) => els.map((e) => ({ name: e.querySelector("strong")?.textContent, hint: e.querySelector(".fit")?.textContent ?? "", current: e.classList.contains("now") })));
    expect(rows.map((r) => r.name)).toContain("Made by Subtitly (AI)");
    expect(rows.find((r) => r.name === "Made by Subtitly (AI)")).toMatchObject({ current: true, hint: "Translated from English · Already in your language" });
    await popup.locator(".versions .ver", { hasText: "Subs.Sab.bz" }).getByRole("button", { name: "Use this" }).click();
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 30_000 }).toContain("Subs.Sab.bz");
    await page.waitForTimeout(500);
    expect(await text()).toContain("a: Здравей");
    const calls = translateCalls.length;
    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".versions .ver");
    // the translating way is gone (it was made); the AI version is one tap away
    expect(await popup.locator(".ways button.way").allInnerTexts()).toEqual(["Make subtitles from the sound"]);
    await popup.locator(".versions .ver", { hasText: "Made by Subtitly (AI)" }).getByRole("button", { name: "Use this" }).click();
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 30_000 }).toBe("Made by Subtitly (AI) · Translated from English");
    expect(translateCalls).toHaveLength(calls);

    // "Make subtitles from the sound": the price, then the app listens (a stand-in) and translates
    await popup.getByRole("button", { name: "Other versions" }).click();
    await popup.waitForSelector(".ways");
    await popup.getByRole("button", { name: "Make subtitles from the sound" }).click();
    await popup.waitForSelector(".ways .confirm");
    expect(await popup.locator(".ways .confirm").innerText()).toMatch(/Listening to the sound and translating it costs (about|less than) .*€|€/);
    await popup.getByRole("button", { name: "Not now" }).click();
    await popup.waitForSelector(".ways .confirm", { state: "detached" });
    expect(transcribeCalls).toHaveLength(0);
    await popup.getByRole("button", { name: "Make subtitles from the sound" }).click();
    await popup.waitForSelector(".ways .confirm");
    await goAhead(popup);
    await expect.poll(() => popup.locator("#usingtext").innerText().catch(() => ""), { timeout: 90_000 }).toBe("Made by Subtitly (AI) · Made from the sound");
    expect(transcribeCalls).toHaveLength(1);
    await popup.waitForSelector(".versions .ver");
    const names = await popup.locator(".versions .ver strong").allInnerTexts();
    expect(names.filter((n) => n === "Made by Subtitly (AI)")).toHaveLength(2); // translated, and from the sound
    await popup.screenshot({ path: join(SHOTS, "popup-ai-versions-en.png"), fullPage: true });
    // the same panel in Bulgarian: every new string has a Bulgarian text and the layout holds
    await setSettings({ uiLang: "bg" });
    await popup.reload();
    await popup.waitForSelector("text=Намерено видео");
    await popup.locator("summary").click();
    await popup.getByRole("button", { name: "Други версии" }).click();
    await popup.waitForSelector(".versions .ver");
    expect(await popup.locator(".versions h2").first().innerText()).toBe("Други версии");
    expect(await popup.locator(".versions .ver strong").allInnerTexts()).toContain("Направени от Subtitly (ИИ)");
    await popup.screenshot({ path: join(SHOTS, "popup-ai-versions-bg.png"), fullPage: true });
    await setSettings({ uiLang: "en" });
    await popup.close();
    await page.close();
  }, 240_000);

  // The real thing, once: the real app engine and the REAL free subtitle sites (no key, no account, no AI, nothing spent)
  // for "Mr. Robot S02E08". Opt-in because it needs the internet:  SUBTITLY_E2E_LIVE=1
  it.runIf(process.env.SUBTITLY_E2E_LIVE === "1")("LIVE: Mr. Robot season 2 episode 8 is found on the real subtitle sites by the page's title, with nothing spent", async () => {
    const port = await freePort();
    const home = join(dir, `live-${Date.now()}`);
    const env = { ...process.env, SUBTITLY_HOME: home, SUBTITLY_PORT: String(port), SUBTITLY_WORK_DIR: join(dir, "work-live"), SUBTITLY_OUTPUT_DIR: join(dir, "out-live") } as NodeJS.ProcessEnv;
    const live = await startHelper({ env, launch: { file: process.execPath, args: [] }, keyLoad: { searchFrom: [], env: {} }, refreshIntegrations: false, setup: { platform: "linux" } });
    try {
      await live.settings.update({ subtitleLang: "bg" });
      await send({ type: "setSettings", patch: { appPort: port, lang: "bg", uiLang: "en" } });
      const page = await ctx.newPage();
      await page.goto(`${siteUrl}/ep.html`);
      await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
      const tabId = await tabIdOf(`${siteUrl}/ep.html`);
      const popup = await openPopup(tabId);
      await popup.waitForSelector("text=Video found");
      await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
      await popup.waitForSelector("text=Subtitles are on", { timeout: 120_000 });
      await popup.locator("summary").click();
      const using = await popup.locator("#usingtext").innerText();
      console.log("LIVE using:", using);
      expect(using).toMatch(/^Bulgarian · .* · found by title · Already in your language$/);
      expect(await popup.locator(".confirm").count()).toBe(0); // free: no price question
      await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).pause(), ((document.getElementById("v") as HTMLVideoElement).currentTime = 1180)));
      await page.waitForTimeout(800);
      await popup.getByRole("button", { name: "Other versions" }).click();
      await popup.waitForSelector(".versions .ver", { timeout: 120_000 });
      await popup.waitForTimeout(1500);
      const rows = await popup.locator(".versions .ver").evaluateAll((els) => els.map((e) => `${e.querySelector("strong")?.textContent} | ${e.querySelector(".site")?.textContent} | ${e.querySelector(".fit")?.textContent}`));
      console.log("LIVE versions:\n" + rows.join("\n"));
      expect(rows.length).toBeGreaterThan(2);
      await popup.screenshot({ path: join(SHOTS, "popup-live-en.png"), fullPage: true });
      await popup.close();
      await page.close();
    } finally {
      await send({ type: "setSettings", patch: { appPort: helperPort } });
      await live.stop().catch(() => undefined);
    }
  }, 300_000);

  it("HLS path, no app running: the subtitle rendition is found by sniffing and used as is when it is already in the wanted language", async () => {
    await helper!.stop();
    helper = undefined;
    await send({ type: "ping" }); // the app is gone: the extension must notice
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/hls.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    await page.waitForTimeout(1500);
    const tabId = await tabIdOf(`${siteUrl}/hls.html`);
    await setSettings({ lang: "en" });
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    expect(await popup.locator("text=Subtitly app is not running").count()).toBe(1);
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 60_000 });
    const details = (await popup.locator("details").textContent()) ?? "";
    expect(details).toContain("Found subtitles in the video stream");
    expect(details).toContain("Already in your language");
    await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).currentTime = 2.2));
    await page.waitForTimeout(800);
    const o = await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string }[] }, tabId);
    expect(o.overlays[0]?.text).toMatch(/[A-Za-z]{3}/);
    await popup.close();
    await page.close();
  }, 90_000);

  // A real, paid call (about 20 short lines) with the extension's own OpenRouter key: only when asked for, never by default.
  const keyFile = join(repo, "secrets", "openrouter-key.txt");
  it.runIf(process.env.SUBTITLY_E2E_PAID === "1" && existsSync(keyFile))("HLS path with the extension's OWN OpenRouter key (app not running): translated for real (opt-in, costs money)", async () => {
    const key = (await readFile(keyFile, "utf8")).trim();
    await sw.evaluate((k) => chrome.storage.local.set({ orKey: k }), key);
    await send({ type: "ping" }); // the app is gone: the extension must notice

    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/hls.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    await page.waitForTimeout(1500);
    const tabId = await tabIdOf(`${siteUrl}/hls.html`);
    await setSettings({ lang: "bg" });
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    expect(await popup.locator("text=Subtitly app is not running").count()).toBe(1);
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=Subtitles are on", { timeout: 120_000 });
    const details = (await popup.locator("details").textContent()) ?? "";
    expect(details).toContain("Found subtitles in the video stream");
    expect(details).toContain("Working with your own OpenRouter key");
    await page.evaluate(() => ((document.getElementById("v") as HTMLVideoElement).currentTime = 2.2));
    await page.waitForTimeout(800);
    const o = await sw.evaluate(async (id) => (await chrome.tabs.sendMessage(id, { type: "overlayState" }, { frameId: 0 })) as { overlays: { text: string }[] }, tabId);
    expect(o.overlays[0]?.text).toMatch(/[\u0400-\u04FF]/);
    await sw.evaluate(() => chrome.storage.local.remove("orKey"));
    await popup.close();
    await page.close();
  }, 200_000);

  it("nothing to read and no app: says so in plain words and offers to search elsewhere (English and Bulgarian)", async () => {
    const page = await ctx.newPage();
    await page.goto(`${siteUrl}/bare.html`);
    await page.evaluate(() => (document.getElementById("v") as HTMLVideoElement).play().catch(() => undefined));
    const tabId = await tabIdOf(`${siteUrl}/bare.html`);
    await setSettings({ lang: "bg", uiLang: "en" });
    const popup = await openPopup(tabId);
    await popup.waitForSelector("text=Video found");
    await popup.getByRole("button", { name: "Subtitles", exact: true }).click();
    await popup.waitForSelector("text=the Subtitly app has to be running", { timeout: 20_000 });
    expect(await popup.getByRole("button", { name: "Search elsewhere" }).count()).toBeGreaterThan(0);
    await popup.screenshot({ path: join(SHOTS, "popup-error-en.png") });
    await setSettings({ uiLang: "bg" });
    await popup.reload();
    await popup.waitForSelector("text=Намерено видео");
    await popup.screenshot({ path: join(SHOTS, "popup-idle-bg.png") });
    await setSettings({ uiLang: "en" });
    await popup.close();
    await page.close();
  }, 60_000);

  it("a page without a video says so, and the options page switches the extension to Bulgarian", async () => {
    const page = await ctx.newPage();
    await page.goto("about:blank");
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width: 360, height: 420 });
    await popup.goto(`chrome-extension://${DEV_ID}/popup.html?tabId=${await tabIdOf("about:blank")}`);
    await popup.waitForSelector("text=No video found on this page");
    await popup.screenshot({ path: join(SHOTS, "popup-novideo-en.png") });
    const options = await ctx.newPage();
    await options.setViewportSize({ width: 800, height: 900 });
    await options.goto(`chrome-extension://${DEV_ID}/options.html`);
    await options.selectOption("#uilang", "bg");
    await options.waitForSelector("text=Настройки на Subtitly");
    await options.screenshot({ path: join(SHOTS, "options-bg.png") });
    await options.selectOption("#uilang", "en");
    await options.waitForSelector("text=Subtitly settings");
    await options.close();
    await popup.close();
    await page.close();
  }, 60_000);
});
