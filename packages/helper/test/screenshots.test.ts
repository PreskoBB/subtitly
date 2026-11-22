/**
 * Screenshots of every screen, taken in a headless browser against a real helper that runs on fakes (no spending, no
 * windows on the owner's screen). Opt-in:   SUBTITLY_SHOTS=1 npx vitest run test/screenshots.test.ts
 * Output: packages/helper/screenshots/*.png
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { ProviderError } from "@subtitly/core";
import { chromium } from "playwright-core";
import { afterAll, describe, expect, it } from "vitest";
import { type HelperHandle, startHelper } from "../src/app.js";
import { fakeDeps, sidecar } from "./helpers.js";

const run = process.env.SUBTITLY_SHOTS === "1";
const here = import.meta.dirname;
// SUBTITLY_SHOTS_DIR: a check run that must not touch the committed pictures writes them elsewhere
const OUT = process.env.SUBTITLY_SHOTS_DIR ? resolve(process.env.SUBTITLY_SHOTS_DIR) : resolve(here, "..", "screenshots");
const SCRATCH = resolve(here, "..", "..", "..", ".subtitly-work", "shots");

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

describe.runIf(run)("screenshots of every screen", () => {
  let helper: HelperHandle | undefined;
  let dir = "";
  afterAll(async () => {
    await helper?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("takes them", async () => {
    await mkdir(SCRATCH, { recursive: true });
    await mkdir(OUT, { recursive: true });
    dir = await mkdtemp(join(SCRATCH, "run-"));
    const port = await freePort();

    // ---- fakes: a film with English subtitles, a film with nothing, an OpenRouter account
    const HOLIDAY = "C:\\Films\\Holiday in the Mountains.mp4";
    const RADIO = "C:\\Films\\Old Radio Play.mp4";
    const picks = [HOLIDAY];
    const fake = fakeDeps({ storyNotes: true, transcribeCost: 0.06, translateCost: 0.04 });
    const deps = fake.deps;
    deps.probe = async () => ({ durationSec: 6720, hasAudio: true });
    deps.findSidecars = async (p) => (p === HOLIDAY ? [sidecar("C:\\Films\\Holiday in the Mountains.en.srt", "en")] : []);
    const MOUNTAIN = "C:\\Films\\Mountain Rescue.mp4";
    // Real dialogue lines in every version (never a placeholder), in the language the settings name. The file made for the
    // exact video (found by its hash) is the one in use even though its timing could not be confirmed: an exact match
    // beats a same-release or a better-synced file (see pickBest in core, tested there).
    const talk = (l1: string, l2: string) => Array.from({ length: 200 }, (_v, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: i % 2 ? l2 : l1 }));
    const exactLines = ["Къде отиваш толкова късно?", "Просто се разхождам."] as const;
    const realReadSidecar = deps.readSidecar;
    deps.readSidecar = async (p) => (p.endsWith("Mountain Rescue.bg.srt") ? talk(...exactLines) : realReadSidecar(p));
    deps.search = async (p) =>
      p.path === MOUNTAIN
        ? {
            outcome: "found",
            searchedAt: new Date().toISOString(),
            found: { cues: talk(...exactLines), lang: "bg", source: "Subs.Sab.bz", pageUrl: "https://subs.sab.bz/", timingUncertain: true, candidateId: "sab:1", fit: "exact", timing: "uncertain", alternatives: 2 },
          }
        : { outcome: "nothing-found", searchedAt: new Date().toISOString() };
    // other versions of the Mountain Rescue subtitles, for the picker
    deps.online = {
      candidates: async () => [
        { id: "sab:1", site: "Subs.Sab.bz", name: "Mountain.Rescue.2019.1080p.BluRay.x264", lang: "bg", fit: "exact" as const, pageUrl: "https://subs.sab.bz/", machineTranslated: false, hearingImpaired: false },
        { id: "sun:2", site: "Subsunacs", name: "Mountain.Rescue.2019.1080p.BluRay.x264-GRP", lang: "bg", fit: "release" as const, pageUrl: "https://subsunacs.net/", machineTranslated: false, hearingImpaired: false },
        { id: "os:3", site: "OpenSubtitles", name: "mountain rescue", lang: "bg", fit: "other" as const, pageUrl: "https://www.opensubtitles.org/", machineTranslated: false, hearingImpaired: false },
        // an English file: not a version in the list (the list is the wanted language), but what "translate instead" would use
        { id: "os:4", site: "OpenSubtitles", name: "Mountain.Rescue.2019.WEB-DL", lang: "en", fit: "other" as const, pageUrl: "https://www.opensubtitles.org/", machineTranslated: false, hearingImpaired: false },
      ],
      fetch: async (p) => ({
        cues:
          p.candidateId === "sab:1"
            ? talk(...exactLines)
            : p.candidateId === "sun:2"
              ? talk("Накъде си тръгнал в тази пора?", "Само се разхождам, нищо повече.")
              : talk("Накъде си се запътил по това време?", "Просто ми се разхожда, това е всичко."),
        lang: "bg",
        timing: p.candidateId === "os:3" ? ("uncertain" as const) : ("adjusted" as const),
      }),
    };
    let gate: Promise<void> = Promise.resolve();
    const realTranslate = deps.translate;
    deps.translate = async (p) => {
      await gate;
      return realTranslate(p);
    };
    let transcribeDown = false;
    const realTranscribe = deps.transcribe;
    deps.transcribe = async (p) => {
      if (transcribeDown) throw new ProviderError("network error: fetch failed", { retryable: true });
      return realTranscribe(p);
    };
    let creditTotal = 10;
    const fetchImpl = (async (url: unknown) => {
      if (String(url).endsWith("/credits")) return new Response(JSON.stringify({ data: { total_credits: creditTotal, total_usage: 0.42 } }), { status: 200 });
      return new Response(JSON.stringify({ data: { label: "Subtitly", usage: 0.42, limit: null, limit_remaining: null, is_free_tier: false } }), { status: 200 });
    }) as typeof fetch;

    const registry = new Set<string>();
    helper = await startHelper({
      env: { ...process.env, SUBTITLY_HOME: join(dir, "home"), SUBTITLY_PORT: String(port), APPDATA: join(dir, "appdata") },
      launch: { file: "C:\\Apps\\Subtitly\\Subtitly.exe", args: [] },
      deps,
      fetchImpl,
      protector: { protect: async (s: string) => `enc:${s}`, unprotect: async (s: string) => s.replace(/^enc:/, "") },
      keyLoad: { searchFrom: [], env: {} },
      refreshIntegrations: false,
      extensionDir: "F:\\Subtitly\\extension",
      browsers: async () => [
        { id: "edge", name: "Microsoft Edge", family: "chromium", exe: "C:\\x\\msedge.exe", isDefault: true, extensionsUrl: "edge://extensions" },
        { id: "chrome", name: "Google Chrome", family: "chromium", exe: "C:\\x\\chrome.exe", isDefault: false, extensionsUrl: "chrome://extensions" },
        { id: "firefox", name: "Firefox", family: "firefox", exe: "C:\\x\\firefox.exe", isDefault: false },
      ],
      openBrowser: () => true,
      desktop: { openExternal: () => undefined, openFolder: () => undefined, playInVlc: () => true, pickVideoFile: async () => picks[0] as string },
      setup: {
        platform: "win32",
        vlcUserDir: join(dir, "vlc"),
        regRoot: "HKCU\\Sandbox",
        runKey: "HKCU\\Sandbox\\Run",
        isProcessRunning: async () => false,
        reg: async (args: string[]) => {
          const key = args[1] as string;
          if (args[0] === "add") registry.add(args[2] === "/v" ? `${key}|${args[3]}` : key);
          if (args[0] === "delete") for (const k of [...registry]) if (k.startsWith(key)) registry.delete(k);
          if (args[0] === "query") {
            const name = args[2] === "/v" ? `${key}|${args[3]}` : key;
            return { code: [...registry].some((k) => k === name || k.startsWith(`${name}\\`) || k.startsWith(`${name}|`)) ? 0 : 1, out: "" };
          }
          return { code: 0, out: "" };
        },
      },
    });
    const base = `http://127.0.0.1:${port}/`;
    const api = async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(base.slice(0, -1) + path, { method, headers: { "X-Subtitly-Token": helper?.token as string, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return (await r.json().catch(() => null)) as any;
    };

    const browser = await chromium.launch({ channel: "msedge", headless: true });
    try {
      // the token as the app adds it to its own window's requests (no page ever contains it)
      const ctx = await browser.newContext({ viewport: { width: 980, height: 820 }, colorScheme: "light", locale: "en-US", extraHTTPHeaders: { "X-Subtitly-Token": helper?.token as string } });
      const page = await ctx.newPage();
      const shot = (name: string, full = false) => page.screenshot({ path: join(OUT, `${name}.png`), fullPage: full });
      // one way forward per step: "Next", or "Skip for now" on a step that is not connected yet (the browser step)
      const next = async () => {
        await page.getByRole("button", { name: /^(Next|Напред|Skip for now|Пропусни засега)$/ }).click();
        await page.waitForTimeout(450);
      };

      const chooseVideo = async () => {
        await page.goto(`${base}#/`);
        const remove = page.getByRole("button", { name: "Remove" });
        if (await remove.count()) await remove.click();
        await page.getByRole("button", { name: "Choose a video" }).click();
      };

      // ---------------- the wizard, first run
      await page.goto(base);
      await page.waitForSelector(".wiz");
      await page.waitForTimeout(500);
      await shot("wizard-1-welcome-en");
      await next();
      await shot("wizard-2-language-en");
      await next();
      await shot("wizard-3-connect-en");
      await page.getByRole("button", { name: "Connect OpenRouter" }).click();
      await page.waitForTimeout(500);
      await shot("wizard-3b-waiting-en");
      await api("/api/key", "PUT", { key: "sk-or-test-key-123456" });
      await page.waitForSelector(".connected", { timeout: 8000 });
      await page.waitForTimeout(300);
      await shot("wizard-3c-connected-en");
      await next();
      await shot("wizard-4-places-en");
      await next();
      // the browser step: the overlay first (every browser, nothing to install; on in a first setup), the tray's way for
      // any video, the Chromium extension folded away under it; no Firefox add-on
      await page.waitForSelector("details.brmore");
      await page.waitForTimeout(400);
      expect(await page.locator('[data-choice="overlay"]').isChecked()).toBe(true);
      await shot("wizard-5-browser-en", true);
      // the optional extra opened: the PC's Chromium browsers (a fixed list here, Firefox left out), the default first
      await page.locator("details.brmore > summary").click();
      await page.waitForSelector(".brtabs");
      await page.waitForTimeout(600);
      expect(await page.getByRole("tab", { name: /Firefox/ }).count()).toBe(0);
      await shot("wizard-5-browser-more-en", true);
      await next();
      await shot("wizard-6-how-en");
      await next();
      await shot("wizard-7-ready-en");
      expect(await api("/api/setup")).toMatchObject({ supported: true });
      await page.getByRole("button", { name: "Make my first subtitles" }).click();
      await page.waitForSelector("#homehead");
      expect((await api("/api/setup")).done).toBe(true);
      await api("/api/settings", "PUT", { subtitleLang: "bg" });
      await page.goto(`${base}#/`);
      await page.reload();
      // VLC is not on this fake PC, so its item starts off
      expect((await api("/api/setup")).items).toMatchObject({ rightClick: true, vlc: false, startup: true });

      // ---------------- home: the price before anything is spent
      await page.waitForTimeout(500);
      await shot("home-en");
      await page.getByRole("button", { name: "Choose a video" }).click();
      await page.waitForSelector(".estimate:not(:has(.sp))");
      await shot("home-estimate-translate-en");

      // ---------------- a job from start to finish
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      await page.getByRole("button", { name: "Make subtitles" }).last().click();
      await page.waitForSelector(".steps");
      await page.waitForTimeout(1500);
      await shot("job-running-en");
      release();
      await page.waitForSelector(".status.done", { timeout: 15000 });
      await page.waitForTimeout(300);
      await shot("job-done-en", true);

      // translating again is paid again: the price comes first
      await page.getByRole("button", { name: "Translate again" }).click();
      await page.waitForSelector(".confirm");
      await shot("job-again-confirm-en", true);
      await page.getByRole("button", { name: "Cancel" }).click();

      // ---------------- the same film once more: opening it is free
      await chooseVideo();
      await page.waitForSelector(".estimate.free");
      await shot("home-done-before-en");

      // ---------------- a film with no subtitles anywhere
      picks[0] = RADIO;
      await chooseVideo();
      await page.waitForSelector(".estimate:not(:has(.sp))");
      await page.waitForTimeout(200);
      await shot("home-estimate-listen-en");

      // the monthly limit stops it before it spends
      await api("/api/settings", "PUT", { monthlyCapEur: 0.01 });
      await page.getByRole("button", { name: "Make subtitles" }).last().click();
      await page.waitForSelector(".problem", { timeout: 15000 });
      await shot("job-limit-en");
      await api("/api/settings", "PUT", { monthlyCapEur: 0 });

      // a second try after the listening never finished asks first
      transcribeDown = true;
      await chooseVideo();
      await page.waitForSelector(".estimate:not(:has(.sp))");
      await page.getByRole("button", { name: "Make subtitles" }).last().click();
      await page.waitForSelector(".problem", { timeout: 15000 });
      await shot("job-error-en");
      transcribeDown = false;
      // started from the right-click menu (no price shown first): the listening is not paid for without a go-ahead. The
      // question is the calm price card ("Waiting for your OK", about / at most), not a red error (F11)
      const started = await api("/api/jobs", "POST", { path: RADIO, source: "shell" });
      await page.goto(`${base}#/job/${started.job.id}`);
      await page.waitForSelector(".confirm");
      expect(await page.locator(".problem").count()).toBe(0);
      expect(await page.locator(".status").innerText()).toBe("Waiting for your OK");
      expect(await page.locator(".confirm p").innerText()).toMatch(/for about .*At most/);
      await shot("job-confirm-en");
      await chooseVideo();
      await page.waitForSelector(".estimate:not(:has(.sp))");
      await page.waitForTimeout(200);
      await shot("home-not-found-before-en");
      await page.getByRole("button", { name: /^Go ahead/ }).click();
      await page.waitForSelector(".status.done", { timeout: 15000 });

      // ---------------- subtitles from a site whose timing could not be checked: the early/late nudge
      picks[0] = MOUNTAIN;
      await chooseVideo();
      await page.waitForSelector(".estimate:not(:has(.sp))");
      await page.getByRole("button", { name: "Make subtitles" }).last().click();
      await page.waitForSelector(".nudge", { timeout: 15000 });
      await page.getByRole("button", { name: "Later" }).click();
      await page.waitForSelector(".nudge-now:has-text('+0.5')");
      await shot("job-online-nudge-en", true);
      await page.getByRole("button", { name: /^Other versions/ }).click();
      await page.waitForSelector(".versions .ver");
      await page.waitForSelector(".ways");
      await page.waitForTimeout(300);
      await shot("job-versions-en", true);
      // the two manual ways: each shows its price first and waits for the person
      expect(await page.locator(".ways .way").count()).toBe(2);
      await page.getByRole("button", { name: /^Translate the English subtitles instead/ }).click();
      await page.waitForSelector("#waybox .confirm");
      await shot("job-ways-confirm-en", true);
      await page.getByRole("button", { name: "Not now" }).click();
      await page.waitForSelector("#waybox .confirm", { state: "detached" });
      await page.getByRole("button", { name: "Use this" }).first().click();
      await page.waitForSelector(".using:has-text('Subsunacs')", { timeout: 15000 });
      await page.waitForTimeout(300);
      await shot("job-version-used-en", true);

      // ---------------- running low on credit (start screen only)
      creditTotal = 0.9;
      await page.goto(`${base}#/`);
      await page.waitForSelector(".lowcredit");
      await shot("home-low-credit-en");
      creditTotal = 10;

      // ---------------- settings
      await page.goto(`${base}#/settings`);
      await page.waitForSelector(".hours");
      await page.waitForTimeout(300);
      await shot("settings-en", true);

      // ---------------- Bulgarian, and the wizard again from Settings
      await api("/api/settings", "PUT", { uiLang: "bg" });
      await page.goto(`${base}#/`);
      await page.reload();
      await page.waitForSelector("#homehead");
      await page.waitForTimeout(500);
      await shot("home-bg");
      // a finished job in Bulgarian: the language keeps its sentence case ("субтитри на английски", BUG-282) and the
      // step says what was found instead of "Reading the film" (BUG-283)
      const holiday = (await api("/api/jobs")).jobs.find((j: { input: { path?: string }; state: string }) => j.input.path === HOLIDAY && j.state === "done");
      await page.goto(`${base}#/job/${holiday.id}`);
      await page.reload();
      await page.waitForSelector(".status.done", { timeout: 15000 });
      await page.waitForTimeout(300);
      const stepsText = await page.locator(".steps").innerText();
      expect(stepsText).toContain("Намерих субтитри на английски до филма");
      expect(stepsText).not.toContain("Чета филма");
      expect(stepsText).not.toContain("Английски");
      await shot("job-done-bg", true);
      // the narrowest window: the found-subtitles line wraps at a normal line height
      await page.setViewportSize({ width: 560, height: 900 });
      await page.waitForTimeout(300);
      await page.locator(".steps").screenshot({ path: join(OUT, "job-done-bg-narrow-steps.png") });
      const nameBox = await page.locator(".step .name").nth(2).boundingBox();
      expect(nameBox && nameBox.height).toBeLessThan(110);
      await page.setViewportSize({ width: 980, height: 820 });
      await page.goto(`${base}#/settings`);
      await page.waitForSelector(".hours");
      await page.waitForTimeout(300);
      await shot("settings-bg", true);
      await page.getByRole("link", { name: "Пусни настройката отново" }).click();
      await page.waitForSelector(".wiz");
      await page.waitForTimeout(500);
      await shot("wizard-1-welcome-bg");
      await next();
      await next();
      await page.waitForTimeout(300);
      await shot("wizard-3-connect-bg");
      await next();
      await shot("wizard-4-places-bg");
      await next();
      await page.waitForSelector("details.brmore");
      // the extra stays as the person left it in this window (opened in the English run above): folded again first
      if ((await page.locator("details.brmore").getAttribute("open")) !== null) await page.locator("details.brmore > summary").click();
      await page.waitForTimeout(400);
      await shot("wizard-5-browser-bg", true);
      await page.locator("details.brmore > summary").click();
      await page.waitForSelector(".brtabs");
      await page.waitForTimeout(600);
      await shot("wizard-5-browser-more-bg", true);

      // ---------------- dark
      await api("/api/settings", "PUT", { uiLang: "en" });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(`${base}#/setup`);
      await page.reload();
      await page.waitForSelector(".wiz");
      await page.waitForTimeout(500);
      await shot("wizard-1-welcome-dark");
      await page.goto(`${base}#/`);
      await page.waitForSelector("#homehead");
      await page.waitForTimeout(400);
      await shot("home-dark");
      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 240_000);
});
