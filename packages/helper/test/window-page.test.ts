/**
 * The window's pages as any program on this PC sees them, and as the app's own window shows them:
 *  - no GET response ever contains the API token: "/", the bubble's page and every static file of the UI (the app's
 *    own windows get the token from the app as a request header, never from a page);
 *  - without the token the page loads nothing private (settings and history need it);
 *  - at the window's minimum width (560 px outside, about 544 px inside) the header and the main screens fit without
 *    scrolling sideways, in the longer languages too.
 * Headless Edge, a helper on fakes (nothing paid, nothing on screen).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join, relative, resolve } from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HelperHandle, startHelper } from "../src/app.js";
import { fakeDeps } from "./helpers.js";

const here = import.meta.dirname;
const UI = resolve(here, "..", "ui");
const SCRATCH = resolve(here, "..", "..", "..", ".subtitly-work", "window-page");
const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => existsSync(p));

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files(p, out);
    else out.push(p);
  }
  return out;
}

describe("the window's pages", () => {
  let helper: HelperHandle | undefined;
  let dir = "";
  let base = "";
  const api = async (path: string, method = "GET", body?: unknown) => {
    const r = await fetch(base.slice(0, -1) + path, { method, headers: { "X-Subtitly-Token": helper?.token as string, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return r.json() as Promise<any>;
  };

  beforeAll(async () => {
    await mkdir(SCRATCH, { recursive: true });
    dir = await mkdtemp(join(SCRATCH, "run-"));
    const port = await freePort();
    const { deps } = fakeDeps({});
    helper = await startHelper({
      env: { ...process.env, SUBTITLY_HOME: join(dir, "home"), SUBTITLY_PORT: String(port), APPDATA: join(dir, "appdata") },
      launch: { file: "C:\\Apps\\Subtitly\\Subtitly.exe", args: [] },
      deps,
      protector: { protect: async (s: string) => `enc:${s}`, unprotect: async (s: string) => s.replace(/^enc:/, "") },
      keyLoad: { searchFrom: [], env: {} },
      refreshIntegrations: false,
      browsers: async () => [],
    });
    base = `http://127.0.0.1:${port}/`;
  });
  afterAll(async () => {
    await helper?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("no GET response contains the token: the page, the bubble's page and every static file", async () => {
    const token = helper?.token as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const paths = ["/", "/index.html", "/offer.html?id=x", ...files(UI).map((f) => `/${relative(UI, f).replace(/\\/g, "/")}`)];
    for (const p of paths) {
      const r = await fetch(base.slice(0, -1) + p);
      const body = Buffer.from(await r.arrayBuffer()).toString("latin1");
      expect(body.includes(token), `${p} (${r.status})`).toBe(false);
    }
    // what the page says inline is only what anyone may see: no settings, no history
    const html = await (await fetch(base)).text();
    const boot = JSON.parse(/<script type="application\/json" id="boot">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}");
    expect(boot.token).toBeUndefined();
    expect(boot.settings).toBeUndefined();
    expect(boot.jobs).toBeUndefined();
    // settings and history need the token
    expect((await fetch(`${base}api/settings`)).status).toBe(401);
    expect((await fetch(`${base}api/jobs`)).status).toBe(401);
    expect((await fetch(`${base}api/jobs`, { headers: { "X-Subtitly-Token": token } })).status).toBe(200);
  });

  it.runIf(!!EDGE)("without the token the page loads nothing private; with it (as the app's window) it works", async () => {
    const browser = await chromium.launch({ executablePath: EDGE, headless: true });
    try {
      const anon = await browser.newPage();
      await anon.goto(base);
      await anon.waitForSelector("main .hint");
      expect(await anon.locator("main").innerText()).toMatch(/own window/);
      const ctx = await browser.newContext({ extraHTTPHeaders: { "X-Subtitly-Token": helper?.token as string } });
      const page = await ctx.newPage();
      await page.goto(base);
      await page.waitForSelector(".wiz");
    } finally {
      await browser.close();
    }
  });

  it.runIf(!!EDGE)("a screen asked for before the settings have arrived waits for them: a person who finished the setup is not sent through it again", async () => {
    await helper?.settings.update({ setupDone: true });
    const browser = await chromium.launch({ executablePath: EDGE, headless: true });
    try {
      const ctx = await browser.newContext({ extraHTTPHeaders: { "X-Subtitly-Token": helper?.token as string } });
      const page = await ctx.newPage();
      let answer: () => void = () => undefined;
      const asked = new Promise<void>((r) => (answer = r));
      await page.route("**/api/settings", async (r) => {
        await asked;
        await r.continue();
      });
      await page.goto(base);
      // Settings from the tray, right after the start
      await page.evaluate(() => void (location.hash = "#/settings"));
      await page.waitForTimeout(150);
      expect(await page.locator(".wiz").count()).toBe(0);
      answer();
      await page.waitForSelector("main h1");
      expect(await page.evaluate(() => location.hash)).toBe("#/settings");
      expect(await page.locator(".wiz").count()).toBe(0);
    } finally {
      await browser.close();
      await helper?.settings.update({ setupDone: false });
    }
  });

  it.runIf(!!EDGE)("at the window's normal size the setup's monthly limit (and its hint) is in view on the OpenRouter step, without scrolling", async () => {
    const browser = await chromium.launch({ executablePath: EDGE, headless: true });
    const problems: string[] = [];
    try {
      // 1040x900 outside is about 1024x861 inside
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 861 }, extraHTTPHeaders: { "X-Subtitly-Token": helper?.token as string } });
      const page = await ctx.newPage();
      for (const lang of ["en", "de", "el", "ru"]) {
        await api("/api/settings", "PUT", { uiLang: lang });
        await page.goto(`${base}?n=${Date.now()}#/setup`);
        await page.waitForSelector(".wiz");
        // welcome, language, then the OpenRouter step
        for (let i = 0; i < 2; i++) {
          await page.locator(".wiz-foot .btn").last().click();
          await page.waitForTimeout(400);
        }
        await page.waitForSelector("#capin");
        const hint = await page.locator(".wizcap .hint").boundingBox();
        const foot = await page.locator(".wiz-foot").boundingBox();
        if (!hint || !foot || hint.y + hint.height > foot.y) problems.push(`${lang}: the limit's hint ends at ${hint && Math.round(hint.y + hint.height)}, the footer starts at ${foot && Math.round(foot.y)}`);
      }
    } finally {
      await browser.close();
    }
    expect(problems).toEqual([]);
  }, 120_000);

  it.runIf(!!EDGE)("at the narrowest window the header and the screens fit, in the longer languages too", async () => {
    const browser = await chromium.launch({ executablePath: EDGE, headless: true });
    const problems: string[] = [];
    try {
      const ctx = await browser.newContext({ viewport: { width: 544, height: 800 }, extraHTTPHeaders: { "X-Subtitly-Token": helper?.token as string } });
      const page = await ctx.newPage();
      const check = async (what: string) => {
        await page.waitForTimeout(250);
        const r = await page.evaluate(() => {
          const w = document.documentElement.clientWidth;
          const out: string[] = [];
          if (document.documentElement.scrollWidth > w + 1) out.push(`scrolls sideways (${document.documentElement.scrollWidth} > ${w})`);
          for (const el of document.querySelectorAll(".top *, main *")) {
            const b = (el as HTMLElement).getBoundingClientRect();
            if (b.width > 0 && b.right > w + 1 && getComputedStyle(el).position !== "absolute") out.push(`${el.tagName.toLowerCase()}.${(el as HTMLElement).className} in ${(el.parentElement as HTMLElement)?.className} "${(el.textContent ?? "").trim().slice(0, 30)}" right=${Math.round(b.right)}`);
          }
          return out.slice(0, 5);
        });
        for (const p of r) problems.push(`${what}: ${p}`);
      };
      const LANGS = ["en", "bg", "de", "uk", "el", "kk", "pt"];
      // the setup first (it shows until it is done), then home and Settings
      for (const lang of LANGS) {
        await api("/api/settings", "PUT", { uiLang: lang });
        await page.goto(base);
        await page.reload();
        await page.waitForSelector(".wiz");
        await check(`${lang} setup`);
      }
      await api("/api/setup/done", "POST", {});
      for (const lang of LANGS) {
        await api("/api/settings", "PUT", { uiLang: lang });
        // a fresh load each time (the page that showed the setup still believes the setup is open)
        await page.goto(`${base}?n=${Date.now()}#/`);
        await page.waitForSelector("#homehead");
        await check(`${lang} home`);
        await page.goto(`${base}?n=${Date.now()}#/settings`);
        await page.waitForSelector("#cap");
        await check(`${lang} settings`);
      }
      await page.screenshot({ path: join(SCRATCH, "narrow-settings-pt.png"), fullPage: true });
    } finally {
      await browser.close();
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
