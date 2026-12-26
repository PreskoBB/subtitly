/**
 * The overlay mode inside the real Electron app (hidden: SUBTITLY_TEST=1, its windows render off screen and are never
 * shown). The media-session reader is switched off (SUBTITLY_MEDIA_SESSION_EXE=none) and the test hands in the states
 * Windows would report, so the flow runs the same on any Windows machine, CI included: the offer card after a moment of
 * play, a subtitle file for the video, cues that follow the clock (play, pause, seek), the earlier/later nudge, Hide
 * and its "Subtitles hidden · Show" pill, "Wrong subtitles?", a new title (its card comes back fully visible and stays),
 * a video page in a browser that shows no address, the tray's items and the Home page's "Playing now" panel, the
 * mode switched off and on; round 4: the card and the handle take real clicks (asked from Windows itself), the handle
 * follows the mouse like a player's controls, and the card comes by itself only for long videos, not on video sites
 * unless allowed, never for a site or app turned off on the card (and Settings shows and clears that list). The real reader with real browsers: native/media-session/spike/overlay-e2e.mjs.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { type ElectronApplication, _electron } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchProblem } from "./launch-check.js";
import { MA_ACTIVATE, askWindow } from "./win32.js";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = process.env.SUBTITLY_TEST_APP_DIR || join(here, "..");
// a missing dist/main.js (or a module it cannot find) would make Electron's launcher show a VISIBLE error box: skip
const notLaunchable = process.platform === "win32" ? launchProblem(appDir) : undefined;
if (notLaunchable) console.warn(`overlay-electron: skipped, Electron not launched: ${notLaunchable}`);

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const tc = (ms: number): string => `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.runIf(process.platform === "win32" && !notLaunchable)("overlay mode in the app (hidden)", () => {
  let dir: string;
  let app: ElectronApplication;
  let srt: string;
  const main = <T>(code: string): Promise<T> => app.evaluate((_e, c) => (0, eval)(c), code) as Promise<T>;
  const ov = <T>(expr: string): Promise<T> => main<T>(`(async () => { const o = globalThis.__subtitlyOverlay; return ${expr}; })()`);
  const state = (s: Record<string, unknown>) => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: "Chrome", sessions: [{ app: "Chrome", title: "A Film (2020) - Some Site", artist: "", album: "", status: "playing", rate: 1, pos: 0, end: 7_200_000, upd: Date.now(), recv: Date.now(), ...s }] })})`);
  const shown = () => ov<string[]>("o.surface().evaluate('window.subtitly.shown()')");
  const debug = () => ov<{ following: { phase: string; offsetMs: number; title: string } | null; surface: { visible: boolean } | null; card: { visible: boolean; state: string } | null }>("o.control.debug()");
  type Status = { supported: boolean; mode: boolean; playing: { app: string; title: string } | null; state: string; lines?: number; canAsk: boolean; offsetMs?: number; reason?: string; site?: string };
  type Flags = { focusable: boolean; ignoringMouse: boolean; hwnd: string };
  const flags = (w: "card" | "surface") => ov<Flags>(`o.${w}().flags()`);
  // a pointer the test moves (the real one is never followed in this run)
  const pointer = (x: number, y: number) => ov(`o.setPointer(${JSON.stringify({ x, y })})`);
  const session = (app: string, title: string, end: number) => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: app, sessions: [{ app, title, artist: "", album: "", status: "playing", rate: 1, pos: 0, end, upd: Date.now(), recv: Date.now() }] })})`);
  const windowsEv = (exe: string, title: string) => ov(`o.onEvent(${JSON.stringify({ ev: "windows", list: [{ hwnd: 202, pid: 4343, exe, title, aumid: "", x: 0, y: 0, w: 1280, h: 720, mon: { x: 0, y: 0, w: 1920, h: 1080 }, dpi: 96, fg: true, min: false, cloaked: false }] })})`);
  const settings = () => main<{ overlayMuted: string[]; overlayVideoSites: boolean; overlayMinMinutes: number }>("globalThis.__subtitly.handle.settings.get()");
  // what the Home page's "Playing now" panel gets from GET /api/overlay
  const status = () => main<Status>("globalThis.__subtitly.handle.mediaSessions.panelStatus()");
  const ui = () => ov<{ handle: boolean; hint: string; pill: string }>("o.surface().evaluate('window.subtitly.ui()')");
  const cardText = () => ov<string>("o.card().evaluate('document.body.innerText')");
  const cardShown = () => ov<boolean>("o.card().evaluate('window.subtitly.visible()')");
  const tray = () => ov<{ label: string; type?: string; checked?: boolean; enabled?: boolean }[]>("o.menuItems((k) => k).map((i) => ({ label: i.label, type: i.type, checked: i.checked, enabled: i.enabled }))");
  // the Home page in the app's own (off-screen) window: its "Playing now" panel, as the person reads it
  const panelJs = "(() => { const b = document.getElementById('nowplaying'); return b && !b.hidden ? b.innerText : ''; })()";
  const panel = () => main<string>(`(async () => { const w = globalThis.__subtitly.getWindow(); return w ? await w.webContents.executeJavaScript(${JSON.stringify(panelJs)}) : ''; })()`);
  async function until(what: () => Promise<boolean>, ms = 6000): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await what()) return true;
    return what();
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-overlay-"));
    const home = join(dir, "home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.json"), JSON.stringify({ setupDone: true, overlay: true, subtitleLang: "en", uiLang: "en", uiLangChosen: true }));
    srt = join(dir, "numbered.srt");
    await writeFile(srt, Array.from({ length: 120 }, (_, i) => `${i + 1}\n${tc(i * 1000)} --> ${tc(i * 1000 + 900)}\nCue ${i}\n`).join("\n"));
    app = await _electron.launch({
      executablePath: electronPath as unknown as string,
      args: [appDir],
      env: {
        ...process.env,
        SUBTITLY_TEST: "1",
        SUBTITLY_HOME: home,
        SUBTITLY_PORT: String(await freePort()),
        SUBTITLY_WORK_DIR: join(dir, "work"),
        SUBTITLY_OUTPUT_DIR: join(dir, "out"),
        SUBTITLY_TEST_NO_KEY: "1",
        SUBTITLY_NO_ONLINE_SEARCH: "1",
        SUBTITLY_TEST_REG_ROOT: "HKCU\\Software\\SubtitlyTest\\Overlay",
        SUBTITLY_TEST_VLC_DIR: join(dir, "vlc"),
        SUBTITLY_MEDIA_SESSION_EXE: "none",
        ELECTRON_ENABLE_LOGGING: "1",
      },
    });
    for (let i = 0; i < 60 && !(await main<boolean>("!!globalThis.__subtitlyOverlay")); i++) await sleep(250);
    await pointer(5, 5);
  }, 120_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("offers subtitles once a video has played for a moment, and shows a file's cues on the video's clock", { timeout: 40_000 }, async () => {
    await state({ pos: 0 });
    for (let i = 0; i < 30 && !(await debug()).card?.visible; i++) await sleep(200);
    expect((await debug()).following?.phase).toBe("asking");
    expect(await ov("o.card().evaluate('window.subtitly.state()')")).toBe("asking");
    expect(await cardShown()).toBe(true);
    // its quiet third answer names the app (no video site in this title)
    expect(await cardText()).toContain("Don't offer for Chrome");
    // the Home page shows what plays and what Subtitly is doing with it (the title shown, never stored)
    expect(await status()).toMatchObject({ supported: true, mode: true, playing: { app: "Chrome", title: "A Film (2020) - Some Site" }, state: "asking", canAsk: false });
    expect(await until(async () => (await panel()).includes("A Film (2020) - Some Site"))).toBe(true);

    // BUG-298: the card is shown, nobody clicked: nothing readable about the video is on disk
    const log = await readFile(join(dir, "home", "helper.log"), "utf8");
    for (const word of ["a film", "some site", "2020"]) expect(log.toLowerCase()).not.toContain(word);
    // showing the card is no answer: nothing is kept about this video yet
    expect(existsSync(join(dir, "home", "overlay", "answered.json"))).toBe(false);
    expect(log).toContain("overlay: following a Chrome session");

    await ov(`o.useFile(${JSON.stringify(srt)})`);
    await sleep(400);
    expect((await debug()).following?.phase).toBe("on");
    expect((await debug()).surface?.visible).toBe(true);
    // the handle shows by itself for a while; a file nobody checked against the video may be off, and it says so
    expect(await ui()).toMatchObject({ handle: true, hint: "Timing may be off: use Earlier / Later", pill: "" });
    await state({ pos: 5200, upd: Date.now() });
    await sleep(150);
    expect(await shown()).toEqual(["Cue 5"]);
    expect(await status()).toMatchObject({ state: "showing", lines: 120, uncertain: true });
    expect((await tray()).map((i) => i.label)).toEqual(["tray.overlayGet", "tray.overlayHide", "tray.overlayMode"]);
    expect((await tray())[2]).toMatchObject({ type: "checkbox", checked: true, enabled: true });
    expect(await until(async () => /Hide subtitles/.test(await panel()) && /Showing 120 lines/.test(await panel()) && /Timing may be off/.test(await panel()))).toBe(true);
    // after a while the handle goes again (the pointer does not move)
    expect(await until(async () => !(await ui()).handle, 17_000)).toBe(true);
  });

  it("the card and the handle take real clicks while another app is in front (0.2.5: the card's buttons did nothing)", async () => {
    // the card: focusable, a tool window (no taskbar button, no Alt+Tab), takes the mouse; Windows' answer to a click
    // on it is "activate" (0.2.5 answered "don't activate and drop the click"). The card's window is the one that asked
    // and said "found" for this video a moment ago
    const c = await flags("card");
    expect(c).toMatchObject({ focusable: true, ignoringMouse: false });
    const cw = askWindow(c.hwnd);
    expect(cw).toMatchObject({ noActivate: false, transparent: false, toolWindow: true, mouseActivate: MA_ACTIVATE });
    // the surface: clicks go through to the player, except while the pointer is on the handle (or the pill)
    const sf = await flags("surface");
    expect(sf).toMatchObject({ focusable: true, ignoringMouse: true });
    expect(askWindow(sf.hwnd)).toMatchObject({ noActivate: false, transparent: true, toolWindow: true });
    await ov(`o.surface().evaluate("document.getElementById('handle').dispatchEvent(new MouseEvent('mouseenter'))")`);
    expect(await until(async () => !(await flags("surface")).ignoringMouse, 2000)).toBe(true);
    expect(askWindow(sf.hwnd)).toMatchObject({ transparent: false, mouseActivate: MA_ACTIVATE });
    await ov(`o.surface().evaluate("document.getElementById('handle').dispatchEvent(new MouseEvent('mouseleave'))")`);
    expect(await until(async () => (await flags("surface")).ignoringMouse, 2000)).toBe(true);
    expect(askWindow(sf.hwnd).transparent).toBe(true);
  }, 30_000);

  it("the handle behaves like a player's controls: shows when the mouse moves over the video, goes 2.5 s after it stops", async () => {
    expect(await until(async () => !(await ui()).handle, 4000)).toBe(true);
    // the pointer moves anywhere over the video (the app watches it; here the test moves it). No player window is known
    // in this run, so "the video" is the screen the subtitles are on
    const b = await ov<{ x: number; y: number; width: number; height: number }>("o.surface().win.getBounds()");
    const d = await app.evaluate(({ screen }, r) => screen.getDisplayMatching(r).bounds, b);
    await pointer(d.x + 300, d.y + 300);
    await sleep(200);
    await pointer(d.x + 340, d.y + 320);
    expect(await until(async () => (await ui()).handle, 1500)).toBe(true);
    // it stops: the handle goes about 2.5 s later
    await sleep(1800);
    expect((await ui()).handle).toBe(true);
    expect(await until(async () => !(await ui()).handle, 2500)).toBe(true);
    // a move over the subtitles' own window shows it too; while the pointer is on the handle it stays
    await ov(`o.surface().evaluate("document.dispatchEvent(new MouseEvent('mousemove'))")`);
    expect((await ui()).handle).toBe(true);
    await ov(`o.surface().evaluate("document.getElementById('handle').dispatchEvent(new MouseEvent('mouseenter'))")`);
    await sleep(3500);
    expect((await ui()).handle).toBe(true);
    await ov(`o.surface().evaluate("document.getElementById('handle').dispatchEvent(new MouseEvent('mouseleave'))")`);
    expect(await until(async () => !(await ui()).handle, 3500)).toBe(true);
    // the pointer outside the video: nothing shows
    await pointer(d.x - 50_000, d.y);
    await sleep(200);
    await pointer(d.x - 50_100, d.y);
    await sleep(700);
    expect((await ui()).handle).toBe(false);
  }, 30_000);

  it("freezes on pause and jumps with a seek", async () => {
    await state({ status: "paused", pos: 7300, upd: Date.now() });
    await sleep(1200);
    expect(await shown()).toEqual(["Cue 7"]);
    await state({ status: "playing", pos: 30200, upd: Date.now() });
    await sleep(150);
    expect(await shown()).toEqual(["Cue 30"]);
    // at 1.5x the clock runs faster: 1 s later the video is 1.5 s further
    await state({ status: "playing", pos: 40000, rate: 1.5, upd: Date.now() });
    await sleep(1000);
    expect(await shown()).toEqual(["Cue 41"]);
  });

  it("nudges later and earlier, and remembers it for the video", async () => {
    await state({ status: "paused", pos: 50300, rate: 1, upd: Date.now() });
    await ov("o.onSurfaceCommand('later')");
    await ov("o.onSurfaceCommand('later')");
    await sleep(200);
    expect((await debug()).following?.offsetMs).toBe(1000);
    expect(await shown()).toEqual(["Cue 49"]);
    await ov("o.onSurfaceCommand('earlier')");
    await ov("o.onSurfaceCommand('earlier')");
    await ov("o.onSurfaceCommand('earlier')");
    await sleep(200);
    expect(await shown()).toEqual(["Cue 50"]); // nudged 0.5 s earlier: the clock reads 50.8 s
  });

  it("hides on request, with a pill that undoes it, and the tray and Home say Show", async () => {
    await ov("o.onSurfaceCommand('later')"); // back to 0
    await ov("o.onSurfaceCommand('hide')");
    await sleep(150);
    // the subtitles go, a "Subtitles hidden · Show" pill stays where they were
    expect((await debug()).surface?.visible).toBe(true);
    expect(await shown()).toEqual([]);
    expect((await ui()).pill).toContain("Subtitles hidden");
    expect(await status()).toMatchObject({ state: "hidden" });
    expect((await tray()).map((i) => i.label)).toEqual(["tray.overlayGet", "tray.overlayShow", "tray.overlayMode"]);
    expect(await until(async () => /Subtitles are hidden/.test(await panel()) && /Show subtitles/.test(await panel()))).toBe(true);
    // the pill's Show brings them back
    await ov("o.onSurfaceCommand('show')");
    await sleep(150);
    expect(await shown()).toEqual(["Cue 50"]);
    expect((await ui()).pill).toBe("");
    expect(await status()).toMatchObject({ state: "showing" });
    expect((await ui()).hint).toContain("Timing may be off"); // the handle shows by itself again
    // hidden again while that line still shows: it goes with the handle, only the pill stays
    await ov("o.onSurfaceCommand('hide')");
    await sleep(150);
    expect(await ui()).toMatchObject({ handle: false, hint: "" });
    expect((await ui()).pill).toContain("Subtitles hidden");
    // left alone: the pill goes after a few seconds; the Home page's Show still brings them back
    expect(await until(async () => !(await debug()).surface?.visible, 8000)).toBe(true);
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('show')");
    await sleep(150);
    expect((await debug()).surface?.visible).toBe(true);
    expect(await shown()).toEqual(["Cue 50"]);
  });

  it("\"Wrong subtitles?\" takes them away and asks what to do instead", async () => {
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('wrong')");
    await sleep(200);
    expect((await debug()).surface?.visible).toBe(false);
    expect((await debug()).card).toMatchObject({ visible: true, state: "none" });
    expect(await status()).toMatchObject({ state: "none", other: true, canAsk: false });
    // some were found, just not the right ones: it says so, with the other ways
    expect(await cardText()).toContain("No other subtitles found for this title");
    expect(await cardText()).toContain("Open a file");
    expect(await until(async () => /No other subtitles found for this title/.test(await panel()))).toBe(true);
  });

  it("a new title: its card comes back fully visible and stays until answered", async () => {
    await state({ title: "Second Clip Here", pos: 0, upd: Date.now() });
    const d = await debug();
    expect(d.following?.title).toBe("Second Clip Here");
    expect(d.following?.phase).toBe("new");
    expect(d.surface?.visible).toBe(false);
    // the card of the last video went away (with its leave animation) ...
    expect(await until(async () => !(await debug()).card?.visible)).toBe(true);
    // ... and the same card window comes back for this one, fully visible (0.2.4: it stayed see-through)
    expect(await until(async () => (await debug()).card?.state === "asking")).toBe(true);
    expect(await until(cardShown, 2000)).toBe(true);
    // nobody answers: it is still there after 10 s (0.2.4 let it go after 9 s)
    await sleep(10_000);
    expect((await debug()).card?.visible).toBe(true);
    expect(await cardShown()).toBe(true);
    // closed with its x: the Home page offers it again
    await ov("o.onCardCommand('close')");
    await sleep(500);
    expect(await status()).toMatchObject({ state: "declined", canAsk: true });
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('card')");
    await sleep(200);
    expect((await debug()).card).toMatchObject({ visible: true, state: "asking" });
    expect(await cardShown()).toBe(true);
  }, 30_000);

  it("a video page in a browser that shows no address: no title search, it says what works instead", async () => {
    const ff = "308046B0AF4A39CB";
    await ov(`o.onEvent(${JSON.stringify({ ev: "windows", list: [{ hwnd: 101, pid: 4242, exe: "firefox.exe", title: "Cats Doing Things - YouTube \u2014 Mozilla Firefox", aumid: "", x: 0, y: 0, w: 1280, h: 720, mon: { x: 0, y: 0, w: 1920, h: 1080 }, dpi: 96, fg: true, min: false, cloaked: false }] })})`);
    await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: ff, sessions: [{ app: ff, title: "Cats Doing Things", artist: "", album: "", status: "playing", rate: 1, pos: 0, end: 0, upd: Date.now(), recv: Date.now() }] })})`);
    expect((await debug()).following?.title).toBe("Cats Doing Things");
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('get')");
    expect(await until(async () => (await debug()).card?.state === "platform")).toBe(true);
    expect(await cardText()).toContain("Subtitly can't see which video this is in Firefox");
    expect(await status()).toMatchObject({ state: "platform", playing: { app: "Firefox" } });
    expect(await until(async () => /can't see which video this is in Firefox\. Turn on the site's own CC/.test(await panel()))).toBe(true);
  });

  it("the card comes by itself only for long videos, not on video sites unless allowed, never for what was turned off", { timeout: 60_000 }, async () => {
    // a 5-minute video: no card (Home says why, and Get subtitles still works)
    await session("Chrome", "Short Clip Two", 5 * 60_000);
    await sleep(3200);
    expect((await debug()).following).toMatchObject({ title: "Short Clip Two", phase: "declined" });
    expect((await debug()).card?.visible ?? false).toBe(false);
    expect(await status()).toMatchObject({ state: "declined", reason: "short", canAsk: true });
    expect(await until(async () => /Not offered: shorter than 20 minutes\./.test(await panel()) && /Get subtitles/.test(await panel()))).toBe(true);
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('get')");
    expect(await until(async () => ["searching", "none", "pick"].includes((await debug()).card?.state ?? ""))).toBe(true);
    await ov("o.onCardCommand('close')");

    // a long video on a video site (by its tab title): no card by default
    await windowsEv("chrome.exe", "Long Talk Number One - YouTube - Google Chrome");
    await session("Chrome", "Long Talk Number One", 90 * 60_000);
    await sleep(3200);
    expect(await status()).toMatchObject({ state: "declined", reason: "site", site: "YouTube" });
    expect(await until(async () => /Not offered on video sites like YouTube/.test(await panel()))).toBe(true);

    // "Also offer on video sites like YouTube": the card comes, with "Don't offer for YouTube"
    await main("globalThis.__subtitly.handle.settings.update({ overlayVideoSites: true })");
    await windowsEv("chrome.exe", "Long Talk Number Two - YouTube - Google Chrome");
    await session("Chrome", "Long Talk Number Two", 90 * 60_000);
    expect(await until(async () => (await debug()).card?.state === "asking" && !!(await debug()).card?.visible, 6000)).toBe(true);
    expect(await cardText()).toContain("Don't offer for YouTube");
    // clicked (on the card's own button): kept in Settings, the card goes, Home says why
    await ov(`o.card().evaluate("document.querySelector('.mute').click()")`);
    expect(await until(async () => (await settings()).overlayMuted.includes("YouTube"))).toBe(true);
    expect(await until(async () => !(await debug()).card?.visible)).toBe(true);
    expect(await status()).toMatchObject({ state: "declined", reason: "muted" });
    // the next video there: not offered, even with video sites on
    await windowsEv("chrome.exe", "Long Talk Number Three - YouTube - Google Chrome");
    await session("Chrome", "Long Talk Number Three", 90 * 60_000);
    await sleep(3200);
    expect(await status()).toMatchObject({ state: "declined", reason: "muted" });
    expect(await until(async () => /Not offered for YouTube: you turned that off/.test(await panel()))).toBe(true);

    // Settings shows the rows and the list; its x offers YouTube again
    await main(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("location.hash = '#/settings'")`);
    const settingsText = () => main<string>(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("(document.getElementById('ovsec') || {}).innerText || ''")`);
    expect(await until(async () => /Offer for videos longer than/.test(await settingsText()) && /YouTube/.test(await settingsText()))).toBe(true);
    expect(await settingsText()).toContain("Also offer on video sites like YouTube");
    expect(await settingsText()).toContain("Not offered for:");
    expect(await main<string>(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("document.getElementById('ovmin').value")`)).toBe("20");
    await main(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("document.querySelector('[data-act=ov-unmute]').click()")`);
    expect(await until(async () => (await settings()).overlayMuted.length === 0)).toBe(true);
    // the minutes field saves whole minutes
    await main(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("(() => { const i = document.getElementById('ovmin'); i.value = '45'; i.dispatchEvent(new Event('change', { bubbles: true })); })()")`);
    expect(await until(async () => (await settings()).overlayMinMinutes === 45)).toBe(true);
    await main("globalThis.__subtitly.handle.settings.update({ overlayMinMinutes: 20, overlayVideoSites: false })");
    await main(`globalThis.__subtitly.getWindow().webContents.executeJavaScript("location.hash = '#/'")`);

    // an app (not a browser) that says it plays music is never offered; the log names no title and no site
    const zune = "Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic";
    await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: zune, sessions: [{ app: zune, title: "Some Song Title", artist: "", album: "", status: "playing", rate: 1, pos: 0, end: 90 * 60_000, upd: Date.now(), recv: Date.now(), type: "music" }] })})`);
    await sleep(3200);
    expect(await status()).toMatchObject({ state: "declined", reason: "music" });
    const log = (await readFile(join(dir, "home", "helper.log"), "utf8")).toLowerCase();
    for (const word of ["short clip two", "long talk", "youtube", "some song"]) expect(log).not.toContain(word);
    expect(log).toContain("not offered by itself (short)");
    expect(log).toContain("not offered by itself (site)");
  });

  it("YouTube in a Firefox with a named profile is a video site; in a tab nobody looks at, the card waits (0.2.6 asked there)", { timeout: 40_000 }, async () => {
    const ff = "308046B0AF4A39CB";
    const play = (title: string, artist: string) => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: ff, sessions: [{ app: ff, title, artist, album: "", status: "playing", rate: 1, pos: 0, end: 90 * 60_000, upd: Date.now(), recv: Date.now() }] })})`);
    await windowsEv("firefox.exe", "Long Interview Four - YouTube \u2014 Original profile \u2014 Mozilla Firefox");
    await play("Long Interview Four", "A Channel");
    await sleep(3500);
    expect(await status()).toMatchObject({ state: "declined", reason: "site", site: "YouTube" });
    expect((await debug()).card?.visible ?? false).toBe(false);
    // the next one plays on while another tab is in front: no card, and once its tab is back it is YouTube
    await windowsEv("firefox.exe", "My Mail \u2014 Original profile \u2014 Mozilla Firefox");
    await play("Long Interview Five", "A Channel");
    await sleep(4500);
    expect(await status()).toMatchObject({ state: "new" });
    expect((await debug()).card?.visible ?? false).toBe(false);
    await windowsEv("firefox.exe", "Long Interview Five - YouTube \u2014 Original profile \u2014 Mozilla Firefox");
    expect(await until(async () => (await status()).state === "declined")).toBe(true);
    expect(await status()).toMatchObject({ reason: "site", site: "YouTube" });
    // a film on another site in the same Firefox, right after: the card comes
    await windowsEv("firefox.exe", "Some Documentary - Film Site \u2014 Original profile \u2014 Mozilla Firefox");
    await play("Some Documentary", "");
    expect(await until(async () => (await debug()).card?.state === "asking" && !!(await debug()).card?.visible)).toBe(true);
    expect(await cardText()).toContain("Don't offer for Firefox");
  });

  it("Firefox after a jump: the handle says how to set early subtitles right, once per video; Chrome needs no such word (issue 2)", { timeout: 40_000 }, async () => {
    const at = (appId: string, title: string, pos: number) => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: appId, sessions: [{ app: appId, title, artist: "", album: "", status: "playing", rate: 1, pos, end: 90 * 60_000, upd: Date.now(), recv: Date.now() }] })})`);
    const none = () => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: "", sessions: [] })})`);
    const hint = "Subtitles early? Pause and play once.";
    for (const [name, appId, says] of [["Firefox", "308046B0AF4A39CB", hint], ["Chrome", "Chrome", "Timing may be off: use Earlier / Later"]] as const) {
      await none();
      await at(appId, `Jumping Film ${name}`, 0);
      await sleep(300);
      await ov(`o.useFile(${JSON.stringify(srt)})`);
      expect(await until(async () => (await ui()).hint === "Timing may be off: use Earlier / Later"), name).toBe(true);
      // the clock going on, or a correction by a second, is no jump
      await at(appId, `Jumping Film ${name}`, 2000);
      await sleep(200);
      expect((await ui()).hint, name).toBe("Timing may be off: use Earlier / Later");
      await at(appId, `Jumping Film ${name}`, 60_000);
      await sleep(400);
      expect(await ui(), name).toMatchObject({ handle: true, hint: says });
    }
  });

  it("an ignored card is no answer: it comes back when the video is played or opened again, three times at most; its x is final", { timeout: 60_000 }, async () => {
    const film = (status: string) => state({ title: "Ignored Film Title", status, upd: Date.now() });
    const none = () => ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: "", sessions: [] })})`);
    const asks = () => until(async () => (await debug()).card?.state === "asking" && !!(await debug()).card?.visible, 6000);
    const gone = () => until(async () => !(await debug()).card?.visible);
    await none();
    expect(await gone()).toBe(true);
    await film("playing");
    expect(await asks()).toBe(true);
    // 1: ignored; the video simply plays on: the card stays away
    await ov("o.onCardCommand('timeout')");
    expect(await gone()).toBe(true);
    await film("playing");
    await sleep(4000);
    expect((await debug()).card?.visible).toBe(false);
    expect(await status()).toMatchObject({ state: "declined", canAsk: true });
    // paused and played again: it asks again. 2: ignored
    await film("paused");
    await film("playing");
    expect(await asks()).toBe(true);
    await ov("o.onCardCommand('timeout')");
    expect(await gone()).toBe(true);
    // the page opened again: it asks again. Another video cuts in: that is no answer either, and costs no try
    await none();
    await film("playing");
    expect(await asks()).toBe(true);
    await state({ title: "Another Short Thing", end: 60_000 });
    expect(await gone()).toBe(true);
    await film("playing");
    expect(await asks()).toBe(true);
    // 3: ignored; now it leaves this video alone
    await ov("o.onCardCommand('timeout')");
    expect(await gone()).toBe(true);
    await none();
    await film("playing");
    await sleep(4000);
    expect((await debug()).card?.visible).toBe(false);
    // another film, closed with its x: not asked again
    await state({ title: "Closed Film Title" });
    expect(await asks()).toBe(true);
    await ov("o.onCardCommand('close')");
    expect(await gone()).toBe(true);
    await none();
    await state({ title: "Closed Film Title" });
    await sleep(4000);
    expect((await debug()).card?.visible).toBe(false);
  });

  it("a length the player fills in late still brings the card; a paused video elsewhere does not keep it away", { timeout: 40_000 }, async () => {
    await session("Chrome", "Slow Stream Title", 0);
    expect(await until(async () => (await status()).reason === "unknown", 20_000)).toBe(true);
    await session("Chrome", "Slow Stream Title", 100 * 60_000);
    expect(await until(async () => (await debug()).card?.state === "asking" && !!(await debug()).card?.visible)).toBe(true);
    await ov("o.onCardCommand('close')");
    expect(await until(async () => !(await debug()).card?.visible)).toBe(true);
    // it is paused in Chrome; a film starts in Edge
    const s = (app: string, title: string, status: string) => ({ app, title, artist: "", album: "", status, rate: 1, pos: 0, end: 100 * 60_000, upd: Date.now(), recv: Date.now() });
    await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: "MSEdge", sessions: [s("Chrome", "Slow Stream Title", "paused"), s("MSEdge", "Film In Edge", "playing")] })})`);
    expect((await debug()).following?.title).toBe("Film In Edge");
    expect(await until(async () => (await debug()).card?.state === "asking" && !!(await debug()).card?.visible)).toBe(true);
    await ov("o.onCardCommand('close')");
  });

  it("stops when the mode is switched off, and the Home page turns it on again", async () => {
    // (a video the person asked for by hand is followed even with the mode off: this one ends first)
    await ov(`o.onEvent(${JSON.stringify({ ev: "state", cause: "test", recv: Date.now(), current: "", sessions: [] })})`);
    await main("globalThis.__subtitly.handle.settings.update({ overlay: false })");
    for (let i = 0; i < 20 && (await debug()).following; i++) await sleep(250);
    expect((await debug()).following).toBeNull();
    expect(await status()).toMatchObject({ mode: false, playing: null });
    expect(await until(async () => /Subtitles for videos in browsers and apps are off\./.test(await panel()) && /Turn on/.test(await panel()))).toBe(true);
    expect((await tray()).find((i) => i.label === "tray.overlayMode")).toMatchObject({ checked: false });
    await main("globalThis.__subtitly.handle.mediaSessions.panelAction('mode-on')");
    expect(await main<boolean>("globalThis.__subtitly.handle.settings.get().overlay")).toBe(true);
    // and after the whole run (file, nudges, new titles, a video page) the log still names no video
    const log = (await readFile(join(dir, "home", "helper.log"), "utf8")).toLowerCase();
    for (const word of ["a film", "some site", "second clip", "cats doing things", "youtube", "long interview", "ignored film", "film in edge"]) expect(log).not.toContain(word);
  });
});
