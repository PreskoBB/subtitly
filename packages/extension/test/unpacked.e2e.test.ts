/**
 * The unpacked install after an app update, in a real Chromium browser (Edge, new-headless, throwaway profile; nothing on
 * screen): the browser runs the extension from the app's stable folder; the app's next start refreshes that folder with a
 * newer build (helper syncExtensionFolder, the real code); the RUNNING extension notices the newer files and reloads
 * itself, and the new version's background answers. Branded Chrome (which ignores --load-extension) is proven the way a
 * person loads it, with packages/extension/scripts/unpacked-proof.mjs.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeExtensionCopy } from "../scripts/safe-copy.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type BrowserContext, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { needTools } from "./tools.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..", "..");
// (never dist/ itself: the copy cannot reach the Subtitly app a person runs on this PC; see scripts/safe-copy.mjs)
const dist = safeExtensionCopy(join(repo, "packages", "extension", "dist"));
const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => existsSync(p));
const ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";
const helperDist = join(repo, "packages", "helper", "dist", "extension-folder.js");

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
describe.runIf(process.platform === "win32" && needTools("unpacked.e2e", [[!!EDGE, "Microsoft Edge"], [existsSync(helperDist), "the helper's build (npm run build -w @subtitly/helper)"]]))("the unpacked extension follows its folder (Edge, headless)", () => {
  let dir: string;
  let ctx: BrowserContext;
  let stable: string;
  let sync: (s: string, t: string) => Promise<{ action: string; version: string }>;

  async function buildAs(version: string): Promise<string> {
    const d = join(dir, `app-${version}`);
    await cp(dist, d, { recursive: true });
    const m = JSON.parse(await readFile(join(d, "manifest.json"), "utf8"));
    m.version = version;
    await writeFile(join(d, "manifest.json"), JSON.stringify(m, null, 2));
    return d;
  }
  const runningVersion = async (): Promise<string> => {
    for (let i = 0; i < 40; i++) {
      const page = await ctx.newPage();
      try {
        await page.goto(`chrome-extension://${ID}/options.html`);
        const v = (await page.evaluate(() => chrome.runtime?.getManifest?.().version ?? "")) as string;
        if (v) return v;
      } catch {
        /* the extension is reloading */
      } finally {
        await page.close().catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return "";
  };

  beforeAll(async () => {
    await mkdir(join(repo, ".tmp"), { recursive: true });
    dir = await mkdtemp(join(process.env.SUBTITLY_E2E_TMP || join(repo, ".tmp"), "subtitly-unpacked-"));
    sync = (await import(pathToFileURL(helperDist).href)).syncExtensionFolder;
    stable = join(dir, "data", "browser-extension");
    expect((await sync(await buildAs("0.2.31"), stable)).action).toBe("created");
    ctx = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: EDGE,
      headless: false,
      args: ["--headless=new", "--no-first-run", "--no-default-browser-check", "--mute-audio", `--disable-extensions-except=${stable}`, `--load-extension=${stable}`],
    });
  });

  afterAll(async () => {
    await ctx?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("an app update refreshes the folder while the browser runs, and the extension reloads itself into the new version", async () => {
    expect(await runningVersion()).toBe("0.2.31");
    expect((await sync(await buildAs("0.2.32"), stable)).action).toBe("refreshed");
    // what the five-minute alarm and the popup do: ask the extension to look at its files
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${ID}/options.html`);
    // the extension reloads while it answers: its page closes under the call, which is the point
    await page.evaluate(() => chrome.storage.local.set({ lastReloadAt: 0 }).then(() => chrome.runtime.sendMessage({ type: "checkFiles" })).catch(() => "reloading")).catch(() => "the page went away with the old extension");
    await page.close().catch(() => undefined);
    let v = "";
    for (let i = 0; i < 20 && v !== "0.2.32"; i++) v = await runningVersion();
    expect(v).toBe("0.2.32");
    const page2 = await ctx.newPage();
    for (let i = 0; i < 20; i++) {
      try {
        await page2.goto(`chrome-extension://${ID}/options.html`);
        if (await page2.evaluate(() => !!chrome.runtime?.id)) break;
      } catch {
        /* still reloading */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const note = await page2.evaluate(() => chrome.storage.local.get(["reloadedFrom", "reloadedTo"]));
    expect(note).toMatchObject({ reloadedFrom: "0.2.31", reloadedTo: "0.2.32" });
    // the same files again: no reload loop
    const again = await page2.evaluate(() => chrome.runtime.sendMessage({ type: "checkFiles" }));
    expect(again).toMatchObject({ ok: true, running: "0.2.32" });
  });
});
