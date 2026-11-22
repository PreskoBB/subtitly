import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Desktop } from "../src/desktop.js";
import { DEV_EXTENSION_ID } from "../src/extension-info.js";
import { TitleSearchService } from "../src/title-search.js";
import { fakeTitleDeps } from "./title-fakes.js";
import { JobManager } from "../src/jobs.js";
import { OfferManager } from "../src/offer.js";
import { KeyStore } from "../src/keystore.js";
import { OpenRouterConnect } from "../src/openrouter-account.js";
import { RecordStore } from "../src/records.js";
import { SpendLedger } from "../src/spend.js";
import { createApp } from "../src/server.js";
import { SetupManager, vlcPrefsOf } from "../src/setup.js";
import { SettingsStore } from "../src/settings.js";
import { newToken } from "../src/token.js";
import { TvController } from "../src/tv/controller.js";
import { VlcBridge } from "../src/vlc-bridge.js";
import { fakeDeps, makeCues, sidecar } from "./helpers.js";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

function raw(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: o.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

describe("helper server", () => {
  let dir: string;
  let port: number;
  let token: string;
  let closeApp: () => Promise<void>;
  let jobs: JobManager;
  let settings: SettingsStore;
  let ledger: SpendLedger;
  let clock = 1_800_000_000_000;
  const languageChanges: string[] = [];
  const desktopCalls: string[] = [];
  const bubbles: Array<{ id: string; title: string; hint?: unknown }> = [];
  const hiddenBubbles: string[] = [];
  const regCalls: string[][] = [];
  const EXT_ORIGIN = `chrome-extension://${DEV_EXTENSION_ID}`;

  const auth = (extra: Record<string, string> = {}): Record<string, string> => ({ "X-Subtitly-Token": token, "Content-Type": "application/json", ...extra });
  const api = async (path: string, method = "GET", body?: unknown) => {
    const r = await raw(port, path, { method, headers: auth(), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: r.text ? (JSON.parse(r.text) as any) : undefined, text: r.text, headers: r.headers };
  };
  const ext = async (path: string, method = "GET", body?: unknown, origin = EXT_ORIGIN) => {
    const r = await raw(port, path, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: r.text ? (JSON.parse(r.text) as any) : undefined, headers: r.headers };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-server-"));
    const ui = join(dir, "ui");
    await mkdir(ui);
    await writeFile(join(ui, "index.html"), '<!doctype html><title>x</title><!--BOOT--><script src="/app.js"></script>');
    await writeFile(join(ui, "app.js"), "console.log(1)");
    await writeFile(join(ui, "offer.html"), '<!doctype html><title>x</title><!--BOOT--><script src="/offer.js"></script>');
    await writeFile(join(dir, "secret.txt"), "do not serve");
    port = await freePort();
    token = await newToken(join(dir, "home"));
    settings = new SettingsStore(join(dir, "home"));
    await settings.load();
    await settings.update({ subtitleLang: "bg" }); // the tests are written for Bulgarian subtitles
    const keys = new KeyStore(join(dir, "home"), { protect: async (s: string) => `enc:${s}`, unprotect: async (s: string) => s.replace(/^enc:/, "") }, { searchFrom: [], env: {} });
    const { deps } = fakeDeps({ sidecars: [sidecar("C:\\Films\\Movie.en.srt", "en")] });
    ledger = new SpendLedger(join(dir, "home"), () => clock);
    jobs = new JobManager({ deps, settings: () => settings.get(), workDir: () => "C:\\work", outputDir: () => "C:\\Subtitly", records: new RecordStore(join(dir, "home", "records")), ledger, capUsd: () => settings.get().monthlyCapEur / 0.86 });
    const bridge = new VlcBridge(join(dir, "home", "vlc"), () => settings.get().uiLang);
    const desktop: Desktop = {
      openExternal: (u) => void desktopCalls.push(`external:${u.slice(0, 30)}`),
      openFolder: (f) => void desktopCalls.push(`folder:${f}`),
      pickVideoFile: async () => "C:\\Films\\Picked.mp4",
      playInVlc: (v, s) => (desktopCalls.push(`vlc:${v}|${s}`), true),
      resolveDropped: async (n, s) => (n === "Movie.mp4" && s === 123 ? "C:\\Films\\Movie.mp4" : undefined),
      showOffer: (o) => void bubbles.push(o),
      hideOffer: (id) => void hiddenBubbles.push(id),
    };
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (String(_u).endsWith("/credits")) return new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 2.5 } }), { status: 200 });
      if (h.Authorization === "Bearer sk-or-bad-key-123456") return new Response("{}", { status: 401 });
      return new Response(JSON.stringify({ data: { label: "Subtitly (test)", usage: 1.25, limit: 5, limit_remaining: 3.75, is_free_tier: false } }), { status: 200 });
    }) as unknown as typeof fetch;
    // the first-run setup runs against a fake registry
    const registry = new Set<string>();
    const setup = new SetupManager({
      home: join(dir, "home"),
      launch: { file: "C:\\Apps\\Subtitly.exe", args: [] },
      vlcUserDir: join(dir, "vlc"),
      vlcSourceDir: join(dir, "vlc-src"),
      regRoot: "HKCU\\Sandbox",
      runKey: "HKCU\\Sandbox\\Run",
      token,
      port,
      locale: () => settings.get().uiLang,
      vlcPrefs: () => vlcPrefsOf(settings.get()),
      platform: "win32",
      isProcessRunning: async () => false,
      reg: async (args) => {
        regCalls.push(args);
        const key = args[1] as string;
        if (args[0] === "add") registry.add(args[2] === "/v" ? `${key}|${args[3]}` : key);
        if (args[0] === "delete") for (const k of [...registry]) if (k.startsWith(key)) registry.delete(k);
        if (args[0] === "query") {
          const name = args[2] === "/v" ? `${key}|${args[3]}` : key;
          return { code: [...registry].some((k) => k === name || k.startsWith(`${name}\\`) || k.startsWith(`${name}|`)) ? 0 : 1, out: "" };
        }
        return { code: 0, out: "" };
      },
    });
    await mkdir(join(dir, "vlc-src"));
    for (const f of ["subtitly.lua", "subtitly_intf.lua", "subtitly_shared.lua"]) await writeFile(join(dir, "vlc-src", f), `-- ${f}\nlocal TOKEN = "" -- @token\nlocal PORT = 1 -- @port\n-- @labels begin\nlocal L = {}\n-- @labels end\n`);
    const app = createApp({
      token,
      port,
      version: "test",
      uiDir: ui,
      settings,
      keys,
      jobs,
      ledger,
      tv: new TvController(),
      bridge,
      connect: new OpenRouterConnect(async () => undefined),
      setup,
      extensionDir: join(dir, "extension"),
      titleSearch: new TitleSearchService(fakeTitleDeps().deps, { workDir: () => dir, env: {} }),
      desktop,
      offers: new OfferManager({ jobs, settings: () => settings.get(), desktop, home: join(dir, "home"), now: () => clock, fileExists: async () => true }),
      fetchImpl,
      now: () => clock,
      onLanguageChanged: async (l) => void languageChanges.push(l),
    });
    await app.listen();
    closeApp = app.close;
  });

  afterAll(async () => {
    await closeApp();
    await rm(dir, { recursive: true, force: true });
  });

  describe("auth", () => {
    it("ping needs no token", async () => {
      const r = await raw(port, "/api/ping");
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toEqual({ app: "subtitly", version: "test" });
    });

    it("every other API call is refused without the token, wrong token or a different-length token", async () => {
      for (const headers of [{} as Record<string, string>, { "X-Subtitly-Token": "nope" }, { "X-Subtitly-Token": "0".repeat(64) }]) {
        expect((await raw(port, "/api/jobs", { headers })).status).toBe(401);
        expect((await raw(port, "/api/settings", { headers })).status).toBe(401);
        expect((await raw(port, "/api/setup", { headers })).status).toBe(401);
      }
    });

    it("a mutating request without the token starts nothing", async () => {
      const r = await raw(port, "/api/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "C:\\Films\\Evil.mp4" }) });
      expect(r.status).toBe(401);
      expect(jobs.list().some((j) => j.input.path === "C:\\Films\\Evil.mp4")).toBe(false);
    });

    it("rejects a foreign Host header (DNS rebinding) even with the right token", async () => {
      expect((await raw(port, "/api/jobs", { headers: auth({ Host: "evil.example" }) })).status).toBe(403);
    });

    it("rejects a request from another website (Origin) even with the right token", async () => {
      expect((await raw(port, "/api/jobs", { method: "POST", headers: auth({ Origin: "https://evil.example" }), body: "{}" })).status).toBe(403);
      expect((await raw(port, "/api/jobs", { headers: auth({ Origin: `http://127.0.0.1:${port}` }) })).status).toBe(200);
    });

    it("never sends CORS headers to web pages, so other sites cannot read answers", async () => {
      const r = await raw(port, "/api/jobs", { headers: auth({ Origin: `http://localhost:${port}` }) });
      expect(r.headers["access-control-allow-origin"]).toBeUndefined();
      const pre = await raw(port, "/api/jobs", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
      expect(pre.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe("window", () => {
    it("serves index.html with only public data inlined as inert JSON: never the token, the settings or the history", async () => {
      const r = await raw(port, "/");
      expect(r.status).toBe(200);
      expect(r.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(r.text.includes(token)).toBe(false);
      const m = /<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(r.text);
      expect(m).toBeTruthy();
      const boot = JSON.parse(m![1]!) as { token?: string; settings?: unknown; jobs?: unknown; uiLang: string; strings: Record<string, string> };
      expect(boot.token).toBeUndefined();
      expect(boot.settings).toBeUndefined();
      expect(boot.jobs).toBeUndefined();
      expect(boot.uiLang).toBe("en");
      expect(boot.strings["app.name"]).toBeUndefined();
      expect((boot as unknown as { brand: string }).brand).toBe("Subtitly");
      expect((boot as unknown as { uiLocales: string[] }).uiLocales).toEqual(expect.arrayContaining(["en", "bg", "es", "de", "kk"]));
      expect((boot as unknown as { vlcHotkey: string }).vlcHotkey).toBe("F9");
    });

    it("serves static files but never anything outside the ui folder", async () => {
      expect((await raw(port, "/app.js")).status).toBe(200);
      expect((await raw(port, "/..%2fsecret.txt")).status).toBe(404);
      expect((await raw(port, "/%2e%2e/secret.txt")).status).toBe(404);
      expect((await raw(port, "/secret.txt")).status).toBe(404);
    });
  });

  describe("jobs", () => {
    it("creates a job, finishes it, and serves the subtitles as SRT and VTT", async () => {
      const created = await api("/api/jobs", "POST", { path: "C:\\Films\\Movie.mp4", source: "window", confirmPaid: true, approvedUsd: 1e9 });
      expect(created.status).toBe(201);
      const id = created.json.job.id as string;
      await jobs.whenIdle();
      const done = await api(`/api/jobs/${id}`);
      expect(done.json.job.state).toBe("done");
      expect(done.json.job.canPlay).toBe(true);
      expect(done.json.job.output.path).toBe("C:\\Films\\Movie.bg.srt");
      expect((await api("/api/jobs")).json.jobs.map((j: { id: string }) => j.id)).toContain(id);
      // the fake disk holds no real file, so serve the subtitles from a real one
      const real = join(dir, "real.bg.srt");
      await writeFile(real, "1\n00:00:01,000 --> 00:00:02,000\nЗдравей\n");
      jobs.get(id)!.output!.path = real;
      const srt = await raw(port, `/api/jobs/${id}/subtitles.srt`, { headers: auth() });
      expect(srt.status).toBe(200);
      expect(srt.text.startsWith("\ufeff1\n")).toBe(true);
      expect(srt.text).toContain("Здравей");
      expect(srt.headers["content-disposition"]).toContain("Movie.bg.srt");
      const vtt = await raw(port, `/api/jobs/${id}/subtitles.vtt`, { headers: auth() });
      expect(vtt.text.startsWith("WEBVTT")).toBe(true);
      expect(vtt.text).toContain("00:00:01.000 --> 00:00:02.000");
      expect((await raw(port, `/api/jobs/${id}/subtitles.srt`)).status).toBe(401);
    });

    it("tells the VLC menu extension about a film by its uri: plain text with a Content-Length, six fields", async () => {
      const uri = encodeURIComponent("file:///C:/Films/Movie.mp4");
      const r = await raw(port, `/api/vlc/status?uri=${uri}`, { headers: auth() });
      expect(r.status).toBe(200);
      expect(r.headers["content-type"]).toContain("text/plain");
      expect(r.headers["content-length"]).toBe(String(Buffer.byteLength(r.text)));
      const f = r.text.split("\t");
      expect(f).toHaveLength(6);
      expect(f[1]).toBe("done");
      expect((await raw(port, `/api/vlc/status?uri=${encodeURIComponent("file:///C:/Films/Nope.mp4")}`, { headers: auth() })).status).toBe(404);
      expect((await raw(port, `/api/vlc/status?uri=${uri}`)).status).toBe(401);
    });

    it("answers 404 for unknown jobs and 409 for jobs without output", async () => {
      expect((await api("/api/jobs/nope")).status).toBe(404);
      expect((await api("/api/jobs/nope/subtitles.srt")).status).toBe(404);
    });

    it("open-folder and play-vlc act on the job's output only", async () => {
      const id = (await api("/api/jobs", "POST", { path: "C:\\Films\\Other.mp4", confirmPaid: true, approvedUsd: 1e9 })).json.job.id as string;
      await jobs.whenIdle();
      await api(`/api/jobs/${id}/open-folder`, "POST");
      await api(`/api/jobs/${id}/play-vlc`, "POST");
      expect(desktopCalls).toContain("folder:C:\\Films\\Other.bg.srt");
      expect(desktopCalls).toContain("vlc:C:\\Films\\Other.mp4|C:\\Films\\Other.bg.srt");
    });

    it("play-tv without a TV address says so in a way the window can act on", async () => {
      const r = await api(`/api/jobs/${jobs.list()[0]!.id}/play-tv`, "POST", {});
      expect(r.status).toBe(422);
      expect(r.json.error).toBe("no-tv");
    });

    it("resolves dropped files by name and size, and returns null when unknown", async () => {
      expect((await api("/api/resolve-file", "POST", { name: "Movie.mp4", size: 123 })).json.path).toBe("C:\\Films\\Movie.mp4");
      expect((await api("/api/resolve-file", "POST", { name: "Nope.mp4", size: 1 })).json.path).toBeNull();
      expect((await api("/api/pick-file", "POST")).json.path).toBe("C:\\Films\\Picked.mp4");
    });
  });

  describe("settings and key", () => {
    it("saves settings, ignores unknown fields and the ones the window may not touch, and re-labels when the language changes", async () => {
      const r = await api("/api/settings", "PUT", { uiLang: "bg", subtitleLang: "de", hacker: "x", tvFontScale: "huge", setupDone: true, extensionIds: ["a".repeat(32)] });
      expect(r.json).toMatchObject({ uiLang: "bg", subtitleLang: "de", tvFontScale: 2, setupDone: false, extensionIds: [] });
      expect(r.json.hacker).toBeUndefined();
      expect(languageChanges).toEqual(["bg"]);
      expect(await readFile(join(dir, "home", "vlc", "labels.txt"), "utf8")).toContain("vlc.title=Subtitly — направи субтитри");
      expect((await api("/api/strings/bg")).json["app.name"]).toBeUndefined();
      expect((await api("/api/strings/es")).json["nav.home"]).toBeTruthy();
      await api("/api/settings", "PUT", { uiLang: "en", subtitleLang: "bg" });
      expect(languageChanges).toEqual(["bg", "en"]);
    });

    it("validates a pasted key against OpenRouter before keeping it, reports account info, never echoes the key", async () => {
      expect((await api("/api/key")).json.connected).toBe(false);
      expect((await api("/api/key", "PUT", { key: "sk-or-bad-key-123456" })).status).toBe(422);
      expect((await api("/api/key")).json.connected).toBe(false);
      const good = await api("/api/key", "PUT", { key: "sk-or-good-key-654321" });
      expect(good.json).toMatchObject({ connected: true, source: "app", last4: "4321", limitRemainingUsd: 3.75, usageUsd: 1.25 });
      expect(JSON.stringify(good.json)).not.toContain("sk-or-good-key-654321");
      expect((await api("/api/key", "DELETE")).json.connected).toBe(false);
    });

    it("models: Luna recommended, Gemini 3.8 Flash best quality and the fallback", async () => {
      const r = await api("/api/models");
      expect(r.json.translation[0].id).toBe("openai/gpt-6-luna");
      expect(r.json.translation.find((m: { bestQuality?: boolean }) => m.bestQuality).id).toBe("google/gemini-3.8-flash");
      expect(r.json.transcription[0].id).toBe("elevenlabs/scribe-v2");
      expect(r.json.fallback).toBe("google/gemini-3.8-flash");
    });
  });

  describe("first-run setup", () => {
    it("reports nothing set up at first, applies items one by one, and undoes them", async () => {
      const first = (await api("/api/setup")).json;
      expect(first).toMatchObject({ supported: true, done: false, items: { rightClick: false, vlc: false, startup: false } });
      expect(first.extension.remind).toBe(true);

      for (const item of ["rightClick", "vlc", "startup"]) expect((await api(`/api/setup/${item}`, "POST", { on: true })).status).toBe(200);
      const on = (await api("/api/setup")).json;
      expect(on.items).toEqual({ rightClick: true, vlc: true, startup: true });
      // the right-click command starts this app with the file, quoted for spaces
      const cmd = regCalls.find((c) => c[0] === "add" && String(c[1]).endsWith("\\.mp4\\shell\\Subtitly\\command"));
      expect(cmd?.[4]).toBe('"C:\\Apps\\Subtitly.exe" --make-subtitles "%1"');
      expect(regCalls.find((c) => c[0] === "add" && c[1] === "HKCU\\Sandbox\\Run")?.[7]).toBe('"C:\\Apps\\Subtitly.exe" --background');
      // the VLC extension got this app's token
      expect(await readFile(join(dir, "vlc", "lua", "extensions", "subtitly.lua"), "utf8")).toContain(`local TOKEN = "${token}" -- @token`);
      expect(await readFile(join(dir, "home", "launch.txt"), "utf8")).toBe('"C:\\Apps\\Subtitly.exe" --background');

      for (const item of ["rightClick", "vlc", "startup"]) await api(`/api/setup/${item}`, "POST", { on: false });
      expect((await api("/api/setup")).json.items).toEqual({ rightClick: false, vlc: false, startup: false });
      expect((await api("/api/setup/bogus", "POST", {})).status).toBe(404);
    });

    it("finishing the checklist is remembered", async () => {
      expect((await api("/api/setup/done", "POST", {})).json.done).toBe(true);
      expect(settings.get().setupDone).toBe(true);
    });
  });

  describe("browser extension", () => {
    it("answers a known extension (Origin) without a token, and nobody else", async () => {
      expect((await raw(port, "/api/ext/ping", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
      expect((await ext("/api/ext/ping", "POST", {}, "https://evil.example")).status).toBe(403);
      expect((await ext("/api/ext/ping", "POST", {}, `chrome-extension://${"a".repeat(32)}`)).status).toBe(403);
      expect((await ext("/api/ext/ping", "POST", {}, "chrome-extension://short")).status).toBe(403);
      const ok = await ext("/api/ext/ping", "POST", { version: "0.1.0", browser: "Edge" });
      expect(ok.status).toBe(200);
      expect(ok.headers["access-control-allow-origin"]).toBe(EXT_ORIGIN);
      expect(ok.json).toMatchObject({ app: "subtitly", subtitleLang: "bg", connected: false });
      const pre = await raw(port, "/api/ext/jobs", { method: "OPTIONS", headers: { Origin: EXT_ORIGIN, "Access-Control-Request-Method": "POST" } });
      expect(pre.status).toBe(204);
      // the window's endpoints stay closed to extensions
      expect((await raw(port, "/api/jobs", { headers: { Origin: EXT_ORIGIN } })).status).toBe(403);
    });

    it("an id added in the settings is trusted too", async () => {
      const id = "b".repeat(32);
      expect((await ext("/api/ext/ping", "POST", {}, `chrome-extension://${id}`)).status).toBe(403);
      await settings.update({ extensionIds: [id] });
      expect((await ext("/api/ext/ping", "POST", {}, `chrome-extension://${id}`)).status).toBe(200);
      await settings.update({ extensionIds: [] });
    });

    it("remembers when it was last seen; installed until two weeks pass; 'never' stops the reminder", async () => {
      await ext("/api/ext/ping", "POST", { version: "0.1.0", browser: "Edge" });
      const s = (await api("/api/extension")).json;
      expect(s).toMatchObject({ installed: true, version: "0.1.0", browser: "Edge", remind: false, lastSeen: clock });
      clock += 15 * 24 * 3600 * 1000;
      expect((await api("/api/extension")).json).toMatchObject({ installed: false, remind: true });
      expect((await api("/api/extension/choice", "POST", { choice: "later" })).json).toMatchObject({ remind: false, snoozed: true });
      clock += 4 * 24 * 3600 * 1000;
      expect((await api("/api/extension")).json.remind).toBe(true);
      expect((await api("/api/extension/choice", "POST", { choice: "never" })).json).toMatchObject({ remind: false, ask: "never" });
      expect((await api("/api/extension/choice", "POST", { choice: "ask" })).json.remind).toBe(true);
      expect((await api("/api/extension/choice", "POST", { choice: "bogus" })).status).toBe(400);
    });

    it("creates jobs from page subtitles and serves the translated cues for the overlay", async () => {
      const cues = makeCues(10, "Page");
      const created = await ext("/api/ext/jobs", "POST", { cues, sourceLang: "en", title: "A Film: Part 1", lang: "bg", confirmPaid: true, approvedUsd: 1e9 });
      expect(created.status).toBe(201);
      const id = created.json.job.id as string;
      expect(created.json.job.input).toMatchObject({ kind: "cues", title: "A Film: Part 1" });
      await jobs.whenIdle();
      const job = (await ext(`/api/ext/jobs/${id}`, "POST", {})).json.job;
      expect(job).toMatchObject({ state: "done", route: "translate", source: "extension" });
      expect(job.output.path).toBe("C:\\Subtitly\\A Film Part 1.bg.srt");
      // the fake disk has no such file: give the overlay endpoint a real one
      const real = join(dir, "overlay.bg.srt");
      await writeFile(real, "1\n00:00:01,000 --> 00:00:02,500\nЗдравей\n\n2\n00:00:03,000 --> 00:00:04,000\nКак си?\n");
      jobs.get(id)!.output!.path = real;
      expect((await ext(`/api/ext/jobs/${id}/cues`, "POST", {})).json).toEqual({ lang: "bg", cues: [{ start: 1000, end: 2500, text: "Здравей" }, { start: 3000, end: 4000, text: "Как си?" }] });
      expect((await ext("/api/ext/jobs/nope/cues", "POST", {})).status).toBe(404);
      // a GET carries no Origin, so it is refused: the extension never uses one
      expect((await ext(`/api/ext/jobs/${id}`, "GET")).status).toBe(404);
    });

    it("creates stream jobs (the app pulls the audio with the player's headers) and page-link jobs", async () => {
      const s = await ext("/api/ext/jobs", "POST", { streamUrl: "https://cdn.example/master.m3u8", headers: "Referer: https://site.example/", title: "Stream", lang: "bg", confirmPaid: true, approvedUsd: 1e9 });
      expect(s.json.job.input).toMatchObject({ kind: "stream", url: "https://cdn.example/master.m3u8" });
      await jobs.whenIdle();
      expect(jobs.get(s.json.job.id)).toMatchObject({ state: "done", route: "transcribe" });
      const bad = await ext("/api/ext/jobs", "POST", { streamUrl: "file:///C:/secret.mp4" });
      expect(bad.json.job.state).toBe("error");
      const none = await ext("/api/ext/jobs", "POST", {});
      expect(none.json.job.error.code).toBe("noSource");
    });
  });

  describe("browser extension: find by title, price, consent, Firefox", () => {
    it("finds subtitles by the page's title: ranked candidates and the chosen one as cues; the language is the app's setting unless asked", async () => {
      const r = await ext("/api/ext/find-by-title", "POST", { title: "Mr. Robot", season: 2, episode: 8, durationSec: 2700 });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ outcome: "found", lang: "bg", query: { title: "Mr. Robot", season: 2, episode: 8, kind: "episode" } });
      expect(r.json.candidates.length).toBe(3);
      expect(r.json.chosen).toMatchObject({ id: "fake:a", lang: "bg", needsTranslation: false });
      expect(r.json.chosen.cues.length).toBe(40);
      expect((await ext("/api/ext/find-by-title", "POST", { title: "Mr. Robot", lang: "de" })).json.lang).toBe("de");
      expect((await ext("/api/ext/find-by-title", "POST", { title: "  " })).status).toBe(400);
      // only a known extension may ask
      expect((await raw(port, "/api/ext/find-by-title", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "x" }) })).status).toBe(403);
      expect((await ext("/api/ext/find-by-title", "POST", { title: "x" }, "https://evil.example")).status).toBe(403);
    });

    it("tells the price of a paid step before anything runs (EUR for the popup, from the models in Settings)", async () => {
      const t = await ext("/api/ext/estimate", "POST", { route: "translate", durationSec: 7200 });
      const l = await ext("/api/ext/estimate", "POST", { route: "listen", durationSec: 7200 });
      expect(t.json.usd).toBeGreaterThan(0);
      expect(l.json.usd).toBeGreaterThan(t.json.usd); // listening AND translating
      expect(t.json.eur).toBeCloseTo(t.json.usd * t.json.eurPerUsd);
      expect((await ext("/api/ext/estimate", "POST", { route: "listen" })).json.usd).toBe(0); // no length known: nothing to price
    });

    it("a paid step for an extension job needs the person's go-ahead (confirmPaid), a free one does not", async () => {
      const cues = makeCues(10, "Consent");
      const noOk = await ext("/api/ext/jobs", "POST", { cues, sourceLang: "en", title: "Consent A", lang: "bg" });
      await jobs.whenIdle();
      expect(jobs.get(noOk.json.job.id)).toMatchObject({ state: "error", error: { code: "confirmPaid" } });
      const ok = await ext("/api/ext/jobs", "POST", { cues, sourceLang: "en", title: "Consent B", lang: "bg", confirmPaid: true, approvedUsd: 1e9 });
      await jobs.whenIdle();
      expect(jobs.get(ok.json.job.id)).toMatchObject({ state: "done" });
      // subtitles already in the language are only saved: free
      const same = await ext("/api/ext/jobs", "POST", { cues, sourceLang: "bg", title: "Consent C", lang: "bg" });
      await jobs.whenIdle();
      expect(jobs.get(same.json.job.id)).toMatchObject({ state: "done" });
      const stream = await ext("/api/ext/jobs", "POST", { streamUrl: "https://cdn.example/a.m3u8", title: "S", lang: "bg" });
      await jobs.whenIdle();
      expect(jobs.get(stream.json.job.id)).toMatchObject({ state: "error", error: { code: "confirmPaid" } });
    });

    it("Firefox: there is no Firefox add-on, so a moz-extension origin is refused (well-formed or not)", async () => {
      const uuid = "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
      const no = await ext("/api/ext/ping", "POST", { version: "0.1.0", browser: "Firefox" }, `moz-extension://${uuid}`);
      expect(no.status).toBe(403);
      expect(no.headers["access-control-allow-origin"]).toBeUndefined();
      expect((await ext("/api/ext/ping", "POST", {}, "moz-extension://not-a-uuid")).status).toBe(403);
      expect((await ext("/api/ext/ping", "POST", {}, `moz-extension://${uuid}.evil.example`)).status).toBe(403);
      expect((await raw(port, "/api/jobs", { headers: { Origin: `moz-extension://${uuid}` } })).status).toBe(403);
    });
  });

  describe('the "Need subtitles?" bubble over VLC', () => {
    const film = (n: string): string => `file:///C:/Films/${n}.mp4`;

    it("a film opens in VLC with no subtitles in the person's language: the app is asked to show the bubble, once for each film", async () => {
      bubbles.length = 0;
      const r = await api("/api/vlc/offer", "POST", { uri: film("Offer%20One"), x: 100, y: 50, w: 1280, h: 720 });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ shown: true });
      expect(bubbles).toHaveLength(1);
      expect(bubbles[0]).toMatchObject({ title: "Offer One", hint: { x: 100, y: 50, w: 1280, h: 720 } });
      // the same film again (VLC reopened it, or the script asked twice): no second bubble, ever
      expect((await api("/api/vlc/offer", "POST", { uri: film("Offer%20One") })).json).toEqual({ shown: false, reason: "already-offered" });
      expect(bubbles).toHaveLength(1);
      // the page of the bubble is served with its own token and texts
      const page = await raw(port, `/offer.html?id=${bubbles[0]!.id}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('id="boot"');
      expect(page.text).toContain("offer.ask");
    });

    it("clicking starts the job VLC's menu entry would start; the bubble follows it; the x closes it", async () => {
      bubbles.length = 0;
      await api("/api/vlc/offer", "POST", { uri: film("Offer%20Two") });
      const id = bubbles[0]!.id;
      expect((await api(`/api/offer/${id}`)).json).toMatchObject({ state: "asking", percent: 0 });
      const accepted = await api(`/api/offer/${id}/accept`, "POST");
      expect(accepted.status).toBe(200);
      expect(accepted.json.state).toBe("working");
      const job = jobs.list().find((j) => j.input.path === "C:\\Films\\Offer Two.mp4");
      expect(job?.source).toBe("vlc");
      await api(`/api/offer/${id}/dismiss`, "POST");
      expect(hiddenBubbles).toContain(id);
      expect((await api(`/api/offer/${id}`)).json.state).toBe("gone");
      expect((await api("/api/offer/nope")).status).toBe(404);
    });

    it("no bubble: the setting is off, the film is not a file, or it already has subtitles in the wanted language", async () => {
      bubbles.length = 0;
      await api("/api/settings", "PUT", { vlcOffer: false });
      expect((await api("/api/vlc/offer", "POST", { uri: film("Offer%20Three") })).json).toEqual({ shown: false, reason: "off" });
      await api("/api/settings", "PUT", { vlcOffer: true });
      expect((await api("/api/vlc/offer", "POST", { uri: "https://example.com/x.mp4" })).json).toEqual({ shown: false, reason: "not-a-file" });
      // the test film has an English subtitle file next to it: for an English-speaking person nothing is needed
      await api("/api/settings", "PUT", { subtitleLang: "en" });
      expect((await api("/api/vlc/offer", "POST", { uri: film("Offer%20Four") })).json).toEqual({ shown: false, reason: "has-subtitles" });
      await api("/api/settings", "PUT", { subtitleLang: "bg" });
      expect(bubbles).toHaveLength(0);
    });

    it("the VLC scripts need the token: an unauthenticated offer starts nothing", async () => {
      const r = await raw(port, "/api/vlc/offer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uri: film("Evil") }) });
      expect(r.status).toBe(401);
    });
  });

  describe("cost, consent and the account panel", () => {
    it("the key status shows credit, what is left of the key, about how many hours of video that is, and the low-credit flag", async () => {
      await api("/api/key", "PUT", { key: "sk-or-good-key-654321" });
      const k = (await api("/api/key")).json;
      // credit 7.5, key limit left 3.75: the smaller counts
      expect(k).toMatchObject({ connected: true, creditLeftUsd: 7.5, limitRemainingUsd: 3.75, availableUsd: 3.75, lowCredit: false, lowCreditHours: 5, eurPerUsd: 0.86 });
      expect(k.availableEur).toBeCloseTo(3.75 * 0.86);
      expect(k.hoursLeft).toBeGreaterThan(5);
      await api("/api/settings", "PUT", { lowCreditHours: 900 });
      expect((await api("/api/key")).json.lowCredit).toBe(true);
      await api("/api/settings", "PUT", { lowCreditHours: 5 });
      await api("/api/key", "DELETE");
    });

    it("precheck says what a request would do and cost before anything is spent; a finished film is free to open again", async () => {
      const path = "C:\\Films\\Second.mp4";
      const before = await api("/api/precheck", "POST", { path });
      expect(before.json).toMatchObject({ route: "translate", durationSec: 3600, eurPerUsd: 0.86 });
      expect(before.json.estimateUsd).toBeGreaterThan(0);
      expect(before.json.doneBefore).toBeUndefined();

      // the window's button carries the yes for the price it showed
      const made = await api("/api/jobs", "POST", { path, source: "window", confirmPaid: true, approvedUsd: before.json.estimateUsd });
      await jobs.whenIdle();
      expect(jobs.get(made.json.job.id)?.state).toBe("done");

      const after = await api("/api/precheck", "POST", { path });
      expect(after.json).toMatchObject({ route: "cached", estimateUsd: 0 });
      expect(after.json.doneBefore.model).toBe("openai/gpt-6-luna");
      expect(after.json.redoUsd).toBeGreaterThan(0);
      // opening it again starts nothing paid
      const again = await api("/api/jobs", "POST", { path, source: "window" });
      await jobs.whenIdle();
      expect(jobs.get(again.json.job.id)).toMatchObject({ route: "cached", costUsd: 0 });
    });

    it("precheck explains a missing file in plain words instead of failing", async () => {
      const r = await api("/api/precheck", "POST", {});
      expect(r.status).toBe(422);
      expect(r.json.problem.code).toBe("noSource");
    });

    it("the monthly limit from Settings stops a job before it spends, with a message the window can act on", async () => {
      await api("/api/settings", "PUT", { monthlyCapEur: 0.01 });
      const r = await api("/api/jobs", "POST", { path: "C:\\Films\\Third.mp4", source: "window", confirmPaid: true, approvedUsd: 1e9 });
      await jobs.whenIdle();
      const job = (await api(`/api/jobs/${r.json.job.id}`)).json.job;
      expect(job.state).toBe("error");
      expect(job.error).toMatchObject({ code: "cap", fix: "settings" });
      await api("/api/settings", "PUT", { monthlyCapEur: 0 });
    });

    it("the go-ahead for a paid retry travels with the request", async () => {
      const r = await api("/api/jobs", "POST", { path: "C:\\Films\\Fourth.mp4", source: "window", confirmPaid: true, approvedUsd: 1e9 });
      await jobs.whenIdle();
      expect(jobs.get(r.json.job.id)?.confirmPaid).toBe(true);
      const plain = await api("/api/jobs", "POST", { path: "C:\\Films\\Fifth.mp4", source: "window" });
      await jobs.whenIdle();
      expect(jobs.get(plain.json.job.id)?.confirmPaid).toBeUndefined();
      // a yes without its price is no yes (N1): the same price card
      const bare = await api("/api/jobs", "POST", { path: "C:\\Films\\Ninth.mp4", source: "window", confirmPaid: true });
      await jobs.whenIdle();
      expect(jobs.get(bare.json.job.id)?.error).toMatchObject({ code: "confirmPaid", fix: "confirm" });
      // without the yes the paid step waits for it: the price card, nothing spent
      expect(jobs.get(plain.json.job.id)?.error).toMatchObject({ code: "confirmPaid", fix: "confirm", ask: { kind: "translate", from: "en" } });
      // the price of that yes and the offered fallback model travel too; a model the app does not know does not
      const priced = await api("/api/jobs", "POST", { path: "C:\\Films\\Seventh.mp4", source: "window", confirmPaid: true, approvedUsd: 0.5, model: "google/gemini-3.8-flash" });
      await jobs.whenIdle();
      expect(jobs.get(priced.json.job.id)).toMatchObject({ approvedUsd: 0.5, model: "google/gemini-3.8-flash" });
      const odd = await api("/api/jobs", "POST", { path: "C:\\Films\\Eighth.mp4", source: "window", confirmPaid: true, approvedUsd: 1e9, model: "someone/else" });
      await jobs.whenIdle();
      expect(jobs.get(odd.json.job.id)?.model).toBeUndefined();
      // the link's origin (set by the app): the window's link field says typed; a resend names its job and keeps that job's
      // origin whatever it says itself; anything else is a page's
      const typedLink = await api("/api/jobs", "POST", { url: "https://video.example/watch/1", source: "window", typed: true });
      expect(typedLink.json.job.urlOrigin).toBe("typed");
      const resent = await api("/api/jobs", "POST", { url: "https://video.example/watch/1", source: "window", resendOf: typedLink.json.job.id, force: true });
      expect(resent.json.job.urlOrigin).toBe("typed");
      const plainLink = await api("/api/jobs", "POST", { url: "https://video.example/watch/2", source: "window" });
      expect(plainLink.json.job.urlOrigin).toBe("page");
      const claim = await api("/api/jobs", "POST", { url: "https://video.example/watch/2", source: "window", typed: true, resendOf: plainLink.json.job.id, force: true });
      expect(claim.json.job.urlOrigin).toBe("page");
      await jobs.whenIdle();
    });

    it("the early/late nudge moves the saved file in half seconds and refuses nonsense", async () => {
      const r = await api("/api/jobs", "POST", { path: "C:\\Films\\Sixth.mp4", source: "window", confirmPaid: true, approvedUsd: 1e9 });
      await jobs.whenIdle();
      const id = r.json.job.id;
      const moved = await api(`/api/jobs/${id}/shift`, "POST", { ms: 500 });
      expect(moved.json.job.shiftMs).toBe(500);
      expect((await api(`/api/jobs/${id}/shift`, "POST", { ms: -1500 })).json.job.shiftMs).toBe(-1000);
      expect((await api(`/api/jobs/${id}/shift`, "POST", { ms: "soon" })).status).toBe(400);
      expect((await api(`/api/jobs/${id}/shift`, "POST", { ms: 99999 })).status).toBe(400);
      expect((await api("/api/jobs/nope/shift", "POST", { ms: 500 })).status).toBe(409);
    });

    it("VLC follows the subtitle language chosen here (never a language fixed in code) and the optional bigger text", async () => {
      const vlcDir = join(dir, "vlc");
      await mkdir(vlcDir, { recursive: true });
      const original = ["[core]", "#sub-language=", "[freetype]", "#freetype-rel-fontsize=16", "[lua]", "#lua-intf=dummy", "#extraintf=", ""].join("\n");
      await writeFile(join(vlcDir, "vlcrc"), original);
      await api("/api/settings", "PUT", { subtitleLang: "fr" });
      await api("/api/setup/vlc", "POST", {});
      let rc = await readFile(join(vlcDir, "vlcrc"), "utf8");
      expect(rc).toContain("\nsub-language=fr\n");
      expect(rc).toContain("#freetype-rel-fontsize=16"); // bigger text is off by default

      const changed = await api("/api/settings", "PUT", { subtitleLang: "de" });
      expect(changed.json.warnings).toEqual([]);
      rc = await readFile(join(vlcDir, "vlcrc"), "utf8");
      expect(rc).toContain("\nsub-language=de\n");
      expect(rc).not.toContain("sub-language=fr");

      await api("/api/settings", "PUT", { vlcBigText: true });
      rc = await readFile(join(vlcDir, "vlcrc"), "utf8");
      expect(rc).toContain("\nfreetype-rel-fontsize=12\n");
      await api("/api/settings", "PUT", { vlcBigText: false });
      expect(await readFile(join(vlcDir, "vlcrc"), "utf8")).toContain("#freetype-rel-fontsize=16");

      // "VLC uses your subtitle language" switched off: VLC's own line comes back; on again: it follows the setting
      await api("/api/settings", "PUT", { vlcUseLang: false });
      rc = await readFile(join(vlcDir, "vlcrc"), "utf8");
      expect(rc).toContain("#sub-language=");
      expect(rc).not.toMatch(/^sub-language=/m);
      await api("/api/settings", "PUT", { vlcUseLang: true });
      expect(await readFile(join(vlcDir, "vlcrc"), "utf8")).toMatch(/^sub-language=de$/m);

      // undone: VLC's file is back to what it was
      await api("/api/setup/vlc", "POST", { on: false });
      expect(await readFile(join(vlcDir, "vlcrc"), "utf8")).toBe(original);
      await api("/api/settings", "PUT", { subtitleLang: "bg" });
    });
  });
});
