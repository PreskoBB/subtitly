import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { ReaderEvent, WindowInfo } from "@subtitly/helper";
import { sourceOf } from "@subtitly/helper";
import { commandOf, fmtEur, languageName } from "../src/overlay/format.js";
import { baseFontPx, findPlayerWindow, guessPlayerWindow, isFullscreen, overlayBounds, type ScreenLike, tabShows } from "../src/overlay/placement.js";
import { MediaSessionReader, readerCandidates } from "../src/overlay/reader.js";
import { guessTitles, normalizeAddress, pageTitleOf, platformOf, siteName } from "../src/overlay/title.js";
import { type OfferFacts, isMuted, muteName, offerRule, withMuted } from "../src/overlay/offer-rules.js";

const win = (o: Partial<WindowInfo>): WindowInfo => ({ hwnd: 1, pid: 1, exe: "chrome.exe", title: "Something - Google Chrome", aumid: "", x: 100, y: 100, w: 1280, h: 800, mon: { x: 0, y: 0, w: 1920, h: 1080 }, dpi: 96, fg: false, min: false, cloaked: false, ...o });

/** 150 % scaling: physical pixels / 1.5 = Electron pixels. */
const scaled: ScreenLike = {
  screenToDipRect: (_w, r) => ({ x: r.x / 1.5, y: r.y / 1.5, width: r.width / 1.5, height: r.height / 1.5 }),
  getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, workArea: { x: 0, y: 0, width: 1280, height: 680 } }),
};

describe("which window plays it", () => {
  const chrome = sourceOf("Chrome.UserData.Profile1");
  it("picks the browser window whose title names the video", () => {
    const list = [win({ hwnd: 1, title: "Mail - Google Chrome", fg: true }), win({ hwnd: 2, title: "A Film (2020) - Some Site - Google Chrome" }), win({ hwnd: 3, exe: "firefox.exe", title: "A Film (2020) - Some Site — Mozilla Firefox" })];
    expect(findPlayerWindow(list, { title: "A Film (2020) - Some Site" }, chrome)?.hwnd).toBe(2);
  });
  it("falls back to that program's front window, skips minimized and tiny ones, and gives up without one", () => {
    const list = [win({ hwnd: 1, title: "Other", w: 900, h: 600 }), win({ hwnd: 2, title: "Front", fg: true, w: 800, h: 500 }), win({ hwnd: 3, title: "Clip - Google Chrome", min: true }), win({ hwnd: 4, title: "Clip - Google Chrome", w: 120, h: 80 })];
    expect(findPlayerWindow(list, { title: "Clip" }, chrome)?.hwnd).toBe(2);
    expect(findPlayerWindow([win({ exe: "notepad.exe" })], { title: "Clip" }, chrome)).toBeUndefined();
  });
  it("a window shows the playing tab when its title holds the start of the media's title; a site that names its media itself does not match", () => {
    expect(tabShows("A Film (2020) - Some Site — Mozilla Firefox", "A Film (2020) - Some Site")).toBe(true);
    expect(tabShows("a film (2020) - some site - Google Chrome", "A FILM (2020)")).toBe(true);
    // an episode's name under the series' tab; an empty title proves nothing
    expect(tabShows("Some Series - Some Site — Mozilla Firefox", "S1:E5 The Call")).toBe(false);
    expect(tabShows("Some Series - Some Site", "")).toBe(false);
  });
  it("the window to guess the address from: the one in full screen, else the one in front, else the biggest; never another program's", () => {
    const list = [win({ hwnd: 1, title: "Mail", fg: true }), win({ hwnd: 2, title: "Series", x: 0, y: 0, w: 1920, h: 1080 }), win({ hwnd: 3, exe: "firefox.exe", fg: true })];
    expect(guessPlayerWindow(list, chrome)?.hwnd).toBe(2);
    expect(guessPlayerWindow([win({ hwnd: 1, w: 1900, h: 1000 }), win({ hwnd: 2, fg: true, w: 800, h: 600 })], chrome)?.hwnd).toBe(2);
    expect(guessPlayerWindow([win({ hwnd: 1, w: 900, h: 600 }), win({ hwnd: 2, w: 1200, h: 800 }), win({ hwnd: 3, min: true, fg: true })], chrome)?.hwnd).toBe(2);
    expect(guessPlayerWindow([win({ exe: "notepad.exe" })], chrome)).toBeUndefined();
  });
  it("knows a window in full screen", () => {
    expect(isFullscreen(win({ x: 0, y: 0, w: 1920, h: 1080 }))).toBe(true);
    expect(isFullscreen(win({}))).toBe(false);
    expect(isFullscreen(win({ x: 1920, y: 0, w: 2560, h: 1440, mon: { x: 1920, y: 0, w: 2560, h: 1440 } }))).toBe(true);
  });
});

describe("where the subtitles go", () => {
  it("bottom-centred over the player, in Electron pixels on a scaled screen", () => {
    const p = overlayBounds(scaled, win({ x: 300, y: 150, w: 1920, h: 1080, mon: { x: 0, y: 0, w: 3840, h: 2160 } }));
    expect(p.fullscreen).toBe(false);
    expect(p.bounds.width).toBe(1280); // 1920 / 1.5
    expect(p.bounds.x).toBe(200);
    expect(p.bounds.y + p.bounds.height).toBe(100 + 720); // the bottom edge of the window
    expect(p.bottomGap).toBeGreaterThanOrEqual(48);
  });
  it("in full screen: the whole monitor, the text a little above the edge; no wider than 1600", () => {
    const p = overlayBounds({ ...scaled, screenToDipRect: (_w, r) => ({ ...r }) }, win({ x: 0, y: 0, w: 3840, h: 2160, mon: { x: 0, y: 0, w: 3840, h: 2160 } }));
    expect(p.fullscreen).toBe(true);
    expect(p.bounds.width).toBe(1600);
    expect(p.bounds.x).toBe(1120);
    expect(p.bottomGap).toBe(Math.round(2160 * 0.07));
  });
  it("without a player window: the primary screen's work area", () => {
    const p = overlayBounds(scaled, undefined);
    expect(p.bounds.y + p.bounds.height).toBe(680);
  });
  it("text size follows the video's height, the person's size and the bigger-text setting", () => {
    expect(baseFontPx(1080, 1, false)).toBe(50);
    expect(baseFontPx(1080, 1, true)).toBe(62);
    expect(baseFontPx(1080, 1.5, false)).toBe(75);
    expect(baseFontPx(300, 1, false)).toBe(16);
  });
});

describe("what the video is called", () => {
  it("reads title, season and episode the way the extension does", () => {
    expect(guessTitles("Mr. Robot S2 E8 - Some Site")[0]).toMatchObject({ title: "Mr. Robot", season: 2, episode: 8 });
    expect(guessTitles("A Film (2020) | Watch online")[0]).toMatchObject({ title: "A Film", year: 2020 });
  });
  it("drops what browsers and video sites add", () => {
    expect(guessTitles("(3) How Bridges Work - YouTube")[0]?.title).toBe("How Bridges Work");
  });
  it("uses the address when it tells more (season and episode in the path)", () => {
    expect(guessTitles("Watch Mr. Robot", "https://stream.example/tv/62560/2/8")[0]).toMatchObject({ season: 2, episode: 8 });
  });
  it("turns an address bar's text into a link, and nothing else", () => {
    expect(normalizeAddress("youtube.com/watch?v=abc")).toBe("https://youtube.com/watch?v=abc");
    expect(normalizeAddress("https://example.org/a b")).toBeUndefined();
    expect(normalizeAddress("search words here")).toBeUndefined();
    expect(normalizeAddress("chrome://settings")).toBeUndefined();
    expect(normalizeAddress("http://localhost:8080/x")).toBe("http://localhost:8080/x");
    expect(normalizeAddress("")).toBeUndefined();
  });

  it("names a page's site for the card: no www, no path, and the end of a very long name (it says whose site it is)", () => {
    expect(siteName("https://www.example.org/watch/12?t=secret")).toBe("example.org");
    expect(siteName("http://127.0.0.1:8080/x")).toBe("127.0.0.1");
    const long = siteName(`https://${"a".repeat(50)}.example.org/`) ?? "";
    expect(long).toHaveLength(36);
    expect(long.endsWith(".example.org")).toBe(true);
    expect(siteName(undefined)).toBeUndefined();
    expect(siteName("not a page")).toBeUndefined();
  });
});

describe("video platforms (no subtitle-site search by title there)", () => {
  it("reads the page title out of a browser window's title", () => {
    expect(pageTitleOf("How Bridges Work - YouTube — Mozilla Firefox")).toBe("How Bridges Work - YouTube");
    expect(pageTitleOf("How Bridges Work - YouTube - Google Chrome")).toBe("How Bridges Work - YouTube");
    expect(pageTitleOf("Clip - Profile 1 - Microsoft​ Edge")).toBe("Clip");
    expect(pageTitleOf("Clip - Opera")).toBe("Clip");
    expect(pageTitleOf("How Bridges Work - YouTube — Mozilla Firefox Private Browsing")).toBe("How Bridges Work - YouTube");
  });
  it("knows a platform by the end of the tab title or by the address", () => {
    expect(platformOf("How Bridges Work - YouTube")).toBe("YouTube");
    expect(platformOf("Live coding | Twitch")).toBe("Twitch");
    expect(platformOf("A short film - Vimeo")).toBe("Vimeo");
    expect(platformOf("Some clip - Dailymotion")).toBe("Dailymotion");
    expect(platformOf("anything", "https://www.youtube.com/watch?v=1")).toBe("YouTube");
    expect(platformOf("anything", "https://youtu.be/abc")).toBe("YouTube");
  });
  it("knows it behind the name of a Firefox profile (0.2.6 offered subtitles on YouTube there)", () => {
    expect(platformOf(pageTitleOf("How Bridges Work - YouTube — Original profile — Mozilla Firefox"))).toBe("YouTube");
    expect(platformOf(pageTitleOf("(3) What's his score? - YouTube — Work — Mozilla Firefox"))).toBe("YouTube");
    expect(platformOf(pageTitleOf("A Film (2020) - Some Site — Original profile — Mozilla Firefox"))).toBeUndefined();
    expect(platformOf("How to use YouTube | A Blog — Original profile")).toBeUndefined();
    expect(platformOf("Why I left YouTube - A Blog")).toBeUndefined();
  });
  it("leaves films and series pages alone", () => {
    expect(platformOf("Interstellar (2014) - Watch online")).toBeUndefined();
    expect(platformOf("Mr. Robot S2 E8 - Some Site")).toBeUndefined();
    expect(platformOf("YouTube")).toBeUndefined();
    expect(platformOf("A film", "https://stream.example/film/1")).toBeUndefined();
  });
});

describe("small things", () => {
  it("reads a page's command from its address", () => {
    expect(commandOf("file:///C:/app/ui/overlay.html#12:later")).toBe("later");
    expect(commandOf("file:///C:/app/ui/overlay.html#3:hover:1")).toBe("hover:1");
    expect(commandOf("file:///C:/app/ui/overlay.html")).toBeUndefined();
    expect(commandOf("file:///x.html#later")).toBeUndefined();
  });
  it("writes euros like the window does", () => {
    expect(fmtEur(0.05, "en")).toBe("€0.05");
    expect(fmtEur(0.0042, "en")).toBe("€0.004");
    expect(fmtEur(1.2, "bg")).toMatch(/1,20/);
  });
  it("names languages in the interface language", () => {
    expect(languageName("en", "en")).toBe("English");
    expect(languageName("bg", "bg").toLowerCase()).toBe("български");
  });
});

describe("the reader process", () => {
  it("finds the exe next to yt-dlp in the installed app, else the repository's build", () => {
    const c = readerCandidates({ resourcesPath: "C:\\App\\resources", appDir: "F:\\repo\\packages\\app", packaged: true, env: {} });
    expect(c[0]).toMatch(/resources[\\/]bin[\\/]subtitly-media-session\.exe$/);
    expect(c[1]).toMatch(/native[\\/]media-session[\\/]bin[\\/]subtitly-media-session\.exe$/);
  });

  it("starts it hidden, hands on its events, answers window and address requests, and restarts it", async () => {
    const spawned: Array<{ args: string[]; opts: { windowsHide?: boolean } }> = [];
    const kids: Array<EventEmitter & { stdout: PassThrough; stdin: PassThrough; exitCode: number | null; kill(): void }> = [];
    const spawnImpl = ((_exe: string, args: string[], opts: { windowsHide?: boolean }) => {
      spawned.push({ args, opts });
      const k = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), exitCode: null as number | null, kill() {} });
      kids.push(k);
      return k;
    }) as never;
    const events: ReaderEvent[] = [];
    const r = new MediaSessionReader({ exe: "x.exe", onEvent: (e) => events.push(e), spawnImpl, pollMs: 300 });
    r.start();
    expect(spawned[0]?.opts.windowsHide).toBe(true);
    expect(spawned[0]?.args).toEqual(["--poll", "300"]);
    const k = kids[0]!;
    const asked: string[] = [];
    k.stdin.on("data", (d: Buffer) => asked.push(d.toString()));
    k.stdout.write('{"ev":"hello","v":1,"os":"10.0.26200"}\n{"ev":"state","cause":"start","recv":5,"current":"Chrome","sessions":[{"app":"Chrome","title":"Clip","status":"playing","rate":1,"pos":10,"end":60000,"upd":4}]}\n{"ev":"sta');
    await new Promise((res) => setTimeout(res, 10));
    expect(events.map((e) => e.ev)).toEqual(["hello", "state"]);
    const w = r.windows();
    const u = r.url(77);
    await new Promise((res) => setTimeout(res, 10));
    expect(asked.join("")).toBe("windows\nurl 77\n");
    k.stdout.write('te_garbage\n{"ev":"windows","recv":6,"list":[{"hwnd":77,"exe":"chrome.exe","title":"Clip - Google Chrome","x":0,"y":0,"w":800,"h":600,"mon":{"x":0,"y":0,"w":1920,"h":1080}}]}\n{"ev":"url","hwnd":77,"url":"example.org/v/1"}\n');
    expect((await w)[0]?.hwnd).toBe(77);
    expect(await u).toBe("example.org/v/1");
    // it ended: started again after a pause; "unsupported Windows" (exit 2) is never retried
    k.emit("exit", 1);
    await new Promise((res) => setTimeout(res, 1100));
    expect(spawned).toHaveLength(2);
    kids[1]!.emit("exit", 2);
    expect(r.unsupported).toBe(true);
    r.stop();
  });
});

describe("when the card comes by itself (round 4)", () => {
  const MIN = 60_000;
  const film: OfferFacts = { kind: "browser", appName: "Firefox", type: "music", endMs: 110 * MIN, playedMs: 3000, minMinutes: 20, videoSites: false, muted: [] };

  it("offers a long video, even though every browser calls a video music", () => {
    expect(offerRule(film)).toBeUndefined();
    expect(offerRule({ ...film, endMs: 20 * MIN })).toBeUndefined();
  });

  it("not a video shorter than the setting (20 minutes by default); 0 offers every video with a length", () => {
    expect(offerRule({ ...film, endMs: 19 * MIN + 59_000 })).toBe("short");
    expect(offerRule({ ...film, endMs: 4 * MIN, minMinutes: 0 })).toBeUndefined();
    expect(offerRule({ ...film, endMs: 50 * MIN, minMinutes: 60 })).toBe("short");
  });

  it("an unknown length is waited for a moment, then not offered; a 'length' over a day is a live stream", () => {
    expect(offerRule({ ...film, endMs: 0, playedMs: 2000 })).toBe("wait");
    expect(offerRule({ ...film, endMs: 0, playedMs: 15_000 })).toBe("unknown");
    expect(offerRule({ ...film, endMs: 25 * 3600_000 })).toBe("live");
  });

  it("an app (not a browser) that says it plays music or pictures is never offered", () => {
    const app: OfferFacts = { ...film, kind: "video-app", appName: "Microsoft.ZuneVideo" };
    expect(offerRule({ ...app, type: "music" })).toBe("music");
    expect(offerRule({ ...app, type: "image" })).toBe("music");
    expect(offerRule({ ...app, type: "video" })).toBeUndefined();
    expect(offerRule({ ...app, type: "unknown" })).toBeUndefined();
    const { type: _t, ...noType } = app;
    expect(offerRule(noType)).toBeUndefined();
  });

  it("video sites (by the tab title) only with 'Also offer on video sites like YouTube'", () => {
    expect(offerRule({ ...film, site: "YouTube" })).toBe("site");
    expect(offerRule({ ...film, site: "YouTube", videoSites: true })).toBeUndefined();
    // the site rule comes before the length: a short clip on YouTube says "video sites"
    expect(offerRule({ ...film, site: "YouTube", endMs: 3 * MIN })).toBe("site");
    expect(offerRule({ ...film, site: "YouTube", endMs: 3 * MIN, videoSites: true })).toBe("short");
  });

  it("'Don't offer for ...' names the site, else the app, and the list keeps each once", () => {
    expect(muteName("YouTube", "Firefox")).toBe("YouTube");
    expect(muteName(undefined, "Firefox")).toBe("Firefox");
    expect(offerRule({ ...film, muted: ["firefox"] })).toBe("muted");
    expect(offerRule({ ...film, site: "Vimeo", videoSites: true, muted: ["Vimeo"] })).toBe("muted");
    expect(offerRule({ ...film, muted: ["Chrome"] })).toBeUndefined();
    expect(isMuted([" YouTube "], "youtube")).toBe(true);
    expect(withMuted(["YouTube"], "youtube")).toEqual(["YouTube"]);
    expect(withMuted(["YouTube"], "Firefox")).toEqual(["YouTube", "Firefox"]);
    expect(withMuted(Array.from({ length: 50 }, (_, i) => `App${i}`), "Last")).toHaveLength(50);
  });
});
