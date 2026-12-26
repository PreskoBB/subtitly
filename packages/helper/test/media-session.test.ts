import { describe, expect, it } from "vitest";
import { MediaClock, type MediaSessionInfo, chooseSession, cuesAt, isVideoSource, parseReaderLine, prepareCues, sourceOf, videoKey } from "../src/media-session.js";
import { defaultSettings, sanitizeSettings } from "../src/settings.js";

const T0 = 1_795_000_000_000;
const s = (o: Partial<MediaSessionInfo>): MediaSessionInfo => ({ app: "Chrome", title: "A film", artist: "", album: "", status: "playing", rate: 1, pos: 0, end: 3_600_000, upd: T0, recv: T0 + 5, ...o });

describe("reader lines", () => {
  it("reads a state line with its sessions", () => {
    const line = JSON.stringify({ ev: "state", cause: "timeline", recv: T0, current: "MSEdge", sessions: [{ app: "MSEdge", title: "Clip", artist: "", album: "", status: "paused", rate: 1, pos: 1234, start: 0, end: 60000, upd: T0 - 10 }] });
    const e = parseReaderLine(line);
    expect(e?.ev).toBe("state");
    if (e?.ev !== "state") return;
    expect(e.current).toBe("MSEdge");
    expect(e.sessions[0]).toMatchObject({ app: "MSEdge", title: "Clip", status: "paused", pos: 1234, end: 60000, upd: T0 - 10, recv: T0 });
  });

  it("keeps a missing rate as null and drops sessions without an app", () => {
    const e = parseReaderLine(JSON.stringify({ ev: "state", recv: T0, current: "", sessions: [{ app: "Spotify.exe", status: "paused", rate: null, pos: 1 }, { title: "no app" }] }));
    expect(e?.ev === "state" && e.sessions).toEqual([expect.objectContaining({ app: "Spotify.exe", rate: null, title: "" })]);
  });

  it("reads what the player says it plays (Windows' PlaybackType), when it says", () => {
    const e = parseReaderLine(JSON.stringify({ ev: "state", recv: T0, current: "", sessions: [{ app: "Chrome", status: "playing", type: 1 }, { app: "Microsoft.ZuneVideo", status: "playing", type: 2 }, { app: "x.exe", status: "playing", type: 3 }, { app: "y.exe", status: "playing" }, { app: "z.exe", status: "playing", type: 9 }] }));
    expect(e?.ev === "state" && e.sessions.map((x) => x.type)).toEqual(["music", "video", "image", undefined, "unknown"]);
  });

  it("ignores what is not a reader line", () => {
    expect(parseReaderLine("not json")).toBeUndefined();
    expect(parseReaderLine("[1,2]")).toBeUndefined();
    expect(parseReaderLine(JSON.stringify({ ev: "something" }))).toBeUndefined();
  });

  it("reads windows and an address", () => {
    const w = parseReaderLine(JSON.stringify({ ev: "windows", recv: T0, list: [{ hwnd: 5, pid: 9, exe: "chrome.exe", title: "Clip - Google Chrome", x: 0, y: 0, w: 1920, h: 1080, mon: { x: 0, y: 0, w: 1920, h: 1080 }, dpi: 144, fg: true }] }));
    expect(w?.ev === "windows" && w.list[0]).toMatchObject({ hwnd: 5, exe: "chrome.exe", dpi: 144, fg: true, min: false });
    expect(parseReaderLine(JSON.stringify({ ev: "url", hwnd: 5, url: "example.org/watch?v=1" }))).toEqual({ ev: "url", hwnd: 5, url: "example.org/watch?v=1" });
  });
});

describe("who is playing", () => {
  it("knows the browsers by the ids they register (measured on this PC)", () => {
    expect(sourceOf("Chrome.UserData.Profile1")).toMatchObject({ kind: "browser", name: "Chrome" });
    expect(sourceOf("Chrome")).toMatchObject({ kind: "browser", name: "Chrome" });
    expect(sourceOf("MSEdge")).toMatchObject({ kind: "browser", name: "Edge" });
    expect(sourceOf("OperaSoftware.OperaWebBrowser.1730312118")).toMatchObject({ kind: "browser", name: "Opera" });
    expect(sourceOf("308046B0AF4A39CB")).toMatchObject({ kind: "browser", name: "Firefox" });
    expect(sourceOf("Brave")).toMatchObject({ kind: "browser" });
  });

  it("tells video apps from music and VLC", () => {
    expect(sourceOf("4DF9E0F8.Netflix_mcm4njqhnhss8!Netflix.App").kind).toBe("video-app");
    expect(sourceOf("Spotify.exe").kind).toBe("audio-app");
    expect(sourceOf("vlc.exe").kind).toBe("vlc");
    expect(sourceOf("SomePlayer.exe")).toMatchObject({ kind: "other", name: "someplayer", exes: ["someplayer.exe"] });
    expect(isVideoSource("Spotify.exe")).toBe(false);
    expect(isVideoSource("vlc.exe")).toBe(false);
    expect(isVideoSource("MSEdge")).toBe(true);
  });

  it("follows the same video, else a playing video session (Windows' current one first)", () => {
    const music = s({ app: "Spotify.exe", title: "A song" });
    const edge = s({ app: "MSEdge", title: "Clip" });
    const chrome = s({ app: "Chrome", title: "Film" });
    expect(chooseSession([music, edge, chrome], "Chrome")?.app).toBe("Chrome");
    expect(chooseSession([music, edge, chrome], "Spotify.exe")?.app).toBe("MSEdge");
    expect(chooseSession([music], "Spotify.exe")).toBeUndefined();
    // a paused film that is followed stays followed; a paused one is not picked up anew
    const paused = s({ app: "MSEdge", title: "Clip", status: "paused" });
    expect(chooseSession([paused, chrome], "Chrome", videoKey(paused))?.app).toBe("MSEdge");
    // nothing asked or shown for the paused one: the video that plays takes its place; alone, it is still followed
    expect(chooseSession([paused, chrome], "Chrome", videoKey(paused), false, false)?.app).toBe("Chrome");
    expect(chooseSession([paused], "MSEdge", videoKey(paused), false, false)?.app).toBe("MSEdge");
    expect(chooseSession([paused], "MSEdge")).toBeUndefined();
    // no title: nothing to search for
    expect(chooseSession([s({ title: " " })], "Chrome")).toBeUndefined();
  });

  it("keys a video by player, title and length, whatever the browser profile", () => {
    expect(videoKey(s({ app: "Chrome.UserData.Profile1", title: "  A   Film " }))).toBe(videoKey(s({ app: "chrome", title: "a film" })));
    expect(videoKey(s({ end: 3_600_000 }))).not.toBe(videoKey(s({ end: 1_800_000 })));
  });
});

describe("the clock", () => {
  it("extrapolates while playing, at the published rate", () => {
    const c = new MediaClock();
    c.update(s({ pos: 10_000, upd: T0 }));
    expect(c.read(T0 + 2_000)).toEqual({ posMs: 12_000, playing: true, basis: "timeline" });
    c.update(s({ pos: 12_000, upd: T0 + 2_000, rate: 1.5, recv: T0 + 2_010 }));
    expect(c.read(T0 + 4_000).posMs).toBe(15_000);
  });

  it("freezes on pause, at the published position or where it was when the pause was seen", () => {
    const a = new MediaClock();
    a.update(s({ pos: 0, upd: T0 }));
    a.update(s({ status: "paused", pos: 5_000, upd: T0 + 5_000, recv: T0 + 5_020 }));
    expect(a.read(T0 + 60_000)).toMatchObject({ posMs: 5_000, playing: false });
    // a player that publishes only the new status: frozen at the moment the pause arrived
    const b = new MediaClock();
    b.update(s({ pos: 0, upd: T0 }));
    b.update(s({ status: "paused", pos: 0, upd: T0, recv: T0 + 7_000 }));
    expect(b.read(T0 + 60_000).posMs).toBe(7_000);
    // and resumes from the next publication
    b.update(s({ status: "playing", pos: 7_000, upd: T0 + 61_000, recv: T0 + 61_005 }));
    expect(b.read(T0 + 62_000).posMs).toBe(8_000);
  });

  it("stands still while buffering (playing at rate 0)", () => {
    const c = new MediaClock();
    c.update(s({ pos: 25_000, upd: T0, rate: 0 }));
    expect(c.read(T0 + 3_000)).toMatchObject({ posMs: 25_000, playing: false });
  });

  it("jumps with a seek and never runs past the end", () => {
    const c = new MediaClock();
    c.update(s({ pos: 1_000, upd: T0 }));
    c.update(s({ pos: 150_000, upd: T0 + 500, recv: T0 + 520 }));
    expect(c.read(T0 + 1_500).posMs).toBe(151_000);
    c.update(s({ pos: 3_599_000, upd: T0 + 2_000, recv: T0 + 2_010 }));
    expect(c.read(T0 + 10_000).posMs).toBe(3_600_000);
  });

  it("starts over for a new video", () => {
    const c = new MediaClock();
    c.update(s({ pos: 50_000, upd: T0 }));
    c.update(s({ title: "Next episode", pos: 0, upd: 0, end: 0, recv: T0 + 100 }));
    expect(c.hasTimeline()).toBe(false);
  });

  it("counts play time for a player that publishes no timeline", () => {
    const c = new MediaClock();
    c.update(s({ pos: 0, upd: 0, end: 0, recv: T0 }));
    expect(c.read(T0 + 3_000)).toEqual({ posMs: 3_000, playing: true, basis: "counted" });
    c.update(s({ status: "paused", pos: 0, upd: 0, end: 0, recv: T0 + 4_000 }));
    expect(c.read(T0 + 9_000).posMs).toBe(4_000);
    c.update(s({ status: "playing", pos: 0, upd: 0, end: 0, recv: T0 + 10_000 }));
    expect(c.read(T0 + 11_000).posMs).toBe(5_000);
  });

  it("says nothing before anything was published", () => {
    expect(new MediaClock().read(T0)).toEqual({ posMs: undefined, playing: false, basis: "none" });
  });
});

describe("cues at a position", () => {
  const cues = prepareCues([
    { start: 5_000, end: 7_000, text: "two" },
    { start: 1_000, end: 3_000, text: "one" },
    { start: 6_000, end: 20_000, text: "long" },
    { start: 8_000, end: 9_000, text: "three" },
    { start: 9_500, end: 9_500, text: "zero length" },
    { start: 10_000, end: 11_000, text: "  " },
  ]);

  it("drops broken cues and sorts by start", () => {
    expect(cues.map((c) => c.text)).toEqual(["one", "two", "long", "three"]);
  });

  it("finds what runs, overlaps included; the end is exclusive", () => {
    expect(cuesAt(cues, 500)).toEqual([]);
    expect(cuesAt(cues, 1_000).map((c) => c.text)).toEqual(["one"]);
    expect(cuesAt(cues, 3_000)).toEqual([]);
    expect(cuesAt(cues, 6_500).map((c) => c.text)).toEqual(["two", "long"]);
    expect(cuesAt(cues, 8_500).map((c) => c.text)).toEqual(["long", "three"]);
    expect(cuesAt(cues, 19_999).map((c) => c.text)).toEqual(["long"]);
    expect(cuesAt([], 1)).toEqual([]);
  });
});

describe("the overlay's settings: when the card comes by itself", () => {
  it("defaults: 20 minutes, not on video sites, nothing turned off", () => {
    expect(defaultSettings()).toMatchObject({ overlayMinMinutes: 20, overlayVideoSites: false, overlayMuted: [] });
  });

  it("keeps whole minutes from 0 to 600 and a plain list of names (each once, short, at most 50)", () => {
    const base = defaultSettings();
    expect(sanitizeSettings({ overlayMinMinutes: 45.4 }, base).overlayMinMinutes).toBe(45);
    expect(sanitizeSettings({ overlayMinMinutes: 0 }, base).overlayMinMinutes).toBe(0);
    for (const bad of [-1, 601, Number.NaN, "30"]) expect(sanitizeSettings({ overlayMinMinutes: bad }, base).overlayMinMinutes).toBe(20);
    expect(sanitizeSettings({ overlayVideoSites: true }, base).overlayVideoSites).toBe(true);
    const muted = sanitizeSettings({ overlayMuted: ["YouTube", "YouTube", " Firefox ", "", 5, "ab", "x".repeat(80)] }, base).overlayMuted;
    expect(muted).toEqual(["YouTube", "Firefox", "ab", "x".repeat(60)]);
    expect(sanitizeSettings({ overlayMuted: Array.from({ length: 70 }, (_, i) => `n${i}`) }, base).overlayMuted).toHaveLength(50);
    expect(sanitizeSettings({ overlayMuted: "YouTube" }, base).overlayMuted).toEqual([]);
  });
});
