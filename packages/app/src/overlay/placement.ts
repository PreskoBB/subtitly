/**
 * Where the subtitles go: over the window that plays the video, bottom-centred, on that window's monitor. Pure
 * functions (the windows come from the reader, the pixel conversion from Electron's screen), so they are tested
 * without a screen.
 */
import type { MediaSessionInfo, SourceInfo, WindowInfo } from "@subtitly/helper";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenLike {
  /** Physical pixels to the pixels Electron windows are placed in (they differ when Windows scales the display). */
  screenToDipRect(window: null, r: Rect): Rect;
  getPrimaryDisplay(): { bounds: Rect; workArea: Rect };
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[\s ]+/g, " ")
    .replace(/[“”"'’]/g, "")
    .trim();

/**
 * The window that plays this session: a window of the player's program whose title names the video (a browser's window
 * title is the active tab's title), else that program's window in front, else its biggest one. Undefined when the
 * program has no visible window (the overlay then goes to the primary screen).
 */
export function findPlayerWindow(windows: readonly WindowInfo[], session: Pick<MediaSessionInfo, "title">, source: SourceInfo): WindowInfo | undefined {
  const exes = new Set(source.exes.map((e) => e.toLowerCase()));
  const mine = windows.filter((w) => exes.has(w.exe.toLowerCase()) && !w.min && !w.cloaked && w.w >= 200 && w.h >= 150);
  if (!mine.length) return undefined;
  const t = norm(session.title);
  const score = (w: WindowInfo): number => {
    const wt = norm(w.title);
    let s = 0;
    if (t && wt.includes(t)) s += 4;
    else if (t && t.length > 12 && wt.includes(t.slice(0, 12))) s += 2;
    if (w.fg) s += 1.5;
    return s + Math.min(1, (w.w * w.h) / (3840 * 2160));
  };
  return [...mine].sort((a, b) => score(b) - score(a))[0];
}

/** Is the window covering its whole monitor (a video in full screen)? */
export function isFullscreen(w: WindowInfo): boolean {
  return w.x <= w.mon.x + 1 && w.y <= w.mon.y + 1 && w.x + w.w >= w.mon.x + w.mon.w - 1 && w.y + w.h >= w.mon.y + w.mon.h - 1;
}

export interface OverlayPlacement {
  bounds: Rect;
  fullscreen: boolean;
  /** Pixels the page should leave free at the bottom (the player's controls in a window). */
  bottomGap: number;
}

/**
 * The overlay window's bounds in Electron pixels: as wide as the video's window (at most 1600), tall enough for three
 * lines of big text, at the bottom of that window. In full screen the text sits a little above the bottom edge; in a
 * window it stays clear of the player's controls bar.
 */
export function overlayBounds(screen: ScreenLike, player: WindowInfo | undefined): OverlayPlacement {
  let area: Rect;
  let fullscreen = false;
  if (player) {
    area = screen.screenToDipRect(null, { x: player.x, y: player.y, width: player.w, height: player.h });
    fullscreen = isFullscreen(player);
  } else {
    area = screen.getPrimaryDisplay().workArea;
  }
  const width = Math.round(Math.min(area.width, 1600));
  const height = Math.round(Math.max(140, Math.min(area.height * 0.42, 420)));
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + area.height - height);
  const bottomGap = Math.round(fullscreen ? area.height * 0.07 : Math.min(90, Math.max(48, area.height * 0.11)));
  return { bounds: { x, y, width, height }, fullscreen, bottomGap };
}

/** Base text size (Electron pixels) for a video area of this height: about 4.6 % of it, like a TV subtitle. */
export function baseFontPx(areaHeight: number, scale: number, bigger: boolean): number {
  const px = Math.max(16, Math.min(64, areaHeight * 0.046)) * scale * (bigger ? 1.25 : 1);
  return Math.round(Math.max(12, Math.min(120, px)));
}
