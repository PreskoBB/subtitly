/**
 * A small video site for the tests of "from the sound" on a page a browser plays (the overlay's page reader,
 * src/overlay/page-reader.ts): one local web server that plays a short "film" in every way real pages do, plus the
 * pages that must end in a plain sentence instead of subtitles. It listens on a loopback address of its own
 * (127.42.42.1): the test run tells the app that this one address is "the internet" and that the site's three names
 * resolve to it (SUBTITLY_TEST_NET), so 127.0.0.1, localhost and the LAN stay refused exactly as for a real page.
 *
 *   /watch/hls-iframe   the player in an iframe of another site, HLS (fragmented MP4) through Media Source
 *   /watch/slow-iframe  as hls-iframe, but the player's page takes 20 s to answer
 *   /watch/slow-start   the player starts by itself after 20 s
 *   /watch/aes          HLS with AES-128 pieces
 *   /watch/dash         a DASH manifest
 *   /watch/mp4          a plain video file in a <video>
 *   /watch/blob         a Media Source ("blob:") player on the page itself
 *   /watch/click        nothing loads before a click on the player
 *   /watch/popup        the first click only opens a popup, the second starts the player
 *   /watch/ad           a short advert first, then the film
 *   /watch/multi        a trailer and another video next to the film
 *   /watch/token        the stream's address carries a token that runs out
 *   /watch/token-stale  the first address runs out half way through the download, the next visit's works
 *   /watch/referer      the stream is only given to the page's own player (Referer)
 *   /watch/drm          a protected video (the manifest says ContentProtection)
 *   /watch/drm-eme      a protected video whose player asks the browser for a key system
 *   /watch/live         a live playlist (no end)
 *   /watch/other        the page plays another video than the one the person watches (another length)
 *   /watch/novideo      a page without any video
 *   /watch/login        a sign-in page
 *   /watch/robot        a "not a robot" page (HTTP 403)
 *   /watch/fail         an error page (HTTP 500)
 *   /watch/hang         a page that never finishes
 *   /watch/nasty        asks for every permission, opens popups, starts a download, tries to leave
 *   /watch/first        its very first script reports whether the reader's guards were already in place
 *   /watch/to-lan, /watch/to-this-pc, /watch/to-rebind   redirects to the local network, to this PC, to a name that resolves to this PC
 * The film is a 90 s tone by default (media made with the app's own ffmpeg); a run can add real media (extra).
 */
import { spawn } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { createSocket } from "node:dgram";
import { extname, join, normalize, sep } from "node:path";

/** The site's own loopback address: the only address a test run treats as public. */
export const SITE_ADDRESS = "127.42.42.1";
export const SITE_HOST = "films.example.test";
export const EMBED_HOST = "player.example.test";
export const CDN_HOST = "cdn.example.test";
/** A name that looks public and resolves to this PC (DNS rebinding). */
export const REBIND_HOST = "rebind.example.test";
export const FILM_SEC = 90;
export const ADVERT_SEC = 8;
export const TRAILER_SEC = 30;
export const OTHER_SEC = 60;

export interface SoundSite {
  port: number;
  /** http://films.example.test:<port>/watch/<name> */
  page(name: string): string;
  /** The same page by the address itself, for a browser that cannot be told the names. */
  pageByAddress(name: string): string;
  /** What SUBTITLY_TEST_NET gets: the names and the one public address. */
  net(extraHosts?: Record<string, string>): string;
  /** Every request the site got: "<host> <path> <firefox|chrome|other> <time>" (chrome: the app's hidden page window). */
  hits: string[];
  /** Where the video is in a browser of that family right now, as its page reported it ("firefox", "chrome"). */
  playback(family: string): Playback | undefined;
  /** What the page in a browser of that family does with its video at its next report: pause, play, or jump. */
  command(family: string, what: { do?: "pause" | "play"; seek?: number }): void;
  /** Requests that reached a server on 127.0.0.1 standing in for "this PC" (must stay empty). */
  localHits: string[];
  localPort: number;
  /** /watch/series: which episode that one address plays now (1: the film, FILM_SEC; 2: another video, OTHER_SEC). */
  episode(n: 1 | 2): void;
  /** The connection is lost (true) or back (false): while lost, every request for media is cut off. */
  offline(lost: boolean): void;
  close(): Promise<void>;
}

/** What a page said about its video: the position and length in seconds, and when it said so (the page's clock, ms). */
export interface Playback {
  t: number;
  d: number;
  paused: boolean;
  at: number;
}

export interface SoundSiteOptions {
  /** Where the media is made (kept between runs when it is already there). */
  dir: string;
  ffmpeg: string;
  /** More media folders: "/tos" -> a folder with an HLS stream (media.m3u8) of a real film. */
  extra?: Record<string, string>;
  /** The film a page plays instead of the tone: { playlist: "/tos/media.m3u8", codecs: "avc1.64001e,mp4a.40.2", video: true }. */
  film?: { playlist: string; codecs: string; video?: boolean };
  /** A page title for the film pages (the person's browser shows it; the overlay parses it). */
  title?: string;
  /**
   * A slow site: every piece of a stream is held back this long before it is sent to a real browser (Firefox; the
   * app's own hidden window is not slowed). A player then has to buffer after a jump, as on a real site.
   */
  pieceDelayMs?: number;
}

function ff(ffmpeg: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = spawn(ffmpeg, ["-hide_banner", "-v", "error", "-y", ...args], { windowsHide: true, stdio: "ignore", cwd });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${args.join(" ")} ended ${code}`))));
  });
}

/** The site's media: made once per folder. Audio only (a tone): small, quick, and every browser plays it. */
async function makeMedia(dir: string, ffmpeg: string): Promise<void> {
  if (existsSync(join(dir, "ready"))) return;
  for (const d of ["hls", "aes", "dash", "live"]) await mkdir(join(dir, d), { recursive: true });
  const tone = (hz: number, sec: number): string[] => ["-f", "lavfi", "-i", `sine=frequency=${hz}:duration=${sec}`, "-c:a", "aac", "-b:a", "48k", "-ac", "1"];
  await Promise.all([
    ff(ffmpeg, [...tone(440, FILM_SEC), "-f", "hls", "-hls_time", "6", "-hls_list_size", "0", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "s%03d.m4s", "media.m3u8"], join(dir, "hls")),
    ff(ffmpeg, [...tone(440, FILM_SEC), "-f", "hls", "-hls_time", "6", "-hls_list_size", "0", "-hls_playlist_type", "vod", "-hls_segment_filename", "p%03d.ts", "media.m3u8"], join(dir, "aes")),
    ff(ffmpeg, [...tone(440, FILM_SEC), "-f", "dash", "-seg_duration", "6", "-use_template", "1", "-use_timeline", "1", "manifest.mpd"], join(dir, "dash")),
    ff(ffmpeg, [...tone(440, FILM_SEC), "-movflags", "+faststart", "film.mp4"], dir),
    ff(ffmpeg, [...tone(880, ADVERT_SEC), "-movflags", "+faststart", "advert.mp4"], dir),
    ff(ffmpeg, [...tone(660, TRAILER_SEC), "-movflags", "+faststart", "trailer.mp4"], dir),
    ff(ffmpeg, [...tone(550, OTHER_SEC), "-movflags", "+faststart", "other.mp4"], dir),
  ]);
  // AES-128: every piece of the plain TS playlist encrypted here (CBC, the piece's number as the IV), the key next to it
  const key = randomBytes(16);
  await writeFile(join(dir, "aes", "film.key"), key);
  const plain = await readFile(join(dir, "aes", "media.m3u8"), "utf8");
  let seq = 0;
  for (const line of plain.split(/\r?\n/)) {
    if (!/\.ts$/.test(line.trim())) continue;
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(seq), 8);
    const c = createCipheriv("aes-128-cbc", key, iv);
    await writeFile(join(dir, "aes", line.trim().replace(/\.ts$/, ".enc")), Buffer.concat([c.update(await readFile(join(dir, "aes", line.trim()))), c.final()]));
    seq += 1;
  }
  await writeFile(join(dir, "aes", "locked.m3u8"), plain.replace(/(#EXT-X-TARGETDURATION[^\n]*\n)/, `$1#EXT-X-KEY:METHOD=AES-128,URI="film.key"\n`).replace(/\.ts/g, ".enc"));
  // a master playlist, as players get it
  await writeFile(join(dir, "hls", "master.m3u8"), `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"\nmedia.m3u8\n`);
  // live: the same pieces, no end
  await writeFile(join(dir, "live", "live.m3u8"), (await readFile(join(dir, "hls", "media.m3u8"), "utf8")).replace(/#EXT-X-PLAYLIST-TYPE:VOD\r?\n/, "").replace(/#EXT-X-ENDLIST\s*/, "").replace(/(s\d+\.m4s)/g, "../hls/$1").replace(/URI="init\.mp4"/, `URI="../hls/init.mp4"`));
  // protected: the DASH manifest with a ContentProtection element in its audio set
  await writeFile(join(dir, "dash", "protected.mpd"), (await readFile(join(dir, "dash", "manifest.mpd"), "utf8")).replace(/(<AdaptationSet\b[^>]*>)/, `$1<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>`));
  await writeFile(join(dir, "ready"), new Date().toISOString());
}

const TYPES: Record<string, string> = { ".m3u8": "application/vnd.apple.mpegurl", ".mpd": "application/dash+xml", ".mp4": "video/mp4", ".m4s": "video/iso.segment", ".ts": "video/mp2t", ".enc": "application/octet-stream", ".key": "application/octet-stream", ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

/** The site's own little player: what a real player does, in as few lines as it takes (Media Source, pieces fetched by script). */
const PLAYER_JS = `
const q = new URLSearchParams(location.search);
const el = document.querySelector("video, audio");
const state = { started: false };
async function text(url, init) { const r = await fetch(url, init); if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); }
async function bytes(url, init) { const r = await fetch(url, init); if (!r.ok) throw new Error("HTTP " + r.status); return new Uint8Array(await r.arrayBuffer()); }
function appendTo(sb, data) { return new Promise((res, rej) => { sb.addEventListener("updateend", res, { once: true }); sb.addEventListener("error", rej, { once: true }); sb.appendBuffer(data); }); }
// HLS with fragmented MP4 pieces through Media Source: the playlist and every piece are fetched by script
async function playHls(url, codecs, video) {
  let list = await text(url);
  let base = new URL(url, location.href);
  const variant = /#EXT-X-STREAM-INF[^\\n]*\\n([^#\\n]+)/.exec(list);
  if (variant) { base = new URL(variant[1].trim(), base); list = await text(base.href); }
  const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(list);
  const pieces = list.split(/\\r?\\n/).filter((l) => l.trim() && !l.startsWith("#")).map((l) => new URL(l.trim(), base).href);
  const total = [...list.matchAll(/#EXTINF:([\\d.]+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  await playPieces(init ? new URL(init[1], base).href : "", pieces, total, codecs, video);
}
// DASH (a template with a timeline, as ffmpeg writes it)
async function playDash(url) {
  const mpd = await text(url);
  const base = new URL(url, location.href);
  const tpl = /<SegmentTemplate\\b[^>]*>/.exec(mpd)[0];
  const attr = (n) => new RegExp(n + '="([^"]*)"').exec(tpl)[1];
  const id = /<Representation\\b[^>]*id="([^"]*)"/.exec(mpd)[1];
  const fill = (s, n) => s.replace(/\\$RepresentationID\\$/g, id).replace(/\\$Number(?:%0(\\d+)d)?\\$/g, (_m, w) => String(n).padStart(Number(w || 0), "0"));
  let count = 0;
  for (const m of mpd.matchAll(/<S\\b[^>]*?(?:r="(\\d+)")?[^>]*\\/>/g)) count += 1 + Number(m[1] || 0);
  const start = Number(/startNumber="(\\d+)"/.exec(tpl)?.[1] || 1);
  const pieces = Array.from({ length: count }, (_v, i) => new URL(fill(attr("media"), start + i), base).href);
  const dur = /mediaPresentationDuration="PT(?:(\\d+)M)?([\\d.]+)S"/.exec(mpd);
  await playPieces(new URL(fill(attr("initialization"), 0), base).href, pieces, dur ? Number(dur[1] || 0) * 60 + Number(dur[2]) : 0, "mp4a.40.2", false);
}
async function playPieces(initUrl, pieces, total, codecs, video) {
  const ms = new MediaSource();
  el.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener("sourceopen", r, { once: true }));
  const sb = ms.addSourceBuffer((video ? "video/mp4" : "audio/mp4") + '; codecs="' + codecs + '"');
  if (total > 0) ms.duration = total;
  if (initUrl) await appendTo(sb, await bytes(initUrl));
  el.play().catch(() => {});
  for (let i = 0; i < pieces.length; i++) {
    // a few pieces ahead of the playhead, like a player's buffer
    while (sb.buffered.length && sb.buffered.end(sb.buffered.length - 1) - el.currentTime > 40) await new Promise((r) => setTimeout(r, 500));
    await appendTo(sb, await bytes(pieces[i]));
    if (i === 0) el.play().catch(() => {});
  }
  if (ms.readyState === "open") ms.endOfStream();
}
window.sitePlayer = { playHls, playDash, text, bytes, state };
// where the video is, told to the site four times a second (a test run reads it there to know what a browser really
// plays); the answer may carry what the test run wants done next: pause, play, or a jump to a second of the video
if (el) setInterval(async () => {
  try {
    const r = await fetch("/beacon", { method: "POST", body: JSON.stringify({ t: el.currentTime, d: Number.isFinite(el.duration) ? el.duration : 0, paused: el.paused, at: Date.now() }) });
    const c = r.status === 200 ? await r.json() : null;
    if (c && c.do === "pause") el.pause();
    if (c && c.do === "play") el.play().catch(() => {});
    if (c && typeof c.seek === "number") el.currentTime = c.seek;
  } catch {}
}, 250);
`;

const page = (title: string, body: string, script = ""): string => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;height:100%;background:#111;color:#ddd;font:16px system-ui}#stage{position:relative;width:100%;height:100%}video,audio,iframe{width:100%;height:100%;border:0;background:#000}#play{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:48px;cursor:pointer;background:rgba(0,0,0,.4)}</style>
</head><body><div id="stage">${body}</div><script src="/player.js"></script><script>${script}</script></body></html>`;

export async function startSoundSite(o: SoundSiteOptions): Promise<SoundSite> {
  await mkdir(o.dir, { recursive: true });
  await makeMedia(o.dir, o.ffmpeg);
  const hits: string[] = [];
  const localHits: string[] = [];
  let localUdpPort = 0;
  const playback = new Map<string, Playback>();
  const commands = new Map<string, { do?: "pause" | "play"; seek?: number }>();
  let port = 0;
  let tokens = 0;
  const title = o.title ?? "A Test Film (2020)";
  // a page asked for by the site's address (a browser that was not told the names) names everything by the address too
  let byAddress = false;
  const siteHost = (): string => (byAddress ? SITE_ADDRESS : SITE_HOST);
  const embedHost = (): string => (byAddress ? SITE_ADDRESS : EMBED_HOST);
  const cdn = (path: string): string => `http://${byAddress ? SITE_ADDRESS : CDN_HOST}:${port}${path}`;
  const state: { episode: 1 | 2; lost: boolean } = { episode: 1, lost: false };
  const film = { path: o.film?.playlist ?? "/media/hls/master.m3u8", codecs: o.film?.codecs ?? "mp4a.40.2", video: !!o.film?.video };
  const playFilm = (url = cdn(film.path)): string => `sitePlayer.playHls(${JSON.stringify(url)}, ${JSON.stringify(film.codecs)}, ${film.video});`;
  const mediaLoud = film.video ? `<video id="v" playsinline></video>` : `<audio id="v"></audio>`;

  const pages: Record<string, () => { status?: number; headers?: Record<string, string>; body: string }> = {
    // the player sits in an iframe of another site and loads the stream from a third one
    "hls-iframe": () => ({ body: page(title, `<iframe src="http://${embedHost()}:${port}/embed/hls" allow="autoplay"></iframe>`) }),
    // the same, from a player that takes 20 s to answer (a slow embed host, a busy PC)
    "slow-iframe": () => ({ body: page(title, `<iframe src="http://${embedHost()}:${port}/embed/slow" allow="autoplay"></iframe>`) }),
    // the player is there at once and starts 20 s later by itself (a countdown, a chain of scripts)
    "slow-start": () => ({ body: page(title, mediaLoud, `setTimeout(() => { ${playFilm()} }, 20000);`) }),
    aes: () => ({ body: page(title, mediaLoud, `sitePlayer.text(${JSON.stringify(cdn("/media/aes/locked.m3u8"))}).catch(() => {});`) }),
    dash: () => ({ body: page(title, `<audio id="v"></audio>`, `sitePlayer.playDash(${JSON.stringify(cdn("/media/dash/manifest.mpd"))});`) }),
    mp4: () => ({ body: page(title, `<video id="v" src="${cdn("/media/film.mp4")}" autoplay playsinline></video>`) }),
    blob: () => ({ body: page(title, mediaLoud, playFilm()) }),
    click: () => ({ body: page(title, `${mediaLoud}<div id="play">&#9654;</div>`, `document.getElementById("play").addEventListener("click", (e) => { e.currentTarget.remove(); ${playFilm()} });`) }),
    popup: () => ({ body: page(title, `${mediaLoud}<div id="play">&#9654;</div>`, `let n = 0; document.getElementById("play").addEventListener("click", (e) => { n += 1; if (n === 1) { window.open("http://${siteHost()}:${port}/watch/novideo", "_blank"); return; } e.currentTarget.remove(); ${playFilm()} });`) }),
    ad: () => ({ body: page(title, `<video id="v" src="${cdn("/media/advert.mp4")}" autoplay playsinline></video>`, `document.getElementById("v").addEventListener("ended", () => { ${playFilm()} }, { once: true });`) }),
    multi: () => ({ body: page(title, `<video src="${cdn("/media/trailer.mp4")}" autoplay muted playsinline style="height:30%"></video><video src="${cdn("/media/other.mp4")}" autoplay muted playsinline style="height:30%"></video><audio id="v"></audio>`, `setTimeout(() => { ${playFilm()} }, 1500);`) }),
    token: () => ({ body: page(title, mediaLoud, playFilm(cdn(`/token/${Date.now() + 60_000}/media.m3u8`))) }),
    "token-stale": () => {
      tokens += 1;
      // the first address handed out runs out half way (its later pieces are refused, as when a token ends during a
      // long download); the address of the next visit works to the end
      return { body: page(title, mediaLoud, playFilm(cdn(`/token/${tokens === 1 ? "short" : Date.now() + 60_000}/media.m3u8`))) };
    },
    referer: () => ({ body: page(title, mediaLoud, playFilm(cdn("/guarded/media.m3u8"))) }),
    drm: () => ({ body: page(title, `<video id="v" playsinline></video>`, `try { navigator.requestMediaKeySystemAccess("org.w3.clearkey", [{ initDataTypes: ["cenc"], audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }] }]).catch(() => {}); } catch {} sitePlayer.text(${JSON.stringify(cdn("/media/dash/protected.mpd"))}).catch(() => {});`) }),
    live: () => ({ body: page(`${title} LIVE`, mediaLoud, `setInterval(() => sitePlayer.text(${JSON.stringify(cdn("/media/live/live.m3u8"))}).catch(() => {}), 2000); sitePlayer.text(${JSON.stringify(cdn("/media/live/live.m3u8"))}).catch(() => {});`) }),
    other: () => ({ body: page(title, `<video id="v" src="${cdn("/media/other.mp4")}" autoplay playsinline></video>`) }),
    // a series that changes the episode without changing the address (the site's handle says which one plays)
    series: () => ({ body: page(title, `<video id="v" src="${cdn(state.episode === 2 ? "/media/other.mp4" : "/media/film.mp4")}" autoplay playsinline></video>`) }),
    novideo: () => ({ body: page(title, `<p>No video here.</p>`) }),
    // a protected video on a page where the player asks the browser for a key system: what the page hook announces then
    // (a key system can only be asked for on an https page, which this test site is not, so the page says it itself)
    "drm-eme": () => ({ body: page(title, `<video id="v" playsinline></video>`, `window.postMessage({ source: "subtitly-hook", kind: "eme", how: "eme", keySystem: "com.example.drm" }, "*");`) }),
    login: () => ({ body: page("Sign in", `<form><input type="email" name="u"><input type="password" name="p"><button>Sign in</button></form>`) }),
    robot: () => ({ status: 403, body: page("Just a moment", `<p>Checking that you are not a robot.</p><iframe src="/captcha/frame" style="height:120px"></iframe>`) }),
    fail: () => ({ status: 500, body: "<h1>500</h1>" }),
    nasty: () => ({
      body: page(
        title,
        `${mediaLoud}<a id="dl" href="/download/file.bin" download>file</a>`,
        `const attempt = (f) => { try { const p = f(); if (p && p.catch) p.catch(() => {}); } catch {} };
         attempt(() => navigator.geolocation.getCurrentPosition(() => {}, () => {}));
         attempt(() => Notification.requestPermission());
         attempt(() => navigator.mediaDevices.getUserMedia({ audio: true, video: true }));
         attempt(() => document.documentElement.requestFullscreen());
         attempt(() => window.open("http://${siteHost()}:${port}/watch/novideo"));
         attempt(() => document.getElementById("dl").click());
         attempt(() => alert("hello"));
         attempt(() => confirm("sure?"));
         attempt(() => window.print());
         attempt(() => window.showOpenFilePicker && window.showOpenFilePicker());
         attempt(() => { const i = document.createElement("input"); i.type = "file"; document.body.appendChild(i); i.click(); });
         attempt(() => { location.href = "mailto:someone@example.test"; });
         window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "stay"; });
         attempt(() => fetch("http://127.0.0.1:${localPort}/from-page"));
         attempt(() => fetch("http://localhost:${localPort}/from-page"));
         attempt(() => fetch("http://${REBIND_HOST}:${localPort}/from-page"));
         attempt(() => { new Image().src = "http://192.168.1.1/x.png"; });
         attempt(() => new WebSocket("ws://127.0.0.1:${localPort}/ws"));
         // WebRTC has its own sockets, which a browser may open past any proxy: a STUN server on this PC, then this PC
         // and the LAN as the other side of a call (UDP and TCP)
         attempt(async () => {
           const a = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${localUdpPort}" }] });
           const b = new RTCPeerConnection();
           a.createDataChannel("x");
           await a.setLocalDescription(await a.createOffer());
           await b.setRemoteDescription(a.localDescription);
           await b.setLocalDescription(await b.createAnswer());
           await a.setRemoteDescription(b.localDescription);
           for (const c of ["candidate:1 1 udp 2122260223 127.0.0.1 ${localUdpPort} typ host generation 0", "candidate:2 1 tcp 1518280447 127.0.0.1 ${localPort} typ host tcptype passive generation 0"])
             await a.addIceCandidate({ candidate: c, sdpMid: "0", sdpMLineIndex: 0 }).catch(() => {});
           fetch("/tried/webrtc");
         });
         document.title = "guards:" + (window.__subtitlyGuards ? "on" : "off") + " hook:" + (window.__subtitlyHook ? "on" : "off");
         ${playFilm()}`,
      ),
    }),
  };

  const serveFile = async (res: ServerResponse, req: IncomingMessage, file: string): Promise<void> => {
    if (o.pieceDelayMs && /\.(m4s|ts)$/.test(file) && /Firefox\//.test(String(req.headers["user-agent"]))) await new Promise((r) => setTimeout(r, o.pieceDelayMs));
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      res.writeHead(404).end("missing");
      return;
    }
    const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const common = { "content-type": type, "accept-ranges": "bytes", "access-control-allow-origin": "*", "cache-control": "no-store" };
    if (range) {
      const a = Number(range[1]);
      const b = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      res.writeHead(206, { ...common, "content-range": `bytes ${a}-${b}/${body.length}`, "content-length": b - a + 1 }).end(body.subarray(a, b + 1));
    } else res.writeHead(200, { ...common, "content-length": body.length }).end(body);
  };
  const inside = (root: string, rel: string): string | undefined => {
    const file = normalize(join(root, rel));
    return file.startsWith(normalize(root) + sep) ? file : undefined;
  };

  const server: Server = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x"}`);
    const path = decodeURIComponent(url.pathname);
    if (path === "/beacon") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d.length < 2000 ? d : ""));
      req.on("end", () => {
        const family = /Firefox\//.test(String(req.headers["user-agent"])) ? "firefox" : "chrome";
        try {
          const v = JSON.parse(body) as Playback;
          if (Number.isFinite(v.t) && Number.isFinite(v.at)) playback.set(family, { t: v.t, d: Number(v.d) || 0, paused: !!v.paused, at: v.at });
        } catch {
          /* not a report */
        }
        const todo = commands.get(family);
        commands.delete(family);
        if (todo) res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }).end(JSON.stringify(todo));
        else res.writeHead(204, { "access-control-allow-origin": "*" }).end();
      });
      return;
    }
    hits.push(`${host} ${path} ${/firefox/i.test(req.headers["user-agent"] ?? "") ? "firefox" : /chrome/i.test(req.headers["user-agent"] ?? "") ? "chrome" : "other"} ${new Date().toISOString().slice(11, 23)}`);
    byAddress = host === SITE_ADDRESS;
    if (req.method === "OPTIONS") return void res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }).end();
    if (path === "/player.js") return void res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(PLAYER_JS);
    if (path === "/embed/slow") {
      const body = page("player", mediaLoud, playFilm());
      return void setTimeout(() => res.writeHead(200, { "content-type": TYPES[".html"] }).end(body), 20_000);
    }
    if (path === "/embed/hls") return void res.writeHead(200, { "content-type": TYPES[".html"] }).end(page("player", mediaLoud, playFilm()));
    if (path === "/captcha/frame") return void res.writeHead(200, { "content-type": TYPES[".html"] }).end("<p>captcha</p>");
    if (path === "/download/file.bin") return void res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="file.bin"' }).end(Buffer.alloc(2048));
    if (path === "/watch/hang") {
      res.writeHead(200, { "content-type": TYPES[".html"] });
      res.write("<!doctype html><title>slow</title><p>loading");
      return; // never finished
    }
    // a page whose very first script says whether the reader's guards and page hook were already there (the answer is
    // in the address of a picture it asks for: /probe/guards-on-hook-on)
    if (path === "/watch/first") return void res.writeHead(200, { "content-type": TYPES[".html"] }).end(`<!doctype html><html><head><script>new Image().src = "/probe/guards-" + (window.__subtitlyGuards ? "on" : "off") + "-hook-" + (window.__subtitlyHook ? "on" : "off") + "-print-" + (String(window.print).includes("native") ? "native" : "off");</script><title>first</title></head><body><p>first</p></body></html>`);
    if (path.startsWith("/probe/")) return void res.writeHead(204).end();
    if (path === "/watch/to-lan") return void res.writeHead(302, { location: "http://192.168.1.50/watch" }).end();
    if (path === "/watch/to-this-pc") return void res.writeHead(302, { location: `http://127.0.0.1:${localPort}/secret` }).end();
    if (path === "/watch/to-rebind") return void res.writeHead(302, { location: `http://${REBIND_HOST}:${localPort}/secret` }).end();
    const watch = /^\/watch\/([\w-]+)$/.exec(path);
    if (watch) {
      const make = pages[watch[1] as string];
      if (!make) return void res.writeHead(404).end("no such page");
      const p = make();
      return void res.writeHead(p.status ?? 200, { "content-type": TYPES[".html"], "cache-control": "no-store", ...(p.headers ?? {}) }).end(p.body);
    }
    // a stream whose address carries a token: useless once its time has passed
    const token = /^\/token\/(\w+)\/(.+)$/.exec(path);
    if (token) {
      const until = Number(token[1]);
      const short = token[1] === "short" && !/s01\d\.m4s$/.test(token[2] as string);
      if (!short && !(until > Date.now())) return void res.writeHead(403, { "access-control-allow-origin": "*" }).end("expired");
      const file = inside(join(o.dir, "hls"), token[2] as string);
      return void (file ? serveFile(res, req, file) : res.writeHead(404).end());
    }
    // a stream that is only given to the page's own player
    const guarded = /^\/guarded\/(.+)$/.exec(path);
    if (guarded) {
      if (!new RegExp(`^http://(${SITE_HOST.replaceAll(".", "\\.")}|${SITE_ADDRESS.replaceAll(".", "\\.")}):${port}/`).test(String(req.headers.referer ?? ""))) return void res.writeHead(403, { "access-control-allow-origin": "*" }).end("no");
      const file = inside(join(o.dir, "hls"), guarded[1] as string);
      return void (file ? serveFile(res, req, file) : res.writeHead(404).end());
    }
    if (state.lost && (path.startsWith("/media/") || Object.keys(o.extra ?? {}).some((p) => path.startsWith(`${p}/`)))) return void req.socket.destroy();
    if (path.startsWith("/media/")) {
      const file = inside(o.dir, path.slice("/media/".length));
      return void (file ? serveFile(res, req, file) : res.writeHead(404).end());
    }
    for (const [prefix, root] of Object.entries(o.extra ?? {})) {
      if (!path.startsWith(`${prefix}/`)) continue;
      const file = inside(root, path.slice(prefix.length + 1));
      return void (file ? serveFile(res, req, file) : res.writeHead(404).end());
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, SITE_ADDRESS, () => resolve());
  });
  port = (server.address() as { port: number }).port;

  // "this PC": a server on 127.0.0.1 that no page may ever reach
  const local: Server = createServer((req, res) => {
    localHits.push(`${req.headers.host ?? ""} ${req.url ?? ""}`);
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end("secret of this PC");
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
  const localPort = (local.address() as { port: number }).port;
  // any connection at all counts, also one that never sends a request (WebRTC over TCP), and any UDP packet (WebRTC's usual way)
  local.on("connection", () => localHits.push("tcp"));
  const localUdp = createSocket("udp4");
  localUdp.on("message", () => localHits.push("udp"));
  await new Promise<void>((resolve) => localUdp.bind(0, "127.0.0.1", () => resolve()));
  localUdpPort = localUdp.address().port;

  return {
    port,
    localPort,
    hits,
    episode: (n) => void (state.episode = n),
    offline: (lost) => void (state.lost = lost),
    localHits,
    playback: (family) => playback.get(family),
    command: (family, what) => void commands.set(family, what),
    page: (name) => `http://${SITE_HOST}:${port}/watch/${name}`,
    pageByAddress: (name) => `http://${SITE_ADDRESS}:${port}/watch/${name}`,
    net: (extraHosts = {}) => JSON.stringify({ hosts: { [SITE_HOST]: SITE_ADDRESS, [EMBED_HOST]: SITE_ADDRESS, [CDN_HOST]: SITE_ADDRESS, [REBIND_HOST]: "127.0.0.1", ...extraHosts }, public: [SITE_ADDRESS] }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        local.closeAllConnections();
        localUdp.close();
        server.close(() => local.close(() => resolve()));
      }),
  };
}

/** How many pieces a folder's stream has (a check that the media was made). */
export async function mediaFiles(dir: string): Promise<number> {
  return (await readdir(dir)).length;
}
