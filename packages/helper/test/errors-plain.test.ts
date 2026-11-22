import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProviderError } from "@subtitly/core";
import { UI_LOCALES, rawTable } from "../src/i18n.js";
import { classifyError } from "../src/errors.js";

describe("what the person reads when something goes wrong is never a raw error", () => {
  it("the owner's crash text is classified, and its technical text is not part of any screen string", () => {
    const raw = new RangeError('The value of "delay" is out of range. It must be an integer. Received 1114960.4 [ERR_OUT_OF_RANGE]');
    const c = classifyError(raw);
    expect(c.code).toBe("generic");
    expect(c.fix).toBe("retry");
    // the detail is kept on the job (for "Copy details"), but no string of any language has a place for it
    for (const code of UI_LOCALES) {
      const t = rawTable(code);
      expect(t["error.generic.body"], code).toBeTruthy();
      expect(t["error.generic.body"], `${code} generic body must not interpolate the raw detail`).not.toContain("{detail}");
      expect(t["fix.copyDetails"], code).toBeTruthy();
    }
  });

  it("the window code does not print a raw message anywhere (the generic body is fixed text, the home form too)", () => {
    const ui = readFileSync(join(__dirname, "..", "ui", "app.js"), "utf8");
    expect(ui).not.toMatch(/error\.generic\.body"\s*,\s*\{\s*detail/);
    expect(ui).not.toMatch(/error\.generic\.title"\)\s*\+\s*\(?e\.message/);
    expect(ui).toContain('data-act="copy-detail"');
  });

  it("slow or unreachable providers read as 'busy' / 'no internet', not as a mystery", () => {
    expect(classifyError(new ProviderError("request timed out", { retryable: true })).code).toBe("busy");
    expect(classifyError(new ProviderError("network error: TypeError: fetch failed", { retryable: true })).code).toBe("network");
    expect(classifyError(new ProviderError("OpenRouter 524 timeout", { status: 524, retryable: true })).code).toBe("busy");
    expect(classifyError(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })).code).toBe("busy");
    expect(classifyError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })).code).toBe("network");
    expect(classifyError(Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })).code).toBe("network");
    expect(classifyError(new TypeError("Failed to fetch")).code).toBe("network");
  });

  it("keys never reach the detail", () => {
    const c = classifyError(new Error("401 for sk-or-v1-abcdef0123456789abcdef0123456789"));
    expect(c.detail).not.toContain("abcdef0123456789abcdef");
  });
});

describe("the sound of a web page / a damaged file / a full disk have their own plain words", () => {
  it("classification", async () => {
    const { ProcessError } = await import("@subtitly/core/node");
    const { StreamFetchError } = await import("../src/errors.js");
    expect(classifyError(new StreamFetchError("ffmpeg exited with code 8: Server returned 404")).code).toBe("streamFetch");
    expect(classifyError(new ProcessError("ffmpeg exited with code 1: Invalid data found", 1, "")).code).toBe("unreadable");
    expect(classifyError(Object.assign(new Error("write failed"), { code: "ENOSPC" })).code).toBe("diskFull");
    for (const code of UI_LOCALES) {
      const t = rawTable(code);
      for (const k of ["streamFetch", "unreadable", "diskFull"]) {
        expect(t[`error.${k}.title`], `${code} ${k}`).toBeTruthy();
        expect(t[`error.${k}.body`], `${code} ${k}`).toBeTruthy();
      }
    }
  });

  it("a real ffmpeg that cannot reach the address gives a stream error, not a raw ffmpeg line", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { createRealDeps } = await import("../src/deps.js");
    const { defaultSettings } = await import("../src/settings.js");
    const dir = await mkdtemp(join(tmpdir(), "subtitly-stream-"));
    try {
      const deps = createRealDeps({ getKey: async () => undefined, settings: () => defaultSettings(), cacheDir: join(dir, "cache"), workDir: () => dir, env: process.env });
      const err = await deps.streamAudio("http://127.0.0.1:9/never/master.m3u8", undefined, dir, AbortSignal.timeout(60_000)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(classifyError(err).code).toBe("streamFetch");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("BUG-004: a link that cannot be reached says so in plain words (check your connection), not 'something went wrong'", () => {
  it("the wording yt-dlp / Python use for a dead address, no connection, a stalled server", async () => {
    const { NETWORK_FAILURE } = await import("../src/ytdlp.js");
    const { YtdlpError } = await import("../src/errors.js");
    for (const line of [
      "ERROR: [generic] watch?v=1: Unable to download webpage: HTTPSConnection(host='nonexistent-host-subtitly-qa.invalid', port=443): Failed to resolve 'nonexistent-host-subtitly-qa.invalid' ([Errno 11001] getaddrinfo failed)",
      "ERROR: Unable to download webpage: <urlopen error [Errno -2] Name or service not known>",
      "ERROR: Unable to download webpage: <urlopen error [Errno 101] Network is unreachable>",
      "ERROR: Unable to download API page: The read operation timed out",
      "ERROR: [youtube] abc: Unable to download webpage: ('Connection aborted.', RemoteDisconnected('Remote end closed connection without response'))",
    ]) expect(NETWORK_FAILURE.test(line), line).toBe(true);
    // a video that is simply gone is not a connection problem
    for (const line of ["ERROR: [youtube] abc: Video unavailable", "ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video"]) expect(NETWORK_FAILURE.test(line), line).toBe(false);
    expect(classifyError(new YtdlpError("network", "x")).code).toBe("network");
    expect(classifyError(new YtdlpError("network", "x")).fix).toBe("retry");
  });

  it("the real yt-dlp on a name that does not exist", async (ctx) => {
    const { existsSync } = await import("node:fs");
    const exe = join(__dirname, "..", "..", "app", "bin", "yt-dlp.exe");
    if (!existsSync(exe)) return ctx.skip();
    const { fetchMeta } = await import("../src/ytdlp.js");
    // other names resolve (the internet works): the address is dead, "That address can't be reached" (F9)
    const err = await fetchMeta("https://nonexistent-host-subtitly-qa.invalid/watch?v=1", { path: exe, signal: AbortSignal.timeout(90_000), resolves: async (h) => h === "openrouter.ai" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(classifyError(err).code).toBe("unreachable");
    // no name resolves at all: this PC is offline, "No internet connection" (plain words either way, never "something went wrong")
    const offline = await fetchMeta("https://nonexistent-host-subtitly-qa.invalid/watch?v=1", { path: exe, signal: AbortSignal.timeout(90_000), resolves: async () => false }).catch((e: unknown) => e);
    expect(classifyError(offline).code).toBe("network");
  }, 120_000);
});
