/**
 * What the page reader knows about a page's streams (src/overlay/page-streams.ts), without Electron: which request is a
 * stream, which one is the video (the browser extension's own ranking), the headers that go with it, the reason a page
 * gave nothing, the sandbox every page document is opened under, and the scripts the reader runs inside a page.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { CLICK, DRAIN_INSTALL, GUARDS, PLAY_ALL } from "../src/overlay/page-scripts.js";
import { CHALLENGE_URL, PAGE_SANDBOX, StreamBook, keptHeaders, kindOfType, kindOfUrl, pageProblem, plainUserAgent, sameSite, withPageSandbox } from "../src/overlay/page-streams.js";

const here = dirname(fileURLToPath(import.meta.url));
const UA = "Mozilla/5.0 test";
const HEADERS = { Referer: "https://films.example/watch/7", "User-Agent": UA };

describe("what a request is", () => {
  it("an address says it: a playlist or a manifest anywhere in it, a video file by its ending; subtitle files are no stream", () => {
    expect(kindOfUrl("https://cdn.example/hls/master.m3u8?t=1")).toBe("hls");
    expect(kindOfUrl("https://cdn.example/stream/m3u8?d=abc")).toBe("hls");
    expect(kindOfUrl("https://cdn.example/x.m3u8.jpg")).toBe("hls");
    expect(kindOfUrl("https://cdn.example/dash/manifest.mpd")).toBe("dash");
    expect(kindOfUrl("https://cdn.example/film.mp4")).toBe("media");
    expect(kindOfUrl("https://cdn.example/film.webm#t=5")).toBe("media");
    expect(kindOfUrl("https://cdn.example/subs/en.vtt")).toBeUndefined();
    expect(kindOfUrl("https://cdn.example/app.js")).toBeUndefined();
  });

  it("an answer's type says it, whatever the address looks like", () => {
    expect(kindOfType("application/vnd.apple.mpegurl")).toBe("hls");
    expect(kindOfType("application/x-mpegURL; charset=utf-8")).toBe("hls");
    expect(kindOfType("application/dash+xml")).toBe("dash");
    expect(kindOfType("video/mp4")).toBe("media");
    expect(kindOfType("audio/mp4")).toBe("media");
    expect(kindOfType("text/html")).toBeUndefined();
    expect(kindOfType(undefined)).toBeUndefined();
  });

  it("the same tables as the browser extension's page hook (the reader runs that very file in the page)", () => {
    const hook = readFileSync(join(here, "..", "..", "extension", "src", "hook.js"), "utf8");
    // the hook announces what the reader's note-keeper keeps: these names are the contract between the two
    for (const word of ['SOURCE = "subtitly-hook"', 'kind: "eme"', 'kind: "mse"', "__subtitlyHook"]) expect(hook).toContain(word);
    expect(DRAIN_INSTALL).toContain('"subtitly-hook"');
  });
});

describe("the streams of a page, best first", () => {
  it("a master playlist before its variants, a video element's own file first of all, the pieces a script loaded never", () => {
    const book = new StreamBook(UA);
    book.add({ url: "https://cdn.example/v/720p/index.m3u8", kind: "hls", via: "request", headers: HEADERS });
    book.add({ url: "https://cdn.example/v/seg-001.mp4", kind: "media", via: "request", headers: HEADERS, weak: true });
    book.add({ url: "https://cdn.example/v/master.m3u8", kind: "hls", via: "request", headers: HEADERS });
    book.add({ url: "https://cdn.example/v/master.m3u8", kind: "hls", via: "hook", role: "master" });
    expect(book.count()).toBe(2);
    expect(book.ranked().map((c) => c.url)).toEqual(["https://cdn.example/v/master.m3u8", "https://cdn.example/v/720p/index.m3u8"]);
    expect(book.ranked()[0]).toMatchObject({ kind: "hls", role: "master", headers: `Referer: ${HEADERS.Referer}\nUser-Agent: ${UA}` });
    book.add({ url: "https://cdn.example/film.mp4", kind: "media", via: "video", frameUrl: "https://films.example/watch/7" });
    expect(book.ranked()[0]?.url).toBe("https://cdn.example/film.mp4");
  });

  it("the headers the window really sent go with a stream; without them the frame that asked for it stands in", () => {
    const book = new StreamBook(UA);
    book.add({ url: "https://cdn.example/a.m3u8", kind: "hls", via: "hook", frameUrl: "https://player.example/embed/9?x=1" });
    expect(book.ranked()[0]?.headers).toBe(`Referer: https://player.example/\nOrigin: https://player.example\nUser-Agent: ${UA}`);
    const v = book.version;
    book.add({ url: "https://cdn.example/a.m3u8", kind: "hls", via: "request", headers: { Referer: "https://player.example/embed/9?x=1", Cookie: "session=1" } });
    expect(book.version).toBeGreaterThan(v);
    expect(book.ranked()[0]?.headers).toBe("Referer: https://player.example/embed/9?x=1\nCookie: session=1");
  });

  it("only the four headers a stream needs are kept, and never one with a line break", () => {
    expect(keptHeaders({ Referer: "https://a.example/", Origin: "https://a.example", "User-Agent": UA, Cookie: "a=1", Accept: "*/*", "X-Token": "secret", Range: "bytes=0-" })).toEqual({ Referer: "https://a.example/", Origin: "https://a.example", "User-Agent": UA, Cookie: "a=1" });
    expect(keptHeaders({ Referer: "https://a.example/\r\nX-Injected: 1" })).toEqual({});
    expect(keptHeaders(undefined)).toEqual({});
  });

  it("the version only moves when the answer could change: a new stream, a role, real headers; a piece moves nothing", () => {
    const book = new StreamBook(UA);
    const v0 = book.version;
    book.add({ url: "https://cdn.example/seg1.mp4", kind: "media", via: "request", weak: true });
    expect(book.version).toBe(v0);
    book.add({ url: "https://cdn.example/a.m3u8", kind: "hls", via: "request", headers: HEADERS });
    const v1 = book.version;
    expect(v1).toBeGreaterThan(v0);
    book.add({ url: "https://cdn.example/a.m3u8", kind: "hls", via: "request", headers: HEADERS });
    expect(book.version).toBe(v1);
    book.add({ url: "https://cdn.example/a.m3u8", kind: "hls", via: "hook", role: "media" });
    expect(book.version).toBeGreaterThan(v1);
    // nothing that is not a web address, nothing absurdly long
    book.add({ url: "blob:https://a.example/1", kind: "media", via: "video" });
    book.add({ url: `https://cdn.example/${"x".repeat(9000)}.m3u8`, kind: "hls", via: "request" });
    expect(book.count()).toBe(1);
  });

  it("a flood of pieces never pushes the playlist out", () => {
    const book = new StreamBook(UA);
    book.add({ url: "https://cdn.example/master.m3u8", kind: "hls", via: "hook", role: "master" });
    for (let i = 0; i < 200; i++) book.add({ url: `https://cdn.example/variant/${i}/index.m3u8`, kind: "hls", via: "request" });
    for (let i = 0; i < 200; i++) book.add({ url: `https://cdn.example/seg${i}.mp4`, kind: "media", via: "request", weak: true });
    expect(book.ranked()[0]?.url).toBe("https://cdn.example/master.m3u8");
    expect(book.count()).toBeLessThanOrEqual(40);
  });
});

describe("why a page gave no stream", () => {
  const signs = { status: 200, loadFailed: false, challenge: false, password: false };
  it("blocked: the site refused, or wants a sign-in or a robot check; failed: it did not open; else it just has no video", () => {
    expect(pageProblem(signs)).toBeUndefined();
    for (const status of [401, 403, 407, 429, 451]) expect(pageProblem({ ...signs, status })).toBe("blocked");
    for (const status of [404, 410, 500, 502, 503]) expect(pageProblem({ ...signs, status })).toBe("failed");
    expect(pageProblem({ ...signs, loadFailed: true })).toBe("failed");
    expect(pageProblem({ ...signs, status: 0, loadFailed: true })).toBe("failed");
    expect(pageProblem({ ...signs, password: true })).toBe("blocked");
    expect(pageProblem({ ...signs, challenge: true })).toBe("blocked");
  });

  it("a robot check is known by generic words in a request's address, never by a site's name", () => {
    for (const u of ["https://a.example/captcha/api.js", "https://a.example/cdn/challenge-platform/h/b", "https://checks.example/turnstile/v0/api.js", "https://a.example/are-you-human"]) expect(CHALLENGE_URL.test(u), u).toBe(true);
    for (const u of ["https://a.example/watch/the-challenge-2020", "https://a.example/player.js", "https://cdn.example/master.m3u8"]) expect(CHALLENGE_URL.test(u), u).toBe(false);
  });
});

describe("the window the page is opened in", () => {
  it("every page document is opened sandboxed: scripts and its own origin, no modal dialogs, no popups, no downloads", () => {
    expect(PAGE_SANDBOX.split(" ").sort()).toEqual(["allow-forms", "allow-same-origin", "allow-scripts", "sandbox"]);
    expect(withPageSandbox(undefined)).toEqual({ "Content-Security-Policy": [PAGE_SANDBOX] });
    // a page's own policy stays in force next to it, under whatever case its header name has
    expect(withPageSandbox({ "content-security-policy": ["default-src 'self'"], "content-type": ["text/html"] })).toEqual({ "content-security-policy": ["default-src 'self'", PAGE_SANDBOX], "content-type": ["text/html"] });
  });

  it("the page sees a plain browser of the engine's own version: no app name in the user agent", () => {
    const ua = plainUserAgent("146.0.7680.65", "win32");
    expect(ua).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36");
    expect(ua).not.toMatch(/Electron|Subtitly/i);
    expect(plainUserAgent("146.0.0.0", "linux")).toContain("X11; Linux x86_64");
  });

  it("after a click the page stays on its own site", () => {
    expect(sameSite("https://www.films.example/watch/7", "https://films.example/watch/8")).toBe(true);
    expect(sameSite("https://cdn.films.example.co.uk/x", "https://films.example.co.uk/")).toBe(true);
    expect(sameSite("https://films.example/watch/7", "https://ads.example.net/landing")).toBe(false);
    expect(sameSite("https://a.other.co.uk/", "https://b.else.co.uk/")).toBe(false);
    expect(sameSite("http://192.168.1.2/a", "http://192.168.1.3/a")).toBe(false);
    expect(sameSite("not an address", "https://films.example/")).toBe(false);
  });

  it("the scripts the reader puts into a page are valid (compiled here, not run), and none of them needs or gives a user gesture", () => {
    for (const [name, code] of Object.entries({ GUARDS, DRAIN_INSTALL, PLAY_ALL, CLICK: `${CLICK}(0)` })) expect(() => new Script(code), name).not.toThrow();
    // no print dialog, no file picker
    for (const word of ['"print"', "showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker", 'type === "file"']) expect(GUARDS).toContain(word);
    // the click is made of events dispatched by script (isTrusted false: the page gets no user activation from it)
    expect(CLICK).toContain("dispatchEvent");
    const reader = readFileSync(join(here, "..", "src", "overlay", "page-reader.ts"), "utf8");
    expect(reader).not.toMatch(/sendInputEvent\(/);
    expect(reader).not.toMatch(/executeJavaScript\([^)]*,\s*true\)/);
  });
});
