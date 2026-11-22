// Pure helpers for the stream list and the diagnostics report. No browser APIs, so they are unit-tested in Node.
// The report is something the person pastes to whoever helps them, so it never holds a secret: addresses are cut down
// to their host and a path pattern (numbers and long ids are replaced), query values are never included (only the
// names of the parameters), and no page text, cookie, header or subtitle line is in it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One path segment -> its shape: long ids and numbers become {id} / {uuid} / {n}, the extension stays. */
export function segmentShape(seg) {
  let s = seg;
  try {
    s = decodeURIComponent(seg);
  } catch {
    /* keep as written */
  }
  const dot = s.lastIndexOf(".");
  const ext = dot > 0 && s.length - dot <= 6 ? s.slice(dot) : "";
  const stem = ext ? s.slice(0, dot) : s;
  if (UUID.test(stem)) return `{uuid}${ext}`;
  if (stem.length >= 20 && /^[A-Za-z0-9_=+-]+$/.test(stem)) return `{id}${ext}`;
  if (/^\d+$/.test(stem)) return `{n}${ext}`;
  // names with numbers in them (playlist_001, 1080p, seg-12) keep their words
  const shaped = stem.replace(/\d{2,}/g, "{n}");
  return (shaped.length > 40 ? `${shaped.slice(0, 20)}...` : shaped) + ext;
}

/**
 * "https://cdn.example/hls/61f3e1b6-.../master.m3u8?token=abc&e=1" ->
 * { host: "cdn.example", path: "/hls/{uuid}/master.m3u8", query: ["token", "e"] }
 */
export function urlShape(url) {
  try {
    const u = new URL(url);
    const path = u.pathname
      .split("/")
      .map((p, i) => (i === 0 ? p : segmentShape(p)))
      .join("/");
    return { scheme: u.protocol.replace(":", ""), host: u.hostname, path: path.length > 160 ? `${path.slice(0, 160)}...` : path, query: [...new Set([...u.searchParams.keys()])].slice(0, 12) };
  } catch {
    return { scheme: "", host: "", path: "", query: [] };
  }
}

/** The one-line form: host + path pattern (+ ?names). */
export function urlLine(url) {
  const s = urlShape(url);
  if (!s.host) return "";
  return `${s.host}${s.path}${s.query.length ? `?${s.query.join(",")}` : ""}`;
}

const STREAM_KIND_ORDER = { hls: 0, dash: 1, media: 2, file: 9 };

/**
 * What a request address says it is: "hls", "dash", "file" (a subtitle file) or "media" (a video file), else undefined.
 * Players hide their playlists: "/stream/m3u8?d=..." (the name without a dot), "/playlist/abc.m3u8", "x.m3u8.jpg", so
 * "m3u8" and "mpd" count anywhere in the address as a word of their own. Subtitle and video files keep the strict test.
 * The same table is in content.js and hook.js (scripts that cannot import); a test keeps the three equal.
 */
export const STREAM_URL_KINDS = [
  [/(?:^|[^a-z0-9])m3u8(?![a-z0-9])/i, "hls"],
  [/(?:^|[^a-z0-9])mpd(?![a-z0-9])/i, "dash"],
  [/\.(vtt|srt|ttml|dfxp)(\?|#|$)/i, "file"],
  [/\.(mp4|webm|m4v)(\?|#|$)/i, "media"],
];
export const kindOfStreamUrl = (url) => STREAM_URL_KINDS.find(([re]) => re.test(url))?.[1];

/** Names variant playlists give themselves (video_1080p, audio_1, 720p/playlist, chunklist, level_2): never the one that names the others. */
const looksLikeVariant = (path) => {
  const parts = path.split("/");
  const file = parts[parts.length - 1] || "";
  const dir = parts[parts.length - 2] || "";
  return /^(video|audio|sub|subs|text|chunk|chunklist|level|variant|rendition|media)[_-]?\d*([_.-]|$)|^stream[_-]?\d+([_.-]|$)/i.test(file) || /(^|[_-])\d{3,4}p([_.-]|$)|\d{3,4}x\d{3,4}/i.test(file) || /^\d{3,4}p$|^(video|audio|variant|level|rendition)[_-]?\d*$/i.test(dir);
};

/**
 * The stream to hand to the app for listening: the video element's own file or a master HLS playlist first (the one
 * that names the renditions), then any other HLS playlist, then DASH, then a plain media file; the same frame as the
 * video first, then the most recent, within each. Subtitle files never; streams of the page before the last in-page
 * navigation (stale) last. opts.frameId is the frame the chosen video is in.
 */
export function rankStreams(streams, opts = {}) {
  const score = (s) => {
    if (s.kind === "file") return 99;
    let base;
    if (s.kind === "hls") {
      if (s.role === "master") base = 0;
      else if (s.role === "media") base = 3;
      else {
        let path = s.url;
        try {
          path = new URL(s.url).pathname;
        } catch {
          /* keep the address as it is */
        }
        base = looksLikeVariant(path) ? 2.5 : /(master|index|playlist|manifest)\.m3u8/i.test(path) ? 1 : 2;
      }
    } else if (s.kind === "media" && (s.via || []).includes("video")) base = -1; // the element's own address: surely the video
    else base = 3 + (STREAM_KIND_ORDER[s.kind] ?? 5);
    return base + (s.stale ? 20 : 0);
  };
  const sameFrame = (s) => (opts.frameId !== undefined && s.frameId === opts.frameId ? 0 : 1);
  return streams
    .filter((s) => s.kind !== "file" && !s.weak) // the pieces a script loaded (segments) are no stream
    .map((s, i) => ({ s, i }))
    .sort((a, b) => score(a.s) - score(b.s) || sameFrame(a.s) - sameFrame(b.s) || b.s.at - a.s.at || b.i - a.i)
    .map((x) => x.s);
}

/** "master", "media" or undefined for the first bytes of an HLS playlist (it can hide behind any name or type). */
export function hlsRoleOf(text) {
  const head = String(text || "").slice(0, 8192);
  if (!/^\s*#EXTM3U/.test(head)) return undefined;
  return /#EXT-X-STREAM-INF/.test(head) ? "master" : "media";
}

/** The headers a stream needs from the app: the ones the browser really sent, else the page that loaded it. */
export function headersFor(stream, frameUrl, userAgent) {
  if (stream.headers && Object.keys(stream.headers).length) return stream.headers;
  const out = {};
  try {
    const u = new URL(frameUrl);
    out.Referer = `${u.origin}/`;
    out.Origin = u.origin;
  } catch {
    /* no page address */
  }
  if (userAgent) out["User-Agent"] = userAgent;
  return out;
}

/** Name and version out of a user agent: "Firefox 158", "Edge 141", "Chrome 141". */
export function browserOf(ua) {
  // Edge and Opera also say "Chrome/..." in their user agent: they are looked for first
  for (const [token, name] of [["Firefox", "Firefox"], ["Edg", "Edge"], ["OPR", "Opera"], ["Chrome", "Chrome"]]) {
    const m = new RegExp(`${token}/(\\d+(?:\\.\\d+)?)`).exec(ua || "");
    if (m) return { name, version: m[1] };
  }
  return { name: "unknown", version: "" };
}

/** A stream as the report shows it. */
export function streamEntry(s) {
  return {
    kind: s.kind,
    ...(s.role ? { role: s.role } : {}),
    seenBy: s.via || [],
    frameId: s.frameId ?? null,
    ...(s.parentFrameId !== undefined ? { parentFrameId: s.parentFrameId } : {}),
    ...(s.type ? { contentType: s.type } : {}),
    ...(s.requestType ? { requestType: s.requestType } : {}),
    ...(s.weak ? { weak: true } : {}),
    ...(s.lang ? { lang: s.lang } : {}),
    url: urlLine(s.url),
    sentHeaders: Object.keys(s.headers || {}),
    secondsAgo: s.at ? Math.round((Date.now() - s.at) / 1000) : null,
  };
}
