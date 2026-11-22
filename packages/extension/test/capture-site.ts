/**
 * A test site shaped like the page that broke for the owner (a streaming site, a player in a cross-origin iframe, a stream on a
 * third domain): three local origins, no network.
 *
 *   top     http://127.0.0.1:P1   /watch/tv/62560/2/8       tab title "Mr. Robot S2:E8 - StreamSite", an iframe with the player
 *   player  http://localhost:P2   /player.html              a <video> fed by a MediaSource (a blob: address, as hls.js does),
 *                                                           the player's own text ("Mr. Robot", "S2 E8"), page subtitle tracks
 *   cdn     http://127.0.0.2:P3   /hls/<uuid>/master.m3u8   the master playlist, served as image/jpeg, with a token in the query;
 *                                                           /hls/<uuid>/720p/playlist.jpg the media playlist, also as an image;
 *                                                           /sub/bg.srt and /sub/en.srt subtitle files with NO CORS headers
 *
 * The page's scripts request the playlists the way hls.js does (XHR and fetch). The stream's domain lets the page read them; the
 * domain of the subtitle files does not (no CORS headers), so the page cannot read its own subtitle tracks: only the extension can.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { type Cue, writeSrt, writeVtt } from "@subtitly/core";
import { BG_WORDS, EN_WORDS, speechCues } from "./episodes.js";

export interface CaptureSite {
  top: string;
  player: string;
  cdn: string;
  /** The address of the page with the player (what the tab shows). */
  watch: string;
  /** Paths served by the top origin, for the other tests. */
  paths: { episode: string; finale: string; special: string; plain: string; direct: string; noext: string; noextAb: string; flood: string; spa: string; frames: string };
  // The "lab" pages (noext, noextAb, flood, spa) are the ways other streaming sites hide their stream. Each has the
  // player in the top frame, the title "Mr. Robot S3:E<n> - StreamSite" (its own episode) and no <track> elements:
  //   noext    a playlist at /stream/m3u8?d=..&h=.. (no extension), served as text/plain, read as text (one real server)
  //   noextAb  the same, read as an arraybuffer (Shaka-style players)
  //   flood     a master playlist, then 150 segments of video/mp4 and video/mp2t type loaded by script
  //   frames    four iframes that inherit their origin (data:, blob:, srcdoc, about:blank), each with a <video>, and a <video> in an open shadow root
  //   spa       a master playlist, then history.replaceState / pushState while the page is still loading (a hanging
  //             image), as single-page sites do in its first seconds
  // and ?captions=json on any of them: the subtitle files come from a JSON list an API answers, not from <track> elements.
  /** Requests the cdn received (path only): proves the stream was really asked for. */
  cdnRequests: string[];
  stop(): Promise<void>;
}

export const UUID = "61f3e1b6-b90c-4832-8507-b1539f18fa8d";
export const TOKEN_VALUE = "SECRETTOKEN-9f8e7d6c";

const bg = (tag: string): Cue[] => Array.from({ length: 30 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `${tag} Здравей, Елиът, къде беше цяла нощ? ${i}` }));
const en = (tag: string): Cue[] => Array.from({ length: 30 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `${tag} English line number ${i}` }));

function listen(server: Server, host = "0.0.0.0"): Promise<number> {
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as { port: number }).port)));
}

export async function startCaptureSite(clip?: string): Promise<CaptureSite> {
  const cdnRequests: string[] = [];
  const master = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=2628000,RESOLUTION=1280x720,NAME="720p"\n720p/playlist.jpg\n`;
  const media = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nplaylist_000.jpg\n#EXTINF:6.0,\nplaylist_001.png\n#EXT-X-ENDLIST\n`;

  // the stream and the subtitle files: a third domain, answering without CORS headers
  const cdnServer = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0] as string;
    cdnRequests.push(url);
    const send = (body: string, type: string, cors = false): void => void res.writeHead(200, { "Content-Type": type, ...(cors ? { "Access-Control-Allow-Origin": "*" } : {}) }).end(body);
    // the stream's own domain lets the player read its playlists (as real players' CDNs do); the subtitle files' domain does not
    if (url === `/hls/${UUID}/master.m3u8`) return send(master, "image/jpeg", true);
    if (url === `/hls/${UUID}/720p/playlist.jpg`) return send(media, "image/jpeg", true);
    // No-extension: the playlist's address has no extension and the answer no playlist type; the player's own domain lets the page read it
    if (url === "/stream/m3u8") {
      const d = new URL(req.url || "/", "http://x").searchParams.get("d") || "";
      if (d.startsWith("master")) return send(`#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=2628000,RESOLUTION=1280x720
/stream/m3u8?d=variant-720
`, "text/plain; charset=utf-8", true);
      if (d.startsWith("variant")) return send(`#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
/seg/001.ts
#EXTINF:6.0,
/seg/002.ts
#EXT-X-ENDLIST
`, "text/plain; charset=utf-8", true);
    }
    // pieces of a stream: video/* answers a script asked for
    if (/^\/seg\/\d+\.(mp4|ts)$/.test(url)) return send("0123456789abcdef", url.endsWith(".ts") ? "video/mp2t" : "video/mp4", true);
    // a subtitle list from an API (not <track> elements): language + address per file
    if (url === "/subtitles") return send(JSON.stringify({ total: 2, subtitles: [{ id: `${cdn}/sub/bg.srt`, language: "bg", url: `${cdn}/sub/bg.srt`, type: "srt", display: "Bulgarian (API)", source: "x" }, { id: `${cdn}/sub/en.srt`, language: "en", url: `${cdn}/sub/en.srt`, type: "srt", display: "English (API)", source: "x" }] }), "application/json; charset=utf-8", true);
    // a real subtitle host: public files, "Access-Control-Allow-Origin: *" (a request that carries cookies is refused by the browser)
    if (url === "/sub-cors/bg.srt") return send(writeSrt(bg("Български:")), "text/plain; charset=utf-8", true);
    // forty minutes of Bulgarian subtitles of episode N (the page's own track in the verification tests)
    // ...also in English, and shifted (another release): /sub-ep/<episode>/<bg|en>.srt?shift=<ms>
    const longTrack = /^\/sub-ep\/(\d+)\/(bg|en)\.srt$/.exec(url);
    if (longTrack) {
      const sp = new URL(req.url || "/", "http://x").searchParams;
      const all = speechCues(Number(longTrack[1]), longTrack[2] === "en" ? EN_WORDS : BG_WORDS, Number(sp.get("shift") || 0));
      // ?promo=1: the subtitle site's advertisement as the last cue, 60 s long (as in the real OpenSubtitles files)
      if (sp.get("promo")) {
        const end = all[all.length - 1]!.end;
        all.push({ id: all.length + 1, start: end + 5000, end: end + 65000, text: "Please rate this subtitle at www.osdb.link/5c39s\nHelp other users to choose the best subtitles" });
      }
      return send(writeSrt(all), "text/plain; charset=utf-8", true);
    }
    // a server that serves the file only to the browser's own <track> request (Sec-Fetch-Dest: track), not to a script
    if (url === "/sub-track-only/bg.srt") {
      if (req.headers["sec-fetch-dest"] === "track") return send(writeVtt(bg("Само-за-браузъра:")), "text/vtt; charset=utf-8", true); // WebVTT: a browser reads no other format in a <track>
      return void res.writeHead(403, { "Access-Control-Allow-Origin": "*" }).end("only for the browser's own track request");
    }
    if (url === "/sub/bg.srt") return send(writeSrt(bg("Български:")), "text/plain; charset=utf-8");
    if (url === "/sub/en.srt") return send(writeSrt(en("English:")), "text/plain; charset=utf-8");
    if (url === "/clip.mp4" && clip) {
      void stat(clip).then((st) => {
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": st.size });
        createReadStream(clip).pipe(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  const cdnPort = await listen(cdnServer);
  const cdn = `http://127.0.0.2:${cdnPort}`;

  // the player's markup: a video fed by pieces, the player's own text, page subtitle tracks, the playlists
  const playerMarkup = (withTracks: boolean, episode = 8): string => `<!doctype html><meta charset="utf-8"><title>player</title>
<body style="margin:0;background:#000;color:#fff;font:16px sans-serif">
<div style="position:relative;width:960px;height:540px">
  <video id="v" width="960" height="540" muted playsinline>
    ${withTracks ? `<track kind="captions" srclang="en" label="English one" src="${cdn}/sub/en.srt"><track kind="captions" srclang="bg" label="Bulgarian one" src="${cdn}/sub/bg.srt">` : ""}
  </video>
  <div style="position:absolute;left:12px;top:8px;line-height:1.3"><div>eps2.6_succ3ss0r.p12</div><div>2015</div><div>8.3</div><div>TV-MA</div><div>S2 E${episode}</div><div>Mr. Robot</div></div>
</div>
<script>
  // a video fed by pieces: its address is a blob:, as with hls.js
  const ms = new MediaSource();
  document.getElementById('v').src = URL.createObjectURL(ms);
  // the way hls.js asks for its playlists
  const master = ${JSON.stringify(`${cdn}/hls/${UUID}/master.m3u8?token=${TOKEN_VALUE}&expires=1760000000`)};
  const x = new XMLHttpRequest();
  x.open('GET', master);
  x.onerror = () => {};
  x.send();
  fetch(${JSON.stringify(`${cdn}/hls/${UUID}/720p/playlist.jpg`)}).then(r => r.text()).catch(() => {});
</script></body>`;

  // the lab pages: ways streaming sites hide their stream (see CaptureSite.paths)
  // each lab page is its own episode (season 3): the title searches of the other tests are cached by the helper and must not answer for these
const labPage = (kind: "noext" | "flood" | "spa", captions: string, ab: boolean, tracks = "", ep = 1): string => `<!doctype html><meta charset="utf-8"><title>Mr. Robot S3:E${ep} - StreamSite</title>
<body style="margin:0;background:#111;color:#eee;font:16px sans-serif">
${kind === "spa" ? '<img src="/hang.png" width="1" height="1" alt="">' : ""}
<div style="position:relative;width:960px;height:540px"><video id="v" width="960" height="540" muted playsinline${tracks ? ' crossorigin="anonymous"' : ""}>${tracks.startsWith("multi:") ? tracks.slice(6).split(",").map((spec, i) => { const m = /^(bg|en)(\d+)(?:s(-?\d+))?(p)?$/.exec(spec)!; return `<track kind="captions" srclang="${m[1]}" label="Track ${i + 1}" src="${cdn}/sub-ep/${m[2]}/${m[1]}.srt?shift=${m[3] ?? 0}${m[4] ? "&promo=1" : ""}">`; }).join("") : tracks ? `<track kind="captions" srclang="bg" label="Bulgarian one" src="${cdn}/${/^ep\d+$/.test(tracks) ? `sub-ep/${tracks.slice(2)}` : tracks === "trackonly" ? "sub-track-only" : "sub-cors"}/bg.srt">` : ""}</video>
<div style="position:absolute;left:12px;top:8px"><div>S3 E${ep}</div><div>Mr. Robot</div></div></div>
<script>
  const ms = new MediaSource();
  document.getElementById('v').src = URL.createObjectURL(ms);
  const kind = ${JSON.stringify(kind)}, ab = ${JSON.stringify(ab)};
  const get = (url, done) => { const x = new XMLHttpRequest(); x.open('GET', url); if (ab) x.responseType = 'arraybuffer'; x.onload = () => done && done(x); x.onerror = () => {}; x.send(); };
  if (kind === 'noext') {
    get(${JSON.stringify(`${cdn}/stream/m3u8?d=master-token-abc&h=signature-xyz`)}, () => get(${JSON.stringify(`${cdn}/stream/m3u8?d=variant-720`)}));
  } else {
    get(${JSON.stringify(`${cdn}/hls/${UUID}/master.m3u8?token=${TOKEN_VALUE}`)});
    if (kind === 'flood') {
      // 150 pieces, as a player downloads them: some by XHR, some by fetch
      for (let i = 1; i <= 150; i++) { const u = ${JSON.stringify(cdn)} + '/seg/' + String(i).padStart(3, '0') + (i % 2 ? '.mp4' : '.ts'); if (i % 3) get(u); else fetch(u).then(r => r.arrayBuffer()).catch(() => {}); }
    }
    if (kind === 'spa') {
      // SvelteKit: the address is written again a moment after the start, while the page is still loading
      setTimeout(() => history.replaceState(history.state, '', location.href), 1200);
      setTimeout(() => history.pushState(history.state, '', location.href), 1800);
    }
  }
  ${captions === "json" ? `fetch(${JSON.stringify(`${cdn}/subtitles?type=tv&tmdb=62560&season=2&episode=8`)}).then(r => r.json());` : ""}
</script></body>`;

  // the player in its own origin (the page puts it in an iframe)
  const playerServer = createServer((req, res) => {
    const q = req.url || "";
    const html = playerMarkup(!q.includes("tracks=0"), Number(/ep=(\d+)/.exec(q)?.[1] ?? 8));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  });
  const playerPort = await listen(playerServer);
  const player = `http://localhost:${playerPort}`;

  // the streaming page
  const page = (title: string, tracks = true, ep = 9): string => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="margin:0;background:#111;color:#eee;font:16px sans-serif"><p style="margin:12px">Test streaming page</p><iframe src="${player}/player.html${tracks ? "" : `?tracks=0&ep=${ep}`}" width="960" height="540" style="border:0" allow="autoplay; fullscreen"></iframe></body>`;
  const hung: import("node:http").ServerResponse[] = [];
  const topServer = createServer((req, res) => {
    const url = (req.url || "/").split("?")[0] as string;
    const html = (b: string): void => void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(b);
    if (url === "/watch/tv/62560/2/8") return html(page("Mr. Robot S2:E8 - StreamSite"));
    // no subtitle tracks on the page: the free sites, searched by title, are the only way to subtitles
    if (url === "/watch/tv/62560/2/9") return html(page("Mr. Robot: The Finale S2:E9 - StreamSite", false));
    // another episode with no tracks: its searches share no cache with the finale's
    if (url === "/watch/tv/62560/2/10") return html(page("Mr. Robot: Season Two Special S2:E10 - StreamSite", false, 10));
    // the player right in the page, as on many real sites: the video is in the top frame, the stream on another domain
    if (url === "/direct") return html(`<!doctype html><meta charset="utf-8"><title>Mr. Robot S2:E8 - StreamSite</title>${playerMarkup(true).replace("<title>player</title>", "")}`);
    if (url === "/plain") return html(`<!doctype html><title>Nothing here</title><p>No video</p>`);
    const q = new URL(req.url || "/", "http://x").searchParams;
    // ?tracks=cors  a <track> whose file is public and answers "Access-Control-Allow-Origin: *"; ?tracks=trackonly  one that only the browser's own track request may read
    if (url === "/lab/noext") return html(labPage("noext", q.get("captions") || "none", false, q.get("tracks") || "", 1));
    // a page whose own Bulgarian track is forty minutes of episode ?ep (the title says E<ep+10> so the helper's cached searches stay apart)
    // several tracks of different episodes / languages / releases on one page: ?tracks=bg7,en8,en8s2000,en8s-1500
    if (url === "/lab/tracks") return html(labPage("noext", "none", false, `multi:${q.get("tracks") || "bg8"}`, 40 + (q.get("tracks") || "").length));
    if (url === "/lab/track") return html(labPage("noext", "none", false, `ep${q.get("ep") || "8"}`, 20 + Number(q.get("ep") || 8)));
    if (url === "/lab/noext-ab") return html(labPage("noext", q.get("captions") || "none", true, "", 4));
    if (url === "/lab/flood") return html(labPage("flood", q.get("captions") || "none", false, "", 2));
    if (url === "/lab/spa") return html(labPage("spa", q.get("captions") || "none", false, "", 3));
    if (url === "/lab/frames") {
      return html(`<!doctype html><meta charset="utf-8"><title>frames</title><body>
<iframe id="d" width="320" height="200" src="data:text/html;charset=utf-8,%3Cbody%3E%3Cvideo%20width%3D300%20height%3D180%3E%3C%2Fvideo%3E%3C%2Fbody%3E"></iframe>
<iframe id="b" width="320" height="200"></iframe>
<iframe id="s" width="320" height="200" srcdoc="<video width=300 height=180></video>"></iframe>
<iframe id="a" width="320" height="200" src="about:blank"></iframe>
<div id="host"></div>
<script>
  // a player built as a web component keeps its <video> in an open shadow root
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<video width=300 height=180></video>';
  document.getElementById('b').src = URL.createObjectURL(new Blob(['<video width=300 height=180></video>'], { type: 'text/html' }));
  setTimeout(() => { document.getElementById('a').contentDocument.body.innerHTML = '<video width=300 height=180></video>'; }, 500);
</script>`);
    }
    // never answers: the page stays "loading" for as long as the test site runs
    if (url === "/hang.png") return void hung.push(res);
    res.writeHead(404).end();
  });
  const topPort = await listen(topServer, "127.0.0.1");
  const top = `http://127.0.0.1:${topPort}`;

  return {
    top,
    player,
    cdn,
    watch: `${top}/watch/tv/62560/2/8`,
    paths: { episode: "/watch/tv/62560/2/8", finale: "/watch/tv/62560/2/9", special: "/watch/tv/62560/2/10", plain: "/plain", direct: "/direct", noext: "/lab/noext", noextAb: "/lab/noext-ab", flood: "/lab/flood", spa: "/lab/spa", frames: "/lab/frames" },
    cdnRequests,
    stop: () => {
      for (const r of hung) r.destroy();
      for (const server of [cdnServer, playerServer, topServer]) server.closeAllConnections();
      return Promise.all([cdnServer, playerServer, topServer].map((srv) => new Promise<void>((r) => srv.close(() => r())))).then(() => undefined);
    },
  };
}
