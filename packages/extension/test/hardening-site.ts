/**
 * Pages built the hard ways real sites build them, for the "any site" tests (three local origins, no network, the videos
 * are drawn by ffmpeg: a test picture, no film):
 *   /csp.html         a strict Content-Security-Policy (no inline style or script, nothing from other sites)
 *   /nested.html      the player two cross-origin iframes deep (top -> localhost -> 127.0.0.2)
 *   /shadow.html      the <video> inside a CLOSED shadow root of a web component
 *   /swap.html        a single-page site: window.next() writes a new address and plays another video in the same element
 *   /fullscreen.html  buttons that put the player's box, the <video> itself, or (in /fsframe.html) a player inside an
 *                     iframe into fullscreen
 *   /drm.html         a player that asks the browser for a DRM key system (Clear Key) and sets media keys on the video
 *   /multi.html       two videos with their own tracks
 * Every video has an English <track> whose lines say "Line <n> at <t> s".
 */
import { createReadStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { join } from "node:path";
import { type Cue, writeVtt } from "@subtitly/core";
import { makeOnce } from "./test-media.js";

export interface HardeningSite {
  top: string;
  mid: string;
  deep: string;
  stop(): Promise<void>;
}

export const lineAt = (sec: number): string => `Line ${Math.floor(sec / 2) + 1} at ${Math.floor(sec / 2) * 2} s`;
const cues = (durSec: number, lang = "en"): Cue[] =>
  Array.from({ length: Math.floor(durSec / 2) }, (_, i) => ({ id: i + 1, start: i * 2000, end: i * 2000 + 1800, text: lang === "bg" ? `Ред ${i + 1} на ${i * 2} с` : `Line ${i + 1} at ${i * 2} s` }));

/** Two test videos (VP9 in WebM, no sound): 40 s and 24 s, made once into `dir`. */
export async function testVideos(dir: string): Promise<{ a: string; b: string }> {
  await mkdir(dir, { recursive: true });
  const make = (file: string, sec: number, pattern: string): string =>
    makeOnce(file, ["-f", "lavfi", "-i", `${pattern}=size=640x360:rate=25`, "-t", String(sec), "-an", "-c:v", "libvpx-vp9", "-b:v", "250k", "-deadline", "realtime", "-cpu-used", "8"], "webm");
  return { a: make(join(dir, "test-a-40s.webm"), 40, "testsrc2"), b: make(join(dir, "test-b-24s.webm"), 24, "smptebars") };
}

function listen(server: Server, host: string): Promise<number> {
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as { port: number }).port)));
}

export async function startHardeningSite(videos: { a: string; b: string }): Promise<HardeningSite> {
  const servers: Server[] = [];
  const sendFile = (file: string, type: string, req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, extra: Record<string, string> = {}): void => {
    void stat(file).then((st) => {
      const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
      const start = range?.[1] ? Number(range[1]) : 0;
      const end = range?.[2] ? Number(range[2]) : st.size - 1;
      res.writeHead(range ? 206 : 200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": end - start + 1, ...(range ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}), ...extra });
      createReadStream(file, { start, end }).pipe(res);
    });
  };
  const common = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: string): boolean => {
    const cors = { "Access-Control-Allow-Origin": "*" };
    if (url === "/a.webm") return sendFile(videos.a, "video/webm", req, res, cors), true;
    if (url === "/b.webm") return sendFile(videos.b, "video/webm", req, res, cors), true;
    if (url === "/a.en.vtt") return void res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", ...cors }).end(writeVtt(cues(40))), true;
    if (url === "/b.en.vtt") return void res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", ...cors }).end(writeVtt(cues(24))), true;
    if (url === "/a.bg.vtt") return void res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8", ...cors }).end(writeVtt(cues(40, "bg"))), true;
    return false;
  };
  const video = (origin: string, extra = "", id = "v"): string => `<video id="${id}" src="${origin}/a.webm" width="640" height="360" muted playsinline crossorigin="anonymous" ${extra}><track kind="subtitles" srclang="en" label="English" src="${origin}/a.en.vtt"></video>`;
  const html = (res: import("node:http").ServerResponse, body: string, headers: Record<string, string> = {}): void => void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers }).end(body);

  // the third origin: the deepest player of /nested.html and the player of /fsframe.html
  let deep = "";
  const deepServer = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0] as string;
    if (common(req, res, url)) return;
    if (url === "/player.html") return html(res, `<!doctype html><meta charset="utf-8"><title>player</title><body style="margin:0;background:#000">${video(deep)}</body>`);
    if (url === "/fsplayer.html") return html(res, `<!doctype html><meta charset="utf-8"><title>player</title><body style="margin:0;background:#000"><div id="box" style="width:640px;height:360px">${video(deep)}</div><button id="fs" style="position:absolute;left:4px;top:4px">full</button><script src="/fsplayer.js"></script></body>`);
    if (url === "/fsplayer.js") return void res.writeHead(200, { "Content-Type": "text/javascript" }).end("document.getElementById('fs').onclick = () => document.getElementById('box').requestFullscreen();");
    res.writeHead(404).end();
  });
  servers.push(deepServer);
  deep = `http://127.0.0.2:${await listen(deepServer, "127.0.0.2")}`;

  let mid = "";
  const midServer = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0] as string;
    if (common(req, res, url)) return;
    if (url === "/frame.html") return html(res, `<!doctype html><meta charset="utf-8"><title>frame</title><body style="margin:0"><iframe src="${deep}/player.html" width="660" height="380" style="border:0" allow="autoplay; fullscreen"></iframe></body>`);
    res.writeHead(404).end();
  });
  servers.push(midServer);
  mid = `http://localhost:${await listen(midServer, "127.0.0.1")}`;

  let top = "";
  const topServer = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0] as string;
    if (common(req, res, url)) return;
    const page = (title: string, body: string, headers: Record<string, string> = {}): void => html(res, `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0;background:#111;color:#eee">${body}</body>`, headers);
    if (url === "/csp.html")
      return page("Strict page", `${video(top)}<script src="/csp.js"></script>`, { "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; media-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; require-trusted-types-for 'script'" });
    if (url === "/csp.js") return void res.writeHead(200, { "Content-Type": "text/javascript" }).end("document.getElementById('v').play().catch(() => {});");
    if (url === "/nested.html") return page("Nested player", `<iframe src="${mid}/frame.html" width="680" height="400" style="border:0" allow="autoplay; fullscreen"></iframe>`);
    if (url === "/shadow.html")
      return page(
        "Closed component",
        // the player's own wrapper inside the shadow root goes fullscreen (as archive.org's player does): #fswrap
        `<my-player id="p"></my-player><button id="fswrap">full</button><script>customElements.define('my-player', class extends HTMLElement { constructor() { super(); const r = this.attachShadow({ mode: 'closed' }); r.innerHTML = '<div id="wrap" style="width:640px;height:360px">' + ${JSON.stringify(video(top))} + '</div>'; this.v = () => r.getElementById('v'); this.w = () => r.getElementById('wrap'); } }); window.player = () => document.getElementById('p').v(); document.getElementById('fswrap').onclick = () => document.getElementById('p').w().requestFullscreen();</script>`,
      );
    if (url === "/swap.html" || url.startsWith("/swap/"))
      return page("Episode one", `${video(top)}<script>window.next = () => { history.pushState({}, '', '/swap/episode-two'); document.title = 'Episode two'; const v = document.getElementById('v'); v.src = '/b.webm'; v.querySelector('track').src = '/b.en.vtt'; v.play().catch(() => {}); };</script>`);
    if (url === "/fullscreen.html")
      return page("Fullscreen", `<div id="box" style="width:640px;height:360px;position:relative">${video(top)}</div><button id="fsbox">box</button><button id="fsvideo">video</button><script>document.getElementById('fsbox').onclick = () => document.getElementById('box').requestFullscreen(); document.getElementById('fsvideo').onclick = () => document.getElementById('v').requestFullscreen();</script>`);
    if (url === "/fsframe.html") return page("Fullscreen frame", `<iframe id="f" src="${deep}/fsplayer.html" width="660" height="380" style="border:0" allow="autoplay; fullscreen"></iframe>`);
    if (url === "/drm.html")
      return page(
        "Protected film",
        `<video id="v" src="${top}/a.webm" width="640" height="360" muted playsinline></video><script>navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{ initDataTypes: ['webm'], videoCapabilities: [{ contentType: 'video/webm; codecs="vp9"' }] }]).then((a) => a.createMediaKeys()).then((k) => document.getElementById('v').setMediaKeys(k)).then(() => (window.drmReady = true), (e) => (window.drmReady = String(e)));</script>`,
      );
    // an advert plays in its own <video> (short, no subtitles, on screen) while the film's player waits hidden (BUG-206)
    if (url === "/advert.html")
      return page("Talk with an advert first", `<video id="ad" src="${top}/b.webm" width="640" height="360" muted autoplay playsinline></video><div style="display:none">${video(top, "", "main")}</div>`);
    if (url === "/multi.html")
      return page("Two videos", `${video(top, "", "v1")}<video id="v2" src="${top}/b.webm" width="480" height="270" muted playsinline crossorigin="anonymous"><track kind="subtitles" srclang="en" label="English" src="${top}/b.en.vtt"></video>`);
    res.writeHead(404).end();
  });
  servers.push(topServer);
  top = `http://127.0.0.1:${await listen(topServer, "127.0.0.1")}`;

  return {
    top,
    mid,
    deep,
    stop: () => Promise.all(servers.map((s) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r()))))).then(() => undefined),
  };
}
