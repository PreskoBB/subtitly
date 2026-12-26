import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BatchTranslationError, ModelReplyError, ProviderError } from "@subtitly/core";
import { ffmpegHeaders, shouldFallBack } from "../src/deps.js";
import { findFileByNameAndSize } from "../src/desktop.js";
import { StreamFetchError, classifyError } from "../src/errors.js";
import { UnsupportedHlsError } from "../src/hls-window.js";
import { RefusedAddressError } from "../src/safe-net.js";
import { BRAND, UI_LOCALES, helperKeys, ht, rawTable, stringTable } from "../src/i18n.js";
import { type Job, freshSteps, sanitizeCues } from "../src/jobs.js";
import { KeyStore, dpapi } from "../src/keystore.js";
import { DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSLATION_MODEL, FALLBACK_TRANSLATION_MODEL, TRANSCRIPTION_MODELS, TRANSLATION_MODELS } from "../src/models.js";
import { fetchAccountInfo } from "../src/openrouter-account.js";
import { SettingsStore, defaultSettings, sanitizeSettings } from "../src/settings.js";
import { newToken, tokenMatches } from "../src/token.js";
import { jobLabel, labelLines, overallPercent, statusLines } from "../src/vlc-bridge.js";

const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), "subtitly-misc-"));

describe("string tables", () => {
  const en = stringTable("en");
  const bg = stringTable("bg");

  it("English and Bulgarian have exactly the same keys, none empty", () => {
    expect(Object.keys(bg).sort()).toEqual(Object.keys(en).sort());
    for (const k of helperKeys()) {
      expect(en[k]?.trim(), `en ${k}`).toBeTruthy();
      expect(bg[k]?.trim(), `bg ${k}`).toBeTruthy();
    }
  });

  it("placeholders match between languages", () => {
    const ph = (s: string | undefined): string[] => [...(s ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();
    for (const k of helperKeys()) expect(ph(bg[k]), k).toEqual(ph(en[k]));
  });

  it("the app name is no key of any table and is never translated; no Bulgarian string is left in English by accident", () => {
    expect(BRAND).toBe("Subtitly");
    for (const l of UI_LOCALES) {
      expect(rawTable(l)["app.name"], l).toBeUndefined();
      for (const v of Object.values(rawTable(l))) expect(v, l).not.toMatch(/Субтитрач|Subtitler|Subtitrach/);
    }
    // it appears as the constant inside the sentences of every language that names it
    expect(ht("tray.quit", undefined, "bg")).toBe("Изключи Subtitly");
    const same = helperKeys().filter((k) => en[k] === bg[k] && /[a-z]{4}/i.test(en[k] ?? ""));
    // identical text is only fine for URLs and technical placeholders
    expect(same.filter((k) => !["home.pastePlaceholder", "settings.keyPlaceholder", "error.generic.body", "vlc.working"].includes(k))).toEqual([]);
  });

  it("fills parameters", () => {
    expect(ht("job.heading", { name: "Film" }, "bg")).toBe("Субтитри за Film");
  });
});

describe("settings and models", () => {
  it("defaults: English UI, Scribe v2 for speech, GPT-6 Luna for translation, TV size 2.0, set-up not done", () => {
    const d = defaultSettings();
    expect(d).toMatchObject({ uiLang: "en", translationModel: "openai/gpt-6-luna", transcriptionModel: "elevenlabs/scribe-v2", tvFontScale: 2, setupDone: false });
    expect(DEFAULT_TRANSLATION_MODEL).toBe(d.translationModel);
    expect(DEFAULT_TRANSCRIPTION_MODEL).toBe(d.transcriptionModel);
    expect(d.extension).toMatchObject({ ask: "ask", lastSeen: 0 });
  });

  it("Luna is recommended, Gemini 3.8 Flash is 'best quality' and the automatic fallback, Haiku and DeepSeek are never the default", () => {
    expect(TRANSLATION_MODELS.find((m) => m.recommended)?.id).toBe("openai/gpt-6-luna");
    expect(TRANSLATION_MODELS.find((m) => m.bestQuality)?.id).toBe(FALLBACK_TRANSLATION_MODEL);
    expect(FALLBACK_TRANSLATION_MODEL).toBe("google/gemini-3.8-flash");
    expect(TRANSLATION_MODELS.filter((m) => m.recommended)).toHaveLength(1);
    expect(TRANSCRIPTION_MODELS.filter((m) => m.recommended)).toHaveLength(1);
    expect(TRANSLATION_MODELS.map((m) => m.id)).toEqual(expect.arrayContaining(["anthropic/claude-haiku-5.5", "deepseek/deepseek-v4.1-flash"]));
  });

  it("sanitize keeps types, refuses junk and unknown models", () => {
    const s = sanitizeSettings({ uiLang: "xx", subtitleLang: "BG", tvIp: "not an ip!!", tvFontScale: 99, translationModel: "some/unknown-model", transcriptionModel: 5, extensionIds: ["nope", "a".repeat(32)] }, defaultSettings());
    expect(s.uiLang).toBe("en");
    expect(s.subtitleLang).toBe("bg");
    expect(s.tvIp).toBe("");
    expect(s.tvFontScale).toBe(2);
    expect(s.translationModel).toBe("openai/gpt-6-luna");
    expect(s.transcriptionModel).toBe("elevenlabs/scribe-v2");
    expect(s.extensionIds).toEqual(["a".repeat(32)]);
    expect(sanitizeSettings({ translationModel: "google/gemini-3.8-flash" }, defaultSettings()).translationModel).toBe("google/gemini-3.8-flash");
  });

  it("the window can change language, models and TV only; set-up and extension state have their own endpoints", async () => {
    const dir = await tmp();
    try {
      const a = new SettingsStore(dir);
      await a.load();
      await a.updateFromWindow({ uiLang: "bg", tvIp: "192.168.1.10", setupDone: true, extensionIds: ["a".repeat(32)], extension: { ask: "never" } });
      expect(a.get()).toMatchObject({ uiLang: "bg", tvIp: "192.168.1.10", setupDone: false, extensionIds: [] });
      expect(a.get().extension.ask).toBe("ask");
      await a.update({ setupDone: true });
      const b = new SettingsStore(dir);
      await b.load();
      expect(b.get()).toMatchObject({ uiLang: "bg", tvIp: "192.168.1.10", setupDone: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a save that failed does not stop the later ones", async () => {
    const dir = await tmp();
    try {
      const a = new SettingsStore(dir);
      await a.load();
      // settings.json is a folder for a moment: the save fails (the change stays in memory)
      await mkdir(join(dir, "settings.json"));
      await expect(a.updateFromWindow({ tvIp: "192.168.1.20" })).rejects.toThrow();
      await rm(join(dir, "settings.json"), { recursive: true, force: true });
      await a.updateFromWindow({ tvIp: "192.168.1.30" });
      const b = new SettingsStore(dir);
      await b.load();
      expect(b.get().tvIp).toBe("192.168.1.30");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("token", () => {
  it("is random, new on every start, written for the local companions, and compared in constant time", async () => {
    const dir = await tmp();
    try {
      const t1 = await newToken(dir);
      expect(t1).toMatch(/^[0-9a-f]{64}$/);
      expect(await readFile(join(dir, "token"), "utf8")).toBe(t1);
      const t2 = await newToken(dir);
      expect(t2).not.toBe(t1);
      expect(await readFile(join(dir, "token"), "utf8")).toBe(t2);
      expect(tokenMatches(t2, t2)).toBe(true);
      expect(tokenMatches(t2, t1)).toBe(false);
      expect(tokenMatches(t2, undefined)).toBe(false);
      expect(tokenMatches(t2, ["a"])).toBe(false);
      expect(tokenMatches(t2, "0".repeat(64))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("key store", () => {
  const fake = { protect: async (s: string) => `enc:${Buffer.from(s).toString("base64")}`, unprotect: async (s: string) => Buffer.from(s.replace(/^enc:/, ""), "base64").toString() };

  it("saves encrypted, never as plain text, and reads back", async () => {
    const dir = await tmp();
    try {
      const store = new KeyStore(dir, fake, { searchFrom: [], env: {} });
      expect(await store.get()).toBeUndefined();
      await store.save("sk-or-v1-secretsecret");
      expect(await readFile(join(dir, "openrouter.key"), "utf8")).not.toContain("secretsecret");
      const again = new KeyStore(dir, fake, { searchFrom: [], env: {} });
      expect(await again.get()).toEqual({ key: "sk-or-v1-secretsecret", source: "app" });
      await again.clear();
      expect(await again.get()).toBeUndefined();
      await expect(again.save("short")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the environment variable", async () => {
    const dir = await tmp();
    try {
      const store = new KeyStore(dir, fake, { searchFrom: [], env: { OPENROUTER_API_KEY: "sk-or-env-key-123456" } });
      expect(await store.get()).toEqual({ key: "sk-or-env-key-123456", source: "environment" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("round-trips through real Windows DPAPI", async () => {
    const blob = await dpapi.protect("sk-or-dpapi-test-0000");
    expect(blob).not.toContain("dpapi-test");
    expect(await dpapi.unprotect(blob)).toBe("sk-or-dpapi-test-0000");
  });
});

describe("account info", () => {
  it("maps /key to the fields the window shows, and 401 to 'invalid'", async () => {
    const ok = await fetchAccountInfo("k", (async () => new Response(JSON.stringify({ data: { label: "L", usage: 2, limit: null, limit_remaining: null, is_free_tier: true } }))) as typeof fetch);
    expect(ok).toEqual({ connected: true, label: "L", usageUsd: 2, limitUsd: null, limitRemainingUsd: null, isFreeTier: true });
    expect(await fetchAccountInfo("k", (async () => new Response("{}", { status: 401 })) as typeof fetch)).toEqual({ connected: false, problem: "invalid" });
    expect(
      await fetchAccountInfo("k", (async () => {
        throw new Error("down");
      }) as typeof fetch),
    ).toEqual({ connected: false, problem: "unreachable" });
  });
});

describe("errors and the translation fallback", () => {
  it("classification covers the cases the window explains", () => {
    expect(classifyError(Object.assign(new Error("x"), { code: "ENOENT" })).code).toBe("fileMissing");
    expect(classifyError(Object.assign(new Error("x"), { code: "ENOTFOUND" })).code).toBe("network");
    expect(classifyError("plain string").code).toBe("generic");
  });

  it("a page's stream on the home network and a stream that cannot be listened to get their own plain message, no Try again", () => {
    const home = classifyError(new RefusedAddressError("192.168.1.20"));
    expect(home).toEqual({ code: "localAddress", fix: "none" });
    // also when it arrives wrapped (a fetch whose connection was refused)
    expect(classifyError(new StreamFetchError("fetch failed", { cause: new RefusedAddressError("nas.local") })).code).toBe("localAddress");
    for (const why of ["a live playlist", "a live manifest", "a segment list"]) {
      expect(classifyError(new StreamFetchError(`not a playlist this can read: ${why}`, { cause: new UnsupportedHlsError(why) }))).toEqual({ code: "liveStream", fix: "none" });
    }
    // a protected (DRM) stream says so in its own sentence (0.2.8)
    for (const why of ["a protected (DRM) manifest", "encryption SAMPLE-AES"]) {
      expect(classifyError(new StreamFetchError(`not a playlist this can read: ${why}`, { cause: new UnsupportedHlsError(why) }))).toEqual({ code: "pageDrm", fix: "none" });
    }
    // any other stream failure stays the stream message, with Try again
    expect(classifyError(new StreamFetchError("the stream answered HTTP 403"))).toEqual({ code: "streamFetch", fix: "retry" });
    for (const lang of UI_LOCALES) {
      const t = stringTable(lang);
      for (const k of ["error.localAddress.title", "error.localAddress.body", "error.liveStream.title", "error.liveStream.body", "error.pageDrm.title", "error.pageDrm.body"]) expect(t[k], `${lang} ${k}`).toBeTruthy();
    }
  });

  it("a refusing or badly answering model falls back to Gemini; a bad key, no credit or no network does not", () => {
    expect(shouldFallBack(new ModelReplyError("not json"))).toBe(true);
    expect(shouldFallBack(new BatchTranslationError("batch 1 failed", 1, ["ids"]))).toBe(true);
    expect(shouldFallBack(new ProviderError("OpenRouter 400 bad request: content refused", { status: 400 }))).toBe(true);
    expect(shouldFallBack(new ProviderError("OpenRouter 503 provider error", { status: 503 }))).toBe(true);
    expect(shouldFallBack(new ProviderError("OpenRouter 401 invalid key", { status: 401 }))).toBe(false);
    expect(shouldFallBack(new ProviderError("OpenRouter 402 out of credits", { status: 402 }))).toBe(false);
    expect(shouldFallBack(new ProviderError("network error: fetch failed", { retryable: true }))).toBe(false);
    expect(shouldFallBack(new Error("anything else"))).toBe(false);
  });

  it("player headers sent to ffmpeg are limited to the ones a player sends, CRLF separated", () => {
    expect(ffmpegHeaders("Referer: https://x.example/\nUser-Agent: UA\nX-Evil: 1\nCookie: a=b")).toBe("Referer: https://x.example/\r\nUser-Agent: UA\r\nCookie: a=b\r\n");
    expect(ffmpegHeaders("X-Only: bad")).toBeUndefined();
    expect(ffmpegHeaders(undefined)).toBeUndefined();
  });

  it("cues from the outside are cleaned: numbers, text, order, size", () => {
    const out = sanitizeCues([
      { start: 1000, end: 2500, text: "  Hello \u0000 " },
      { start: 5, end: 3, text: "backwards" },
      { start: "x", end: 9, text: "nope" },
      { start: 3000, end: 4000, text: "" },
      { start: 4000.4, end: 5200.6, text: "Last" },
      null,
    ]);
    expect(out).toEqual([
      { id: 1, start: 1000, end: 2500, text: "Hello" },
      { id: 2, start: 4000, end: 5201, text: "Last" },
    ]);
  });
});

describe("VLC bridge files", () => {
  const job = (over: Partial<Job> = {}): Job => ({
    id: "j1", state: "running", createdAt: 0, source: "vlc", input: { kind: "file", path: "F:\\My Films\\Film Ö.mp4", title: "Film" }, lang: "bg", force: false,
    steps: freshSteps(), costUsd: 0, costKnown: true, ...over,
  });

  it("status lines are tab-separated: id, state, percent, finished, video uri, subtitle uri, label", () => {
    const j = job({ videoUri: "file:///F:/My%20Films/Film%20%C3%96.mp4" });
    j.steps[0]!.state = "done";
    j.steps[1]!.state = "skipped";
    j.steps[2]!.state = "active";
    j.steps[2]!.progress = 0.5;
    const cols = statusLines([j], "en", 1000)[0]!.split("\t");
    expect(cols).toHaveLength(7);
    expect(cols.slice(0, 2)).toEqual(["j1", "running"]);
    expect(Number(cols[2])).toBe(Math.round((0.05 + 0.05 + 0.3 * 0.5) * 100));
    expect(cols[4]).toBe("file:///F:/My%20Films/Film%20%C3%96.mp4");
    expect(cols[5]).toBe("-");
    expect(cols[6]).toBe("Reading the film 25%");
  });

  it("a finished job points at the subtitle file uri and is announced in the UI language; old finished jobs drop out", () => {
    const j = job({ state: "done", finishedAt: 5000, output: { path: "F:\\My Films\\Film Ö.bg.srt", cues: 10, besideVideo: true } });
    const cols = statusLines([j], "bg", 6000)[0]!.split("\t");
    expect(cols[1]).toBe("done");
    expect(cols[3]).toBe("5");
    expect(decodeURIComponent(cols[5]!)).toBe("file:///F:/My Films/Film Ö.bg.srt");
    expect(cols[6]).toBe("Субтитрите са заредени");
    expect(statusLines([j], "en", 5000 + 16 * 60_000)).toEqual([]);
    expect(statusLines([job({ input: { kind: "url", url: "https://x", title: "x" } })], "en", 0)).toEqual([]);
  });

  it("errors carry the plain title, percent never reaches 100 before done", () => {
    expect(jobLabel(job({ state: "error", error: { code: "noKey", fix: "connect" } }), "en")).toBe("The subtitles could not be made: Connect OpenRouter first");
    const j = job();
    j.steps.forEach((s) => (s.state = "done"));
    expect(overallPercent(j)).toBe(99);
    expect(overallPercent(job({ state: "done" }))).toBe(100);
  });

  it("labels.txt has the VLC strings in the chosen language", () => {
    expect(labelLines("bg")).toContain("vlc.title=Subtitly — направи субтитри");
    expect(labelLines("en")).toContain("vlc.title=Subtitly — make subtitles");
    // the on-screen hint names the key, filled in here because VLC's Lua has no placeholders for it
    expect(labelLines("en")).toContain("vlc.hint=Need subtitles? Press F9");
    expect(labelLines("en").some((l) => l.includes("app.name"))).toBe(false);
  });
});

describe("dropped files", () => {
  it("finds a file by name and size in a shallow folder tree, and returns undefined otherwise", async () => {
    const dir = await tmp();
    try {
      await mkdir(join(dir, "a", "b"), { recursive: true });
      await writeFile(join(dir, "a", "b", "Film.mp4"), "12345");
      await writeFile(join(dir, "Film.mp4"), "1234567");
      expect(await findFileByNameAndSize("film.MP4", 5, [dir])).toBe(join(dir, "a", "b", "Film.mp4"));
      expect(await findFileByNameAndSize("Film.mp4", 7, [dir])).toBe(join(dir, "Film.mp4"));
      expect(await findFileByNameAndSize("Film.mp4", 99, [dir])).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a test run never lands on the port or the data of the app a person runs", () => {
  it("without a port and a home of its own, a test process gets another port and another folder", async () => {
    const { DEFAULT_PORT, TEST_DEFAULT_PORT, isTestRun, resolveDirs, resolvePort } = await import("../src/paths.js");
    // a person's PC: the app's own port and folder
    expect(resolvePort({})).toBe(DEFAULT_PORT);
    expect(resolveDirs({ APPDATA: "C:\\Users\\someone\\AppData\\Roaming" }).home).toBe("C:\\Users\\someone\\AppData\\Roaming\\Subtitly");
    // a test (SUBTITLY_TEST=1, or anything the test runner started): never those
    for (const env of [{ SUBTITLY_TEST: "1" }, { VITEST: "true" }]) {
      expect(isTestRun(env)).toBe(true);
      expect(resolvePort(env)).toBe(TEST_DEFAULT_PORT);
      expect(resolveDirs({ ...env, APPDATA: "C:\\Users\\someone\\AppData\\Roaming" }).home).not.toContain("Roaming");
    }
    expect(resolvePort({ SUBTITLY_TEST: "1", SUBTITLY_PORT: "5123" })).toBe(5123);
    expect(TEST_DEFAULT_PORT).not.toBe(DEFAULT_PORT);
  });

  it("only on a throwaway machine does a test use the ordinary folder; the port stays a test's own", async () => {
    const { TEST_DEFAULT_PORT, resolveDirs, resolvePort } = await import("../src/paths.js");
    const appData = "C:\\Users\\someone\\AppData\\Roaming";
    const env = { SUBTITLY_TEST: "1", APPDATA: appData };
    expect(resolveDirs({ ...env, SUBTITLY_DISPOSABLE_MACHINE: "1" }).home).toBe(resolveDirs({ APPDATA: appData }).home);
    expect(resolvePort({ ...env, SUBTITLY_DISPOSABLE_MACHINE: "1" })).toBe(TEST_DEFAULT_PORT);
    for (const v of ["", "0", "true"]) expect(resolveDirs({ ...env, SUBTITLY_DISPOSABLE_MACHINE: v }).home).not.toContain("Roaming");
  });

  it("nothing opens on the desktop from a test: Explorer, the browser, VLC and the file picker are only noted", async () => {
    const { realDesktop, testLaunches } = await import("../src/desktop.js");
    const { openInBrowser } = await import("../src/browsers.js");
    const before = testLaunches().length;
    realDesktop.openExternal("https://example.org/");
    realDesktop.openFolder("C:\\Windows\\notepad.exe");
    expect(await realDesktop.pickVideoFile("Choose a video")).toBeUndefined();
    expect(await realDesktop.resolveDropped("film.mkv", 123)).toBeUndefined();
    realDesktop.playInVlc("C:\\film.mkv");
    openInBrowser({ exe: process.execPath, id: "edge" } as never, "edge://extensions");
    const noted = testLaunches().slice(before).join("\n");
    expect(noted).toContain("rundll32.exe");
    expect(noted).toContain("explorer.exe");
    expect(noted).toContain("the file picker");
    expect(noted).toContain("edge://extensions");
  });
});
