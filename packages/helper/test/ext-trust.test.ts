/**
 * Who may do what through /api/ext/* (no token there: the Origin header, which only a browser extension can send, is the
 * credential), the browser step's routes, and the stable extension folder, on a real helper with stand-ins.
 *
 * Firefox gives every install a random moz-extension://<uuid> and any Firefox add-on can send its own: the app cannot tell
 * one add-on from another. There is no Firefox add-on of Subtitly (in Firefox the overlay shows the subtitles), so every
 * moz-extension:// origin gets 403 on every /api/ext route, also one allowed by an older version of the app.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HelperHandle, startHelper } from "../src/app.js";
import { DEV_EXTENSION_ID } from "../src/extension-info.js";
import { fakeDeps } from "./helpers.js";

const FF_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FF = `moz-extension://${FF_ID}`;
const OTHER_FF = "moz-extension://11111111-2222-4333-8444-555555555555";
const CHROME = `chrome-extension://${DEV_EXTENSION_ID}`;

let dir: string;
let helper: HelperHandle;
let base: string;
const opened: { browser: string; url: string }[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}
const ext = (origin: string, path: string, body: unknown = {}): Promise<Response> => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
const win = (path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> =>
  fetch(`${base}${path}`, { method: init.method ?? "GET", headers: { "Content-Type": "application/json", "X-Subtitly-Token": helper.token }, ...(init.body ? { body: JSON.stringify(init.body) } : {}) });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "subtitly-ext-trust-"));
  const bundled = join(dir, "resources", "extension");
  await mkdir(bundled, { recursive: true });
  await writeFile(join(bundled, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Subtitly", version: "0.2.9" }));
  await writeFile(join(bundled, "background.js"), "// built\n");
  // a settings file of 0.2.5 in which the person had ALLOWED a Firefox add-on: it still loads, the add-on gets nothing
  await mkdir(join(dir, "home"), { recursive: true });
  await writeFile(join(dir, "home", "settings.json"), JSON.stringify({ uiLang: "en", firefoxAddons: [{ id: FF_ID, firstSeen: 1_700_000_000_000, state: "allowed" }] }));
  const port = await freePort();
  helper = await startHelper({
    env: { ...process.env, SUBTITLY_HOME: join(dir, "home"), SUBTITLY_PORT: String(port), SUBTITLY_WORK_DIR: join(dir, "work"), APPDATA: join(dir, "appdata") },
    launch: { file: "C:\\Apps\\Subtitly\\Subtitly.exe", args: [] },
    deps: fakeDeps().deps,
    keyLoad: { searchFrom: [], env: {} },
    refreshIntegrations: false,
    setup: { platform: "linux" },
    extensionDir: bundled,
    browsers: async () => [
      { id: "edge", name: "Microsoft Edge", family: "chromium", exe: process.execPath, isDefault: true, extensionsUrl: "edge://extensions" },
      { id: "firefox", name: "Firefox", family: "firefox", exe: process.execPath, isDefault: false },
    ],
    openBrowser: (b, url) => (opened.push({ browser: b.id, url }), true),
    pageTrackDeps: { meta: async () => ({ subtitles: ["en"], autoCaptions: [] }), captions: async () => [{ id: 1, start: 0, end: 1500, text: "Hello" }] },
    pageTrackLookup: async () => [{ address: "93.184.215.14", family: 4 }],
  });
  base = helper.url.replace(/\/$/, "");
});

afterAll(async () => {
  await helper?.stop().catch(() => undefined);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe("/api/ext: there is no Firefox add-on, so every moz-extension:// origin is refused", () => {
  // every extension route, with a body each would accept from the Chrome extension
  const ROUTES: Array<[string, unknown]> = [
    ["/api/ext/ping", { version: "0.2.9", browser: "Firefox" }],
    ["/api/ext/jobs", { cues: [{ start: 0, end: 1000, text: "Hello" }], sourceLang: "en", title: "t", lang: "bg", confirmPaid: true }],
    ["/api/ext/find-by-title", { title: "Mr. Robot S02E08", lang: "bg" }],
    ["/api/ext/verify-track", { title: "Mr. Robot", lang: "bg", cues: [{ start: 0, end: 1000, text: "x" }] }],
    ["/api/ext/sync-stream", { stream: { url: "https://cdn.example/m.m3u8" }, cues: Array.from({ length: 20 }, (_, i) => ({ start: i * 1000, end: i * 1000 + 500, text: "x" })) }],
    ["/api/ext/page-readable", { pageUrl: "https://www.bilibili.com/video/x" }],
    ["/api/ext/page-track", { pageUrl: "https://www.youtube.com/watch?v=x", lang: "en" }],
    ["/api/ext/estimate", { route: "listen", durationSec: 600 }],
    ["/api/ext/jobs/abcd1234", {}],
    ["/api/ext/jobs/abcd1234/cancel", {}],
    ["/api/ext/jobs/abcd1234/cues", {}],
    ["/api/ext/no-such-route", {}],
  ];

  it("403 on every /api/ext route and on the CORS preflight, for any Firefox add-on id; nothing is noted, nothing runs", async () => {
    for (const origin of [FF, OTHER_FF, "moz-extension://not-a-uuid"]) {
      for (const [path, body] of ROUTES) {
        const r = await ext(origin, path, body);
        expect(r.status, `${origin} ${path}`).toBe(403);
        expect(r.headers.get("access-control-allow-origin"), path).toBeNull();
        expect(await r.json(), path).toEqual({ error: "unknown extension" });
      }
      const pre = await fetch(`${base}/api/ext/jobs`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
      expect(pre.status).toBe(403);
    }
    expect(helper.jobs.list()).toHaveLength(0);
    expect(helper.settings.get().extension.lastSeen).toBe(0);
    // the 0.2.5 add-on that was ALLOWED in this settings file (beforeAll) is refused all the same
    expect(helper.settings.get().firefoxAddons).toEqual([expect.objectContaining({ id: FF_ID, state: "allowed" })]);
  });

  it("never reaches the key, the settings or the window's routes; the window has no Firefox question or route any more", async () => {
    for (const [method, path] of [["GET", "/api/key"], ["GET", "/api/settings"], ["PUT", "/api/settings"], ["POST", "/api/jobs"]] as const) {
      const r = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", Origin: FF }, ...(method === "GET" ? {} : { body: JSON.stringify({ uiLang: "bg" }) }) });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect((await win("/api/extension/firefox", { method: "POST", body: { id: FF_ID, state: "allowed" } })).status).toBe(404);
    const st = await (await win("/api/extension")).json();
    expect(st).not.toHaveProperty("firefoxAddons");
    expect(st).not.toHaveProperty("folderFirefox");
  });

  it("the Chrome extension's fixed id is answered as before (paired); an unknown Chrome id is refused", async () => {
    expect(await (await ext(CHROME, "/api/ext/ping", { version: "0.2.9", browser: "Edge" })).json()).toMatchObject({ paired: true });
    expect((await ext("chrome-extension://abcdefghijklmnopabcdefghijklmnop", "/api/ext/ping")).status).toBe(403);
  });
});

describe("the browser step's routes and the stable folder", () => {
  it("the folder the browsers load is the app's own copy in its data folder, with the shipped files", async () => {
    const st = await (await win("/api/extension")).json();
    expect(st.folder).toBe(join(dir, "home", "browser-extension"));
    expect(JSON.parse(await readFile(join(st.folder, "manifest.json"), "utf8")).version).toBe("0.2.9");
    expect(existsSync(join(st.folder, ".subtitly-folder.json"))).toBe(true);
    // no Firefox add-on and no store: nothing about a listing
    expect(st).not.toHaveProperty("firefox");
    expect(st).not.toHaveProperty("store");
  });

  it("lists the Chromium browsers and opens the chosen one's extensions page (only on the window's request); Firefox gets no add-on", async () => {
    const list = await (await win("/api/extension/browsers")).json();
    expect(list).toEqual({ browsers: [expect.objectContaining({ id: "edge", family: "chromium" })] });
    expect(await (await win("/api/extension/open-page", { method: "POST", body: { browser: "edge" } })).json()).toMatchObject({ ok: true, url: "edge://extensions" });
    expect((await win("/api/extension/open-page", { method: "POST", body: { browser: "firefox" } })).status).toBe(404);
    expect((await win("/api/extension/open-page", { method: "POST", body: { browser: "safari" } })).status).toBe(404);
    expect(opened.map((o) => o.browser)).toEqual(["edge"]);
    // an extension cannot open browsers
    expect((await ext(CHROME, "/api/extension/open-page", { browser: "edge" })).status).toBe(403);
  });

  it("N1: an extension job's yes comes with the price the popup showed (approvedUsd), and the app keeps it with the job", async () => {
    const cues = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, start: i * 2000, end: i * 2000 + 1500, text: `Line ${i}` }));
    const r = await (await ext(CHROME, "/api/ext/jobs", { pageUrl: "https://video.example/n1", cues, sourceLang: "en", lang: "bg", title: "N1", confirmPaid: true, approvedUsd: 0.0123 })).json();
    expect(r.job).toMatchObject({ confirmPaid: true, approvedUsd: 0.0123, source: "extension" });
    await (await ext(CHROME, `/api/ext/jobs/${r.job.id}/cancel`)).json().catch(() => undefined);
  });

  it("the page-track route reads a platform's captions, and refuses an address of this PC or the LAN", async () => {
    const ok = await (await ext(CHROME, "/api/ext/page-track", { pageUrl: "https://www.youtube.com/watch?v=x", lang: "en" })).json();
    expect(ok).toMatchObject({ cues: [{ text: "Hello" }], key: "en" });
    for (const pageUrl of ["http://127.0.0.1:47123/", "http://192.168.1.1/", "http://[::ffff:7f00:1]/", "http://nas/"]) expect((await ext(CHROME, "/api/ext/page-track", { pageUrl, lang: "en" })).status, pageUrl).toBe(400);
  });
});
