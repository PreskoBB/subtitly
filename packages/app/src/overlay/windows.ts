/**
 * The two windows of the overlay mode, both pages of the app loaded from its own files (helper/ui):
 *   - the subtitle surface (overlay.html): transparent, frameless, the mouse goes through it except on the small
 *     handle and the pill, always on top (above a browser in full screen);
 *   - the offer card (overlay-offer.html): the "Need subtitles?" card.
 * Both are shown with showInactive (they never take the focus by appearing), have no taskbar button and no Alt+Tab
 * entry (tool windows), and CAN be activated: Windows asks a window whether a click may activate it
 * (WM_MOUSEACTIVATE), and a Chromium window that may never be activated answers "don't activate, and drop the click"
 * (MA_NOACTIVATEANDEAT). 0.2.5 made both never focusable, so the card's buttons and its x did nothing while another app
 * was in front (wrapup/overlay/round4-click-probe.json). Now a click on the card, the handle or the pill is the
 * person's own: it reaches the page and the window takes the focus; the surface lets every other click through.
 * The pages talk back by changing their address hash ("#<n>:<cmd>"); the app pushes state with executeJavaScript.
 * In automated tests (SUBTITLY_TEST) both are rendered off screen and never shown.
 */
import { BrowserWindow, type Rectangle } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { commandOf } from "./format.js";

export interface PageWindowOptions {
  uiDir: string;
  page: "overlay.html" | "overlay-offer.html";
  bounds: Rectangle;
  /** Clicks go through the window (the subtitle surface); the page asks for them while the pointer is on its handle. */
  clickThrough: boolean;
  test: boolean;
  onCommand(cmd: string): void;
  log?(line: string): void;
}

export class PageWindow {
  readonly win: BrowserWindow;
  private ready: Promise<void>;
  private pending: unknown[] = [];
  private loaded = false;
  private shown = false;
  private ignoring = false;

  constructor(private readonly o: PageWindowOptions) {
    this.win = new BrowserWindow({
      // automated tests: far outside every monitor as well as never shown (off-screen rendering)
      ...(o.test ? { ...o.bounds, x: -32000, y: -32000 } : o.bounds),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // a click must be able to activate it, or Windows drops the click (see the top of this file)
      focusable: true,
      // a tool window: no Alt+Tab entry while it shows
      type: "toolbar",
      skipTaskbar: true,
      alwaysOnTop: true,
      title: "Subtitly",
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false, ...(o.test ? { offscreen: true } : {}) },
    });
    this.win.setMenuBarVisibility(false);
    if (o.clickThrough) this.passClicks(true);
    this.win.setAlwaysOnTop(true, "screen-saver");
    // a page of the app and nothing else: it opens nothing and goes nowhere
    this.win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.win.webContents.on("will-navigate", (e) => e.preventDefault());
    this.win.webContents.on("did-navigate-in-page", (_e, url) => {
      const cmd = commandOf(url);
      if (!cmd) return;
      if (cmd === "hover:1" && o.clickThrough) this.passClicks(false);
      else if (cmd === "hover:0" && o.clickThrough) this.passClicks(true);
      else if (cmd !== "ready") o.onCommand(cmd);
    });
    this.ready = this.win
      .loadURL(pathToFileURL(join(o.uiDir, o.page)).toString())
      .then(() => {
        this.loaded = true;
        for (const p of this.pending.splice(0)) void this.push(p);
      })
      .catch((e: Error) => o.log?.(`overlay page did not load: ${e.message}`));
  }

  alive(): boolean {
    return !this.win.isDestroyed();
  }

  /** The surface lets clicks through (mouse moves still reach its page), except while the pointer is on its handle or pill. */
  private passClicks(through: boolean): void {
    if (!this.alive() || through === this.ignoring) return;
    this.ignoring = through;
    if (through) this.win.setIgnoreMouseEvents(true, { forward: true });
    else this.win.setIgnoreMouseEvents(false);
  }

  /** For the tests: what Windows will do with a click on this window. */
  flags(): { focusable: boolean; ignoringMouse: boolean; hwnd: string } {
    const h = this.win.getNativeWindowHandle();
    return { focusable: this.win.isFocusable(), ignoringMouse: this.ignoring, hwnd: (h.length >= 8 ? h.readBigUInt64LE(0) : BigInt(h.readUInt32LE(0))).toString() };
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  /** Hand the page what changed (window.subtitly.set). */
  async push(patch: unknown): Promise<void> {
    if (!this.alive()) return;
    if (!this.loaded) {
      this.pending.push(patch);
      return;
    }
    try {
      await this.win.webContents.executeJavaScript(`window.subtitly && window.subtitly.set(${JSON.stringify(patch)})`, true);
    } catch {
      /* the page is reloading or closing */
    }
  }

  setBounds(rect: Rectangle): void {
    if (!this.alive()) return;
    const b = this.o.test ? { ...rect, x: -32000, y: -32000 } : rect;
    const now = this.win.getBounds();
    if (Math.abs(now.x - b.x) > 1 || Math.abs(now.y - b.y) > 1 || Math.abs(now.width - b.width) > 1 || Math.abs(now.height - b.height) > 1) this.win.setBounds(b);
  }

  /** Shown without being activated: the player keeps the focus and its full screen. */
  show(): void {
    if (!this.alive()) return;
    const was = this.shown;
    this.shown = true;
    // automated tests: rendered off screen, never put on the screen
    if (this.o.test) return;
    if (!was || !this.win.isVisible()) this.win.showInactive();
    this.keepOnTop();
  }

  /** Once more above everything (a player that went full screen after we appeared). */
  keepOnTop(): void {
    if (!this.alive() || !this.shown || this.o.test) return;
    this.win.setAlwaysOnTop(true, "screen-saver");
  }

  hide(): void {
    if (!this.alive()) return;
    this.shown = false;
    if (this.win.isVisible()) this.win.hide();
    if (this.o.clickThrough) this.passClicks(true);
  }

  visible(): boolean {
    return this.alive() && (this.o.test ? this.shown : this.win.isVisible());
  }

  close(): void {
    if (this.alive()) this.win.close();
  }

  /** For the tests: a picture of the page (the off-screen rendering). */
  async capture(): Promise<Buffer | undefined> {
    if (!this.alive()) return undefined;
    const img = await this.win.webContents.capturePage();
    return img.toPNG();
  }

  /** For the tests: run a check inside the page. */
  evaluate<T>(js: string): Promise<T> {
    return this.win.webContents.executeJavaScript(js, true) as Promise<T>;
  }
}
