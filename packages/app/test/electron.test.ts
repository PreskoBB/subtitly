/**
 * The real Electron app, driven through Playwright's _electron API. Nothing is ever shown on screen: the app runs with
 * SUBTITLY_TEST=1 (windows stay hidden, no tray), Playwright captures the hidden window. The first-run setup writes
 * to a sandbox registry key and a temporary copy of VLC's folder, never to the real ones.
 */
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import electronPath from "electron";
import { type ElectronApplication, type Page, _electron } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const repo = join(appDir, "..", "..");
const SHOTS = join(appDir, "screenshots");
const REG_ROOT = "HKCU\\Software\\SubtitlyTest\\Classes";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

// Electron is never launched on a folder whose entry or imports are missing: its launcher would show a visible error box
// (WRAPUP.md, "Launching Electron"); the suite skips with a log line instead (and tools/test-all.mjs fails that on CI)
const notLaunchable = process.platform === "win32" ? launchProblem(appDir) : undefined;
if (notLaunchable) console.warn(`electron.test: skipped, Electron not launched: ${notLaunchable}`);

describe.runIf(process.platform === "win32" && !notLaunchable)("Electron app (hidden)", () => {
  let dir: string;
  let app: ElectronApplication;
  let page: Page;
  let port: number;
  let home: string;
  let vlcDir: string;

  const evaluate = <T>(fn: string): Promise<T> => app.evaluate((_e, code) => (0, eval)(code), fn) as Promise<T>;
  const api = async (path: string, method = "GET", body?: unknown) => {
    const token = (await readFile(join(home, "token"), "utf8")).trim();
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "X-Subtitly-Token": token, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return r.json() as Promise<any>;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-electron-"));
    home = join(dir, "home");
    vlcDir = join(dir, "vlc");
    await mkdir(vlcDir, { recursive: true });
    // the sandbox copy carries the commented lines VLC itself writes, so the setup has something to switch on
    const vlcrcLines = ["[lua]", "#lua-intf=dummy", "[core]", "#extraintf=", "#sub-language=", "[freetype]", "#freetype-rel-fontsize=16", ""];
    await writeFile(join(vlcDir, "vlcrc"), vlcrcLines.join("\n"));
    await mkdir(SHOTS, { recursive: true });
    port = await freePort();
    app = await _electron.launch({
      executablePath: electronPath as unknown as string,
      args: [appDir],
      env: {
        ...process.env,
        SUBTITLY_TEST: "1",
        SUBTITLY_HOME: home,
        SUBTITLY_PORT: String(port),
        SUBTITLY_WORK_DIR: join(dir, "work"),
        SUBTITLY_OUTPUT_DIR: join(dir, "out"),
        SUBTITLY_TEST_REG_ROOT: REG_ROOT,
        SUBTITLY_TEST_VLC_DIR: vlcDir,
        SUBTITLY_TEST_NO_KEY: "1",
        SUBTITLY_NO_ONLINE_SEARCH: "1",
        // Windows speaks Bulgarian: the SUBTITLE language starts as Bulgarian, the app's own language stays English
        SUBTITLY_SYSTEM_LANG: "bg",
      },
    });
    page = await app.firstWindow();
    await page.setViewportSize({ width: 1040, height: 900 });
    await page.waitForLoadState("domcontentloaded");
  }, 120_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    const { run } = await import("@subtitly/core/node");
    await run("reg.exe", ["delete", "HKCU\\Software\\SubtitlyTest", "/f"]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  const shot = (name: string) => page.screenshot({ path: join(SHOTS, `${name}.png`) });
  const next = async () => {
    await page.getByRole("button", { name: "Next" }).click();
    await page.waitForTimeout(450);
  };

  it("starts its own window on the local server (never a browser) and opens the first-run wizard at step 1 of 7", async () => {
    // the page loads its settings through the API first (the token comes from the app), then shows the setup
    await page.waitForSelector(".wiz");
    expect(page.url()).toBe(`http://127.0.0.1:${port}/#/setup`);
    expect(await page.locator(".wiz-dots li").count()).toBe(7);
    expect(await page.locator(".wiz-count").innerText()).toBe("Step 1 of 7");
    await page.waitForSelector("text=Subtitles for any video, in your language");
    // the window is hidden: nothing appeared on the screen
    expect(await evaluate<boolean>("globalThis.__subtitly.getWindow().isVisible()")).toBe(false);
    await page.waitForTimeout(500);
    await shot("wizard-1-welcome-en");
  });

  it("the very first screen has the language menu: a globe, \"English\", top right; English first, the rest by their own names; the title is the constant product name", async () => {
    // the interface is English whatever Windows speaks (the test runs with SUBTITLY_SYSTEM_LANG=bg to prove it)
    expect(await page.locator(".wiz-top .langbtn").innerText()).toBe("English");
    expect(await page.title()).toBe("Subtitly");
    expect(await evaluate<string>("globalThis.__subtitly.getWindow().getTitle()")).toBe("Subtitly");
    const box = await page.locator(".wiz-top .langbtn").boundingBox();
    expect(box!.x).toBeGreaterThan(700); // top right
    await page.locator(".wiz-top .langbtn").click();
    const names = await page.locator(".langlist .langopt").allInnerTexts();
    expect(names[0]).toBe("English");
    expect(names).toEqual(expect.arrayContaining(["Español", "Deutsch", "Български", "Français", "Қазақ тілі", "Română", "Українська", "Türkçe", "Ελληνικά"]));
    expect(names).toHaveLength(16);
    // alphabetical by their own names after English (the same order a collator gives)
    const rest = names.slice(1);
    expect(rest).toEqual([...rest].sort(new Intl.Collator("en").compare));
    await page.waitForTimeout(300);
    await shot("wizard-1-globe-menu-en");
    // pick another language: the whole screen switches at once, and the choice is kept
    await page.locator('.langopt[data-code="es"]').click();
    await page.waitForSelector("text=Paso 1 de 7").catch(() => undefined);
    await expect.poll(async () => (await api("/api/settings")).uiLang).toBe("es");
    expect(await page.locator(".wiz-top .langbtn").innerText()).toBe("Español");
    expect(await page.title()).toBe("Subtitly");
    await shot("wizard-1-spanish");
    await page.locator(".wiz-top .langbtn").click();
    await page.locator('.langopt[data-code="en"]').click();
    await expect.poll(async () => (await api("/api/settings")).uiLang).toBe("en");
    await page.waitForSelector("text=Step 1 of 7");
  });

  it("walks the wizard: languages, connect (not clicked: it would open a sign-in window), where to use it, the browser, how to use it, ready", async () => {
    await next();
    // step 2 asks to confirm the SUBTITLE language (filled in from Windows); the app's own language is the globe menu
    await page.waitForSelector("text=Subtitle language");
    expect(await page.locator("#sublang").inputValue()).toBe("bg");
    expect(await page.locator('input[name="ui"]').count()).toBe(0);
    await shot("wizard-2-language-en");
    await next();
    await page.waitForSelector("text=Connect OpenRouter");
    expect(await page.getByRole("button", { name: "Connect OpenRouter" }).count()).toBe(1);
    await shot("wizard-3-connect-en");
    await page.getByRole("button", { name: "Skip for now" }).click();
    await page.waitForSelector("text=Where do you want Subtitly?");
    const boxes = await page.locator("[data-choice]").evaluateAll((els) => els.map((e) => ({ id: (e as HTMLInputElement).dataset.choice, on: (e as HTMLInputElement).checked })));
    expect(boxes).toEqual([
      { id: "rightClick", on: true },
      { id: "vlc", on: true },
      { id: "startup", on: true },
    ]);
    // under the VLC item: use the app's subtitle language (on) and bigger subtitles (off)
    expect(await page.locator('[data-setting="vlcUseLang"]').isChecked()).toBe(true);
    expect(await page.locator('[data-setting="vlcBigText"]').isChecked()).toBe(false);
    await page.locator('[data-setting="vlcBigText"]').check();
    await expect.poll(async () => (await api("/api/settings")).vlcBigText).toBe(true);
    // the save answers only after VLC's settings were rewritten: wait until the window shows it, then switch it back
    await expect.poll(() => page.locator('[data-setting="vlcBigText"]').isChecked()).toBe(true);
    await page.waitForTimeout(300);
    await page.locator('[data-setting="vlcBigText"]').uncheck();
    await expect.poll(async () => (await api("/api/settings")).vlcBigText, { timeout: 15_000 }).toBe(false);
    await page.waitForTimeout(450);
    await shot("wizard-4-places-en");
    // Next switches on what is ticked: sandbox registry key, copy of VLC's folder, never the real ones
    await next();
    // the browser step leads with the overlay (every browser, nothing to install; on in a first setup), the tray's way
    // for any video under it, and the Chromium extension folded away as an optional extra; no Firefox add-on
    await page.waitForSelector('.wiz-body[data-step="browser"]');
    expect(await page.locator(".wiz-count").innerText()).toBe("Step 5 of 7");
    await page.waitForSelector("text=Works in every browser, nothing to install.");
    expect(await page.locator('[data-choice="overlay"]').isChecked()).toBe(true);
    expect(await page.locator(".brtray").innerText()).toContain("Get subtitles for what's playing");
    expect(await page.locator("details.brmore").getAttribute("open")).toBeNull();
    expect(await page.locator(".wiz-body").innerText()).not.toMatch(/Firefox/);
    await shot("wizard-5-browser-en");
    await next();
    await page.waitForSelector("text=How you use it");
    expect((await api("/api/settings")).overlay).toBe(true);
    expect(await page.locator(".tour").innerText()).toContain("When a video plays in any browser or app");
    const st = await api("/api/setup");
    expect(st.items).toMatchObject({ rightClick: true, vlc: true, startup: true });
    const { run } = await import("@subtitly/core/node");
    const q = await run("reg.exe", ["query", `${REG_ROOT}\\SystemFileAssociations\\.mp4\\shell\\Subtitly\\command`, "/ve"], { binaryStdout: true });
    expect(q.stdout.toString("utf8")).toContain("--make-subtitles");
    expect(await readFile(join(vlcDir, "lua", "extensions", "subtitly.lua"), "utf8")).toMatch(/local TOKEN = "[0-9a-f]{64}"/);
    const rc = await readFile(join(vlcDir, "vlcrc"), "utf8");
    expect(rc).toContain("extraintf=luaintf");
    // VLC prefers the subtitle language chosen in the app, whichever that is
    expect(rc).toMatch(new RegExp(`^sub-language=${(await api("/api/settings")).subtitleLang}`, "m"));
    await shot("wizard-6-how-en");
    // the setup says once that the app updates itself from GitHub, and where to turn that off
    expect(await page.locator(".tour").innerText()).toContain("Settings > Updates");
    await next();
    await page.waitForSelector("text=You are ready");
    expect(await page.locator(".wiz-count").innerText()).toBe("Step 7 of 7");
    await shot("wizard-7-ready-en");
    // not finished yet: the wizard comes back until the last step is done
    expect((await api("/api/setup")).done).toBe(false);
  });

  it("'Make my first subtitles' finishes the wizard, remembers it, and lands on the start screen", async () => {
    await page.getByRole("button", { name: "Make my first subtitles" }).click();
    await page.waitForSelector("#homehead");
    expect(page.url()).toBe(`http://127.0.0.1:${port}/#/`);
    expect((await api("/api/setup")).done).toBe(true);
  });

  it("a film opens in VLC: the \"Need subtitles?\" bubble is built (never shown in a test), asks once, and a click starts the job", async () => {
    const clip = join(repo, "bakeoff", "media", "03-fawlty-towers-wordplay", "clip.mp4");
    if (!existsSync(clip)) return; // the sample film is not in every checkout
    const film = join(dir, "film2");
    await mkdir(film, { recursive: true });
    const file = join(film, "Мистър Робот S02E08.mp4"); // spaces and Cyrillic
    await copyFile(clip, file);
    const offered = await api("/api/vlc/offer", "POST", { uri: pathToFileURL(file).href });
    expect(offered).toMatchObject({ shown: true });
    await expect.poll(() => evaluate<number>("globalThis.__subtitly.bubbles().count()")).toBe(1);
    // once for each film: the same film again gets no second bubble
    expect(await api("/api/vlc/offer", "POST", { uri: pathToFileURL(file).href })).toEqual({ shown: false, reason: "already-offered" });
    // the bubble's page, in the main window for the screenshot (the real bubble is a separate, frameless window)
    await page.setViewportSize({ width: 340, height: 100 });
    await page.goto(`http://127.0.0.1:${port}/offer.html?id=${offered.id}`);
    await page.waitForSelector(".bubble.asking.in");
    expect(await page.locator(".bubble .text").innerText()).toBe("Need subtitles?");
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS, "bubble-ask-en.png") });
    await page.locator(".bubble .main").click();
    await expect.poll(async () => (await api("/api/jobs")).jobs.find((j: any) => j.input.path === file)?.source).toBe("vlc");
    await page.waitForSelector(".bubble.working, .bubble.failed, .bubble.done");
    await page.screenshot({ path: join(SHOTS, "bubble-working-en.png") });
    await api(`/api/offer/${offered.id}/dismiss`, "POST");
    await expect.poll(() => evaluate<number>("globalThis.__subtitly.bubbles().count()")).toBe(0);
    await page.setViewportSize({ width: 1040, height: 900 });
    await page.goto(`http://127.0.0.1:${port}/#/`);
  });

  it("the extension steps are one click away", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/extension`);
    await page.waitForSelector("text=Add Subtitly to your browser");
    await shot("extension-steps-en");
  });

  it("closing the window hides it (the app stays in the tray) and the server keeps answering", async () => {
    await evaluate("globalThis.__subtitly.getWindow().close()");
    expect(await evaluate<boolean>("globalThis.__subtitly.getWindow().isDestroyed()")).toBe(false);
    expect(await evaluate<boolean>("globalThis.__subtitly.getWindow().isVisible()")).toBe(false);
    expect((await fetch(`http://127.0.0.1:${port}/api/ping`)).ok).toBe(true);
  });

  it("home does not push the extension (on Windows the overlay is the way in every browser); the extension's hello is noted", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/`);
    await page.reload();
    await page.waitForSelector("text=Make subtitles");
    await page.waitForTimeout(800);
    expect(await page.locator("#extprompt").count()).toBe(0);
    await page.screenshot({ path: join(SHOTS, "home-en.png") });
    const ping = await fetch(`http://127.0.0.1:${port}/api/ext/ping`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "chrome-extension://jmcpgodnnnipnkncojamkpihbiefkbkb" },
      body: JSON.stringify({ version: "0.1.0", browser: "Edge" }),
    });
    expect(ping.status).toBe(200);
    await page.reload();
    await page.waitForSelector("text=Make subtitles");
    expect(await page.locator("#extprompt").count()).toBe(0);
  });

  it("settings lists the three set-up switches, the bigger-VLC-text option (off), the Browser section (the overlay first, the extension in use shown open); switching one off undoes it", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/settings`);
    await page.reload();
    await page.waitForSelector("text=Right-click a video to make subtitles");
    expect(await page.locator("[data-setup]:checked").count()).toBe(3);
    expect(await page.locator('[data-setting="vlcBigText"]').isChecked()).toBe(false);
    // Browser: the overlay's switch (on since the setup) leads; the extension said hello from Edge in the test before, so
    // its folded part is open and says where and when
    await page.waitForSelector("#brsec >> text=Works in every browser, nothing to install.");
    expect(await page.locator('#brsec [data-setting="overlay"]').isChecked()).toBe(true);
    expect(await page.locator("#brsec details.brmore").getAttribute("open")).not.toBeNull();
    await page.waitForSelector("text=/Last seen|Edge/");
    await page.screenshot({ path: join(SHOTS, "settings-en.png"), fullPage: true });
    await page.locator('[data-setup="startup"]').uncheck();
    await page.waitForFunction(async (p) => (await (await fetch(`http://127.0.0.1:${p}/api/ping`)).json()).app === "subtitly", port);
    await expect.poll(async () => (await api("/api/setup")).items.startup).toBe(false);
  });

  it("Bulgarian switches the whole window, but the app name stays Subtitly", async () => {
    await api("/api/settings", "PUT", { uiLang: "bg" });
    await page.goto(`http://127.0.0.1:${port}/#/settings`);
    await page.reload();
    await page.waitForSelector("text=Настройки");
    expect(await page.title()).toBe("Subtitly");
    expect(await page.locator(".brand span").innerText()).toBe("Subtitly");
    expect(await evaluate<string>("globalThis.__subtitly.getWindow().getTitle()")).toBe("Subtitly");
    expect(await page.locator(".top .langbtn").innerText()).toBe("Български");
    await page.screenshot({ path: join(SHOTS, "settings-bg.png"), fullPage: true });
    await api("/api/settings", "PUT", { uiLang: "en" });
  });

  it("Quit in Settings stops the whole app", async () => {
    const closed = new Promise<void>((resolve) => app.process().once("exit", () => resolve()));
    await api("/api/quit", "POST");
    await Promise.race([closed, new Promise((_r, rej) => setTimeout(() => rej(new Error("app did not quit")), 20_000))]);
  });
});
