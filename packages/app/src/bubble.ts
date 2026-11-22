/**
 * The "Need subtitles?" bubble (see packages/helper/src/offer.ts for when it appears): a small frameless window that
 *   - is shown with showInactive(), so VLC never loses the keyboard focus or the film its fullscreen;
 *   - sits above everything, fullscreen VLC included (always-on-top level "screen-saver");
 *   - has no taskbar button, no sound, and goes away on its own.
 * Electron is injected (createWindow, screen), so the placement and the show-without-focus rules are tested without a
 * screen or an Electron process.
 */
import type { ForegroundWindow } from "./foreground.js";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a BrowserWindow the bubble uses. */
export interface BubbleWindowLike {
  showInactive(): void;
  setAlwaysOnTop(flag: boolean, level?: "screen-saver" | "floating" | "normal"): void;
  setBounds(bounds: Rect): void;
  loadURL(url: string): Promise<void>;
  close(): void;
  isDestroyed(): boolean;
  on(event: "closed", listener: () => void): void;
  setMenuBarVisibility?(visible: boolean): void;
}

export interface ScreenLike {
  getCursorScreenPoint(): { x: number; y: number };
  getDisplayNearestPoint(p: { x: number; y: number }): { bounds: Rect };
  getDisplayMatching(r: Rect): { bounds: Rect };
  /** Physical pixels to the pixels Electron windows are placed in (they differ when Windows scales the display). */
  screenToDipRect(window: null, r: Rect): Rect;
}

export const BUBBLE_SIZE = { width: 340, height: 100 } as const;
/** From the corner of the film's window: clear of VLC's control bar, which sits along the bottom. */
const MARGIN = { right: 14, bottom: 84 } as const;

export interface OfferRequest {
  id: string;
  title: string;
  /** The film's window in physical pixels, when it is known. */
  hint?: { x: number; y: number; w: number; h: number };
}

/** Where the bubble goes: the bottom-right of VLC's window when it is known, else of the screen the mouse is on. */
export function bubbleBounds(screen: ScreenLike, vlc: ForegroundWindow | { x: number; y: number; w: number; h: number } | undefined): Rect {
  let area: Rect;
  if (vlc) {
    const dip = screen.screenToDipRect(null, { x: vlc.x, y: vlc.y, width: vlc.w, height: vlc.h });
    area = dip;
  } else {
    area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
  }
  // never off the screen the window is on
  const display = screen.getDisplayMatching(area).bounds;
  const right = Math.min(area.x + area.width, display.x + display.width);
  const bottom = Math.min(area.y + area.height, display.y + display.height);
  const x = Math.max(display.x, right - BUBBLE_SIZE.width - MARGIN.right);
  const y = Math.max(display.y, bottom - BUBBLE_SIZE.height - MARGIN.bottom);
  return { x: Math.round(x), y: Math.round(y), width: BUBBLE_SIZE.width, height: BUBBLE_SIZE.height };
}

export interface BubbleDeps {
  createWindow(): BubbleWindowLike;
  screen: ScreenLike;
  /** The address of the bubble's page for this offer. */
  pageUrl(id: string): string;
  /** VLC's window (the foreground window when it belongs to VLC). */
  foreground(): Promise<ForegroundWindow | undefined>;
  /** Automated tests: build and load the window but never put it on the screen. */
  neverShow?: boolean;
  /** Called with what happened, for the tests' log. */
  log?: (line: string) => void;
}

export class BubbleController {
  private readonly windows = new Map<string, BubbleWindowLike>();

  constructor(private readonly d: BubbleDeps) {}

  async show(req: OfferRequest): Promise<void> {
    if (this.windows.has(req.id)) return;
    // find VLC's window first; the bubble works without it
    let place: ForegroundWindow | { x: number; y: number; w: number; h: number } | undefined = req.hint;
    if (!place) {
      const fg = await this.d.foreground().catch(() => undefined);
      if (fg && fg.process.startsWith("vlc")) place = fg;
    }
    const win = this.d.createWindow();
    this.windows.set(req.id, win);
    win.on("closed", () => this.windows.delete(req.id));
    win.setMenuBarVisibility?.(false);
    win.setBounds(bubbleBounds(this.d.screen, place));
    win.setAlwaysOnTop(true, "screen-saver");
    await win.loadURL(this.d.pageUrl(req.id));
    if (win.isDestroyed()) return;
    // shown without being activated: VLC keeps the focus, and a fullscreen film stays fullscreen
    if (!this.d.neverShow) {
      win.showInactive();
      win.setAlwaysOnTop(true, "screen-saver"); // once more now that it is on screen, so it stays above a fullscreen film
    }
    this.d.log?.(`bubble ${req.id} ${this.d.neverShow ? "built (not shown)" : "shown inactive"}`);
  }

  hide(id: string): void {
    const w = this.windows.get(id);
    this.windows.delete(id);
    if (w && !w.isDestroyed()) w.close();
  }

  count(): number {
    return this.windows.size;
  }

  closeAll(): void {
    for (const id of [...this.windows.keys()]) this.hide(id);
  }
}
