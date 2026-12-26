/**
 * "What's playing": the system media session that Windows keeps for every player (what the media keys and the volume
 * flyout show). A small reader program (native/media-session) prints it as JSON lines; this module turns those lines
 * into the video to follow and a clock that says where that video is right now, so subtitles can be shown in Subtitly's
 * own window over any browser or app, with no browser extension. Nothing here touches audio: the player itself publishes
 * the title, the playback state and the position.
 *
 * Timing: a player publishes {position, the time it set it, rate} when something happens (play, pause, seek, rate,
 * a new video), not continuously. Between two publications the position is extrapolated: position + elapsed x rate
 * while playing, frozen otherwise. Every publication resynchronises.
 */

export type PlaybackStatus = "playing" | "paused" | "stopped" | "changing" | "opened" | "closed";

/** One session as the reader prints it (times in ms; upd and recv are Unix ms). */
export interface MediaSessionInfo {
  app: string;
  title: string;
  artist: string;
  album: string;
  status: PlaybackStatus;
  /** Playback rate, null when the player does not say (treated as 1 while playing). */
  rate: number | null;
  /** Position when the player last published it. */
  pos: number;
  /** Length of the media; 0 when the player publishes no timeline. */
  end: number;
  /** When the player published pos (Unix ms); 0 when it never did. */
  upd: number;
  /** When the reader saw this state (Unix ms). */
  recv: number;
  /**
   * What the player says it plays (Windows' PlaybackType), when it says. Browsers say "music" for every video (the
   * spike: Chrome, Edge, Opera and Firefox all report 1 = Music for a <video>), so only other apps are judged by it.
   */
  type?: "unknown" | "music" | "video" | "image";
}

export interface WindowInfo {
  hwnd: number;
  pid: number;
  exe: string;
  title: string;
  aumid: string;
  /** The window's visible frame in physical pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The monitor it is on, physical pixels. */
  mon: { x: number; y: number; w: number; h: number };
  dpi: number;
  fg: boolean;
  min: boolean;
  cloaked: boolean;
}

export type ReaderEvent =
  | { ev: "hello"; os: string }
  | { ev: "state"; cause: string; recv: number; current: string; sessions: MediaSessionInfo[] }
  | { ev: "windows"; recv: number; list: WindowInfo[] }
  | { ev: "url"; hwnd: number; url: string }
  | { ev: "error"; what: string };

const STATUSES: readonly PlaybackStatus[] = ["playing", "paused", "stopped", "changing", "opened", "closed"];
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: unknown, max = 500): string => (typeof v === "string" ? v.slice(0, max) : "");

function sessionOf(raw: unknown, recv: number): MediaSessionInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const app = str(o.app, 300);
  if (!app) return undefined;
  const status = STATUSES.includes(o.status as PlaybackStatus) ? (o.status as PlaybackStatus) : "closed";
  return {
    app,
    title: str(o.title),
    artist: str(o.artist),
    album: str(o.album),
    status,
    rate: typeof o.rate === "number" && Number.isFinite(o.rate) ? o.rate : null,
    pos: Math.max(0, num(o.pos)),
    end: Math.max(0, num(o.end)),
    upd: Math.max(0, num(o.upd)),
    recv,
    ...(typeof o.type === "number" ? { type: (["unknown", "music", "video", "image"] as const)[o.type] ?? "unknown" } : {}),
  };
}

/** One line of the reader's output -> an event, or undefined for anything else. */
export function parseReaderLine(line: string): ReaderEvent | undefined {
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(line) as unknown;
    if (!v || typeof v !== "object") return undefined;
    o = v as Record<string, unknown>;
  } catch {
    return undefined;
  }
  switch (o.ev) {
    case "hello":
      return { ev: "hello", os: str(o.os, 40) };
    case "state": {
      const recv = num(o.recv, Date.now());
      const sessions = Array.isArray(o.sessions) ? o.sessions.map((s) => sessionOf(s, recv)).filter((s): s is MediaSessionInfo => !!s) : [];
      return { ev: "state", cause: str(o.cause, 20), recv, current: str(o.current, 300), sessions };
    }
    case "windows": {
      const list = Array.isArray(o.list)
        ? o.list
            .filter((w): w is Record<string, unknown> => !!w && typeof w === "object")
            .map((w) => {
              const m = (w.mon && typeof w.mon === "object" ? w.mon : {}) as Record<string, unknown>;
              return { hwnd: num(w.hwnd), pid: num(w.pid), exe: str(w.exe, 260), title: str(w.title), aumid: str(w.aumid, 300), x: num(w.x), y: num(w.y), w: num(w.w), h: num(w.h), mon: { x: num(m.x), y: num(m.y), w: num(m.w), h: num(m.h) }, dpi: num(w.dpi, 96), fg: w.fg === true, min: w.min === true, cloaked: w.cloaked === true };
            })
        : [];
      return { ev: "windows", recv: num(o.recv, Date.now()), list };
    }
    case "url":
      return { ev: "url", hwnd: num(o.hwnd), url: str(o.url, 4096) };
    case "error":
      return { ev: "error", what: str(o.what, 300) };
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------------------------------------ who is playing

export type SourceKind = "browser" | "video-app" | "vlc" | "audio-app" | "other";

export interface SourceInfo {
  kind: SourceKind;
  /** A name for the person ("Chrome", "Firefox", "Netflix") or the app id when it is not known. */
  name: string;
  /** Program file names whose windows can show this session (lower case, with .exe). */
  exes: string[];
}

// app ids are what the players register with Windows; Chromium browsers add a profile suffix ("Chrome.UserData.Profile1")
const KNOWN: Array<{ test: RegExp; kind: SourceKind; name: string; exes: string[] }> = [
  { test: /^(chrome|google ?chrome)(\b|[._])/i, kind: "browser", name: "Chrome", exes: ["chrome.exe"] },
  { test: /^msedge|microsoft\.?edge/i, kind: "browser", name: "Edge", exes: ["msedge.exe"] },
  { test: /^brave/i, kind: "browser", name: "Brave", exes: ["brave.exe"] },
  { test: /opera/i, kind: "browser", name: "Opera", exes: ["opera.exe"] },
  { test: /vivaldi/i, kind: "browser", name: "Vivaldi", exes: ["vivaldi.exe"] },
  { test: /firefox|^[0-9A-F]{16}$/i, kind: "browser", name: "Firefox", exes: ["firefox.exe"] },
  { test: /^chromium/i, kind: "browser", name: "Chromium", exes: ["chrome.exe", "chromium.exe"] },
  { test: /yandex/i, kind: "browser", name: "Yandex", exes: ["browser.exe"] },
  { test: /arc\.exe|thebrowsercompany/i, kind: "browser", name: "Arc", exes: ["arc.exe"] },
  { test: /netflix/i, kind: "video-app", name: "Netflix", exes: ["netflix.exe", "applicationframehost.exe"] },
  { test: /disney/i, kind: "video-app", name: "Disney+", exes: ["disneyplus.exe", "applicationframehost.exe"] },
  { test: /amazon.*video|primevideo/i, kind: "video-app", name: "Prime Video", exes: ["primevideo.exe", "applicationframehost.exe"] },
  { test: /appletv|apple\.?tv/i, kind: "video-app", name: "Apple TV", exes: ["appletv.exe"] },
  { test: /zunevideo|microsoft\.?media ?player|zunemusic/i, kind: "video-app", name: "Media Player", exes: ["microsoft.media.player.exe", "video.ui.exe", "applicationframehost.exe"] },
  { test: /mpc-?h[ce]|mpc-be/i, kind: "video-app", name: "MPC", exes: ["mpc-hc64.exe", "mpc-hc.exe", "mpc-be64.exe"] },
  { test: /potplayer/i, kind: "video-app", name: "PotPlayer", exes: ["potplayermini64.exe", "potplayermini.exe"] },
  { test: /^mpv|io\.mpv/i, kind: "video-app", name: "mpv", exes: ["mpv.exe"] },
  { test: /plex/i, kind: "video-app", name: "Plex", exes: ["plex.exe"] },
  { test: /\bvlc\b|videolan/i, kind: "vlc", name: "VLC", exes: ["vlc.exe"] },
  { test: /spotify|itunes|applemusic|foobar|winamp|musicbee|deezer|tidal|aimp|audacious|music\.ui/i, kind: "audio-app", name: "", exes: [] },
];

export function sourceOf(app: string): SourceInfo {
  const k = KNOWN.find((x) => x.test.test(app));
  if (!k) {
    // "SomePlayer.exe" registers with its file name
    const exe = /([\w.-]+\.exe)$/i.exec(app)?.[1]?.toLowerCase();
    return { kind: "other", name: exe ? exe.replace(/\.exe$/, "") : app, exes: exe ? [exe] : [] };
  }
  return { kind: k.kind, name: k.name || app, exes: k.exes };
}

/** A session worth offering subtitles for on its own: a browser or a video app (VLC has its own bubble; music is not video). */
export function isVideoSource(app: string): boolean {
  const k = sourceOf(app).kind;
  return k === "browser" || k === "video-app";
}

/** The same video in the same player: the overlay remembers offers and offsets by this. */
export function videoKey(s: Pick<MediaSessionInfo, "app" | "title" | "end">): string {
  const app = s.app.replace(/\.(UserData|Profile)[\w.]*$/i, "").toLowerCase();
  const title = s.title.replace(/\s+/g, " ").trim().toLowerCase();
  // the length tells two videos with the same page title apart (a series page that keeps its title); rounded to 10 s
  const len = s.end > 0 ? Math.round(s.end / 10_000) : 0;
  return `${app}|${title}|${len}`;
}

/**
 * The session to follow: the one already followed while it still exists, else a playing video session (Windows'
 * own "current" one first), else nothing. Paused sessions are kept when followed (the person paused the film) but not
 * picked up anew. hold = false: nothing is shown or asked for the followed one, so while it is paused another video that
 * plays takes its place (a paused video in one browser must not keep the card away from a film in another).
 */
export function chooseSession(sessions: readonly MediaSessionInfo[], current: string, followingKey?: string, allowAny = false, hold = true): MediaSessionInfo | undefined {
  const eligible = sessions.filter((s) => (allowAny ? sourceOf(s.app).kind !== "vlc" : isVideoSource(s.app)) && s.title.trim() !== "");
  if (followingKey) {
    const same = eligible.find((s) => videoKey(s) === followingKey && s.status !== "closed" && s.status !== "stopped");
    if (same && (hold || same.status === "playing" || !eligible.some((s) => s.status === "playing"))) return same;
  }
  const playing = eligible.filter((s) => s.status === "playing");
  return playing.find((s) => s.app === current) ?? playing[0];
}

// ------------------------------------------------------------------------------------------------ the clock

export interface ClockReading {
  /** Where the video is now (ms), or undefined when nothing can be said. */
  posMs: number | undefined;
  playing: boolean;
  /**
   * timeline: the player publishes its position (accurate); counted: it publishes only play/pause, so the position
   * is counted from when it started (seeks cannot be seen: the person nudges); none: nothing known yet.
   */
  basis: "timeline" | "counted" | "none";
}

/**
 * Where a session's video is right now, from what the player published. Feed every state of the followed session to
 * update(); read() at any time. A new video (title or length changes) starts over.
 */
export class MediaClock {
  private st: MediaSessionInfo | undefined;
  /** When we saw the switch away from "playing" without a new position (frozen there). */
  private stoppedAt: number | undefined;
  // counted mode (players without a timeline): play time added up from the status changes
  private countedMs = 0;
  private countedSince: number | undefined;
  private key = "";

  /** Has the player ever published a real timeline for this video? */
  hasTimeline(): boolean {
    return !!this.st && this.st.upd > 0 && this.st.end > 0;
  }

  update(s: MediaSessionInfo): void {
    const key = videoKey({ app: s.app, title: s.title, end: 0 });
    if (key !== this.key) {
      this.key = key;
      this.st = undefined;
      this.stoppedAt = undefined;
      this.countedMs = 0;
      this.countedSince = undefined;
    }
    const prev = this.st;
    const playing = s.status === "playing" && (s.rate === null || s.rate > 0);
    const wasPlaying = !!prev && prev.status === "playing" && (prev.rate === null || prev.rate > 0);
    if (prev && wasPlaying && !playing && s.upd === prev.upd && s.pos === prev.pos) this.stoppedAt = s.recv;
    else if (playing || !prev || s.upd !== prev.upd || s.pos !== prev.pos) this.stoppedAt = undefined;
    // counted mode bookkeeping
    if (playing && this.countedSince === undefined) this.countedSince = s.recv;
    if (!playing && this.countedSince !== undefined) {
      this.countedMs += Math.max(0, s.recv - this.countedSince);
      this.countedSince = undefined;
    }
    this.st = s;
  }

  read(now: number): ClockReading {
    const s = this.st;
    if (!s) return { posMs: undefined, playing: false, basis: "none" };
    const rate = s.rate === null ? 1 : s.rate;
    const playing = s.status === "playing" && rate > 0;
    if (!this.hasTimeline()) {
      if (s.status !== "playing" && this.countedMs === 0 && this.countedSince === undefined) return { posMs: undefined, playing: false, basis: "none" };
      const ms = this.countedMs + (this.countedSince !== undefined ? Math.max(0, now - this.countedSince) : 0);
      return { posMs: ms, playing, basis: "counted" };
    }
    let p = s.pos;
    if (playing) p = s.pos + Math.max(0, now - s.upd) * rate;
    else if (this.stoppedAt !== undefined) p = s.pos + Math.max(0, this.stoppedAt - s.upd) * (rate > 0 ? rate : 1);
    if (s.end > 0) p = Math.min(p, s.end);
    return { posMs: Math.max(0, p), playing, basis: "timeline" };
  }
}

// ------------------------------------------------------------------------------------------------ cues on the clock

export interface TimedCue {
  start: number;
  end: number;
  text: string;
}

/** The cues to show at a position (ms, offset already applied): usually one, two when they overlap. Binary search. */
export function cuesAt(cues: readonly TimedCue[], posMs: number): TimedCue[] {
  // first cue that starts after pos
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((cues[mid] as TimedCue).start <= posMs) lo = mid + 1;
    else hi = mid;
  }
  // the ones before it that still run (a long cue that started earlier may overlap a short one)
  const out: TimedCue[] = [];
  for (let i = lo - 1; i >= 0 && i >= lo - 8; i--) {
    const c = cues[i] as TimedCue;
    if (c.end > posMs) out.unshift(c);
  }
  return out.slice(-3);
}

/** Sorted by start, empty and broken ones dropped (the overlay's binary search needs order). */
export function prepareCues(cues: ReadonlyArray<{ start: number; end: number; text: string }>): TimedCue[] {
  return cues
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim() !== "")
    .map((c) => ({ start: c.start, end: c.end, text: c.text }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}
