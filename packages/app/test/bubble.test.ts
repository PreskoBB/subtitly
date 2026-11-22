import { describe, expect, it } from "vitest";
import { BUBBLE_SIZE, BubbleController, type BubbleWindowLike, type Rect, type ScreenLike, bubbleBounds } from "../src/bubble.js";
import { parseForeground } from "../src/foreground.js";

/** A screen of two displays: 1920x1080 at the origin and 2560x1440 to its right, each at 100% scaling. */
const screen = (cursor = { x: 500, y: 500 }): ScreenLike => {
  const displays: Rect[] = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 2560, height: 1440 },
  ];
  const inside = (r: Rect, p: { x: number; y: number }): boolean => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
  return {
    getCursorScreenPoint: () => cursor,
    getDisplayNearestPoint: (p) => ({ bounds: displays.find((d) => inside(d, p)) ?? (displays[0] as Rect) }),
    getDisplayMatching: (r) => ({ bounds: displays.find((d) => inside(d, { x: r.x + r.width / 2, y: r.y + r.height / 2 })) ?? (displays[0] as Rect) }),
    screenToDipRect: (_w, r) => r,
  };
};

class FakeWindow implements BubbleWindowLike {
  calls: string[] = [];
  bounds?: Rect;
  url = "";
  destroyed = false;
  private closed: Array<() => void> = [];
  showInactive(): void {
    this.calls.push("showInactive");
  }
  setAlwaysOnTop(flag: boolean, level?: string): void {
    this.calls.push(`alwaysOnTop:${flag}:${level}`);
  }
  setBounds(b: Rect): void {
    this.bounds = b;
    this.calls.push("setBounds");
  }
  async loadURL(u: string): Promise<void> {
    this.url = u;
    this.calls.push("loadURL");
  }
  close(): void {
    this.destroyed = true;
    this.calls.push("close");
    for (const f of this.closed) f();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  on(_e: "closed", f: () => void): void {
    this.closed.push(f);
  }
}

const controller = (opts: { neverShow?: boolean; vlc?: { x: number; y: number; w: number; h: number; process: string }; cursor?: { x: number; y: number } } = {}) => {
  const windows: FakeWindow[] = [];
  const c = new BubbleController({
    createWindow: () => {
      const w = new FakeWindow();
      windows.push(w);
      return w;
    },
    screen: screen(opts.cursor),
    pageUrl: (id) => `http://127.0.0.1:47123/offer.html?id=${id}`,
    foreground: async () => opts.vlc,
    ...(opts.neverShow ? { neverShow: true } : {}),
  });
  return { c, windows };
};

describe("the Need-subtitles bubble: placement", () => {
  it("sits at the bottom right of VLC's window, clear of VLC's control bar", () => {
    const b = bubbleBounds(screen(), { x: 200, y: 100, w: 1000, h: 700 });
    expect(b.width).toBe(BUBBLE_SIZE.width);
    expect(b.x + b.width).toBeLessThanOrEqual(200 + 1000);
    expect(b.x + b.width).toBeGreaterThan(200 + 1000 - 40);
    expect(b.y + b.height).toBeLessThan(100 + 700 - 60); // above the controls
    expect(b.y + b.height).toBeGreaterThan(100 + 700 - 140);
  });

  it("fullscreen VLC: the corner of the whole screen", () => {
    const b = bubbleBounds(screen(), { x: 0, y: 0, w: 1920, h: 1080 });
    expect(b.x + b.width).toBeLessThanOrEqual(1920);
    expect(b.x).toBeGreaterThan(1920 - BUBBLE_SIZE.width - 40);
    expect(b.y).toBeGreaterThan(1080 - BUBBLE_SIZE.height - 140);
  });

  it("VLC's window not known: the corner of the screen the mouse is on (second display)", () => {
    const b = bubbleBounds(screen({ x: 3000, y: 400 }), undefined);
    expect(b.x).toBeGreaterThanOrEqual(1920);
    expect(b.x + b.width).toBeLessThanOrEqual(1920 + 2560);
    expect(b.y + b.height).toBeLessThanOrEqual(1440);
  });

  it("never off the screen, even for a window that sticks out of it", () => {
    const b = bubbleBounds(screen(), { x: 1000, y: 700, w: 1200, h: 800 }); // hangs off the right and bottom edges
    expect(b.x + b.width).toBeLessThanOrEqual(1920);
    expect(b.y + b.height).toBeLessThanOrEqual(1080);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.y).toBeGreaterThanOrEqual(0);
  });
});

describe("the Need-subtitles bubble: shown without taking the focus", () => {
  it("is shown with showInactive (never show or focus), always on top at the screen-saver level, and loads its page", async () => {
    const { c, windows } = controller({ vlc: { x: 0, y: 0, w: 1920, h: 1080, process: "vlc" } });
    await c.show({ id: "a1", title: "Film" });
    const w = windows[0] as FakeWindow;
    expect(w.calls).toContain("showInactive");
    expect(w.calls).not.toContain("show");
    expect(w.calls).not.toContain("focus");
    expect(w.calls.filter((x) => x === "alwaysOnTop:true:screen-saver").length).toBeGreaterThanOrEqual(1);
    // the level is set before the window appears, and again once it is on screen
    expect(w.calls.indexOf("alwaysOnTop:true:screen-saver")).toBeLessThan(w.calls.indexOf("showInactive"));
    expect(w.calls.lastIndexOf("alwaysOnTop:true:screen-saver")).toBeGreaterThan(w.calls.indexOf("showInactive"));
    expect(w.url).toBe("http://127.0.0.1:47123/offer.html?id=a1");
    expect(w.bounds).toBeDefined();
    expect(c.count()).toBe(1);
  });

  it("the window of another program in front is not VLC's: the bubble goes to the screen corner instead", async () => {
    const { c, windows } = controller({ vlc: { x: 100, y: 100, w: 300, h: 300, process: "notepad" }, cursor: { x: 3000, y: 300 } });
    await c.show({ id: "b1", title: "Film" });
    expect((windows[0] as FakeWindow).bounds!.x).toBeGreaterThanOrEqual(1920);
  });

  it("in automated tests the window is built and loaded but never put on the screen", async () => {
    const { c, windows } = controller({ neverShow: true });
    await c.show({ id: "t1", title: "Film" });
    const w = windows[0] as FakeWindow;
    expect(w.calls).toContain("loadURL");
    expect(w.calls).not.toContain("showInactive");
  });

  it("one window for each offer; hide closes it; closing frees the slot", async () => {
    const { c, windows } = controller();
    await c.show({ id: "x", title: "A" });
    await c.show({ id: "x", title: "A" });
    expect(windows).toHaveLength(1);
    c.hide("x");
    expect((windows[0] as FakeWindow).calls).toContain("close");
    expect(c.count()).toBe(0);
  });
});

describe("the foreground window probe", () => {
  it("reads the line the probe prints", () => {
    expect(parseForeground("100 200 1100 800 vlc")).toEqual({ x: 100, y: 200, w: 1000, h: 600, process: "vlc" });
    expect(parseForeground("-1920 0 0 1080 VLC")).toEqual({ x: -1920, y: 0, w: 1920, h: 1080, process: "vlc" });
    expect(parseForeground("0 0 10 10 vlc")).toBeUndefined(); // too small to be a film window
    expect(parseForeground("")).toBeUndefined();
    expect(parseForeground("nonsense")).toBeUndefined();
  });
});
