/**
 * The app's windows show the app's own pages only, and nothing in them gets a permission:
 *  - every page that is not the app's own (a target=_blank link, window.open, OpenRouter's sign-in) goes to the person's
 *    browser through shell.openExternal, http(s) only; no window of the app ever loads a remote address;
 *  - camera, microphone and notifications are refused in the default session and in any other session or partition;
 *  - the window gets the API token from the app (a request header), never from the page.
 * shell.openExternal is replaced inside the test app: the owner's browser never opens. Hidden (SUBTITLY_TEST=1).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { type ElectronApplication, type Page, _electron } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");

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
if (notLaunchable) console.warn(`window-safety.test: skipped, Electron not launched: ${notLaunchable}`);

describe.runIf(process.platform === "win32" && !notLaunchable)("the app's windows", () => {
  let dir = "";
  let home = "";
  let port = 0;
  let app: ElectronApplication;
  let page: Page;
  const base = () => `http://127.0.0.1:${port}/`;
  const opened = () => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened.slice());
  const windowUrls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-winsafety-"));
    home = join(dir, "home");
    port = await freePort();
    app = await _electron.launch({
      executablePath: electronPath as unknown as string,
      // Chromium's fake camera and microphone: without the app's refusal a page would get them (FINAL-QA F1 saw exactly that)
      args: [appDir, "--use-fake-device-for-media-stream"],
      env: { ...process.env, SUBTITLY_TEST: "1", SUBTITLY_HOME: home, SUBTITLY_PORT: String(port), SUBTITLY_TEST_NO_KEY: "1", SUBTITLY_NO_ONLINE_SEARCH: "1", SUBTITLY_MEDIA_SESSION_EXE: "none", SUBTITLY_TEST_REG_ROOT: "HKCU\\Software\\SubtitlyTestSafety\\Classes", SUBTITLY_TEST_VLC_DIR: join(dir, "vlc") },
    });
    // the person's browser is never opened by a test: record what the app would have opened instead
    await app.evaluate(({ shell }) => {
      (globalThis as unknown as { __opened: string[] }).__opened = [];
      shell.openExternal = async (url: string) => {
        (globalThis as unknown as { __opened: string[] }).__opened.push(url);
      };
    });
    page = await app.firstWindow();
    await page.waitForSelector(".wiz");
  }, 120_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    const { run } = await import("@subtitly/core/node");
    await run("reg.exe", ["delete", "HKCU\\Software\\SubtitlyTestSafety", "/f"]).catch(() => undefined);
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("the window got its settings with the token the app added (the page itself never had it)", async () => {
    const token = (await readFile(join(home, "token"), "utf8")).trim();
    const html = await page.content();
    expect(html.includes(token)).toBe(false);
    expect(await page.evaluate(() => document.getElementById("boot")?.textContent ?? "")).not.toContain(token);
    // the wizard rendered from the settings the page loaded through the API
    expect(await page.locator(".wiz-count").innerText()).toMatch(/1/);
  });

  it("links and window.open go to the person's browser, http(s) only; no window of the app loads them", async () => {
    const before = (await windowUrls()).length;
    await page.evaluate(() => {
      const a = document.createElement("a");
      a.href = "https://example.org/a-result";
      a.target = "_blank";
      a.id = "ext-link";
      a.textContent = "x";
      document.body.appendChild(a);
    });
    await page.click("#ext-link");
    await page.evaluate(() => {
      window.open("https://example.com/search?q=film");
      window.open("file:///C:/Windows/System32/notepad.exe");
      window.open("javascript:alert(1)");
      window.open("ms-settings:privacy");
      window.open("https://user:pass@example.net/");
    });
    await expect.poll(async () => (await opened()).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(800);
    expect(await opened()).toEqual(["https://example.org/a-result", "https://example.com/search?q=film"]);
    const urls = await windowUrls();
    expect(urls.length).toBe(before);
    for (const u of urls) expect(u === "" || u.startsWith(base()) || u.startsWith("file:") || u === "about:blank", u).toBe(true);
  });

  it("OpenRouter's sign-in opens in the person's browser (loopback callback, PKCE), not in a window of the app", async () => {
    const token = (await readFile(join(home, "token"), "utf8")).trim();
    const r = await fetch(`${base()}api/key/connect`, { method: "POST", headers: { "X-Subtitly-Token": token, "Content-Type": "application/json" }, body: "{}" });
    expect(r.status).toBe(200);
    await expect.poll(async () => (await opened()).find((u) => u.startsWith("https://openrouter.ai/auth")), { timeout: 10_000 }).toBeTruthy();
    const auth = new URL((await opened()).find((u) => u.startsWith("https://openrouter.ai/auth")) as string);
    expect(auth.searchParams.get("callback_url")).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    for (const u of await windowUrls()) expect(u.includes("openrouter.ai"), u).toBe(false);
  });

  it("camera, microphone and notifications are refused, in the app's window and in any other session", async () => {
    const own = await page.evaluate(async () => {
      const n = await Notification.requestPermission().catch((e: Error) => `error ${e.name}`);
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "GRANTED", (e: Error) => e.name);
      const cam = await navigator.mediaDevices.getUserMedia({ video: true }).then(() => "GRANTED", (e: Error) => e.name);
      return { n, mic, cam };
    });
    expect(own).toEqual({ n: "denied", mic: "NotAllowedError", cam: "NotAllowedError" });
    // a session made later (any partition) gets the same refusal: a hidden window in its own partition asks for all three
    // (a page from 127.0.0.1: a secure context, where the browser would offer camera and microphone at all)
    const other = await app.evaluate(async ({ BrowserWindow }, url) => {
      const w = new BrowserWindow({ show: false, webPreferences: { partition: "persist:test-other", sandbox: true, contextIsolation: true, offscreen: true } });
      await w.loadURL(url);
      const r = await w.webContents.executeJavaScript(`(async () => {
        const n = await Notification.requestPermission().catch((e) => "error " + e.name);
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "GRANTED", (e) => e.name);
        const cam = await navigator.mediaDevices.getUserMedia({ video: true }).then(() => "GRANTED", (e) => e.name);
        return { n, mic, cam };
      })()`);
      w.destroy();
      return r as { n: string; mic: string; cam: string };
    }, `${base()}app.js`);
    expect(other).toEqual({ n: "denied", mic: "NotAllowedError", cam: "NotAllowedError" });
  });
});
