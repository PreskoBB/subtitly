// Subtitly content script. Runs in every frame (iframes too, also cross-origin ones and about:blank): finds <video>
// elements, outlines one when the popup asks, reads <track> subtitle files, draws our own subtitles over the video (also
// in fullscreen), and reports the video streams the page loads. It never captures audio or video; it only reports what is
// on the page to the extension.
//
// Streams are learned three ways, because no single way works everywhere: the background's webRequest listener (needs
// access to the site that serves the stream), the page hook (hook.js, in the page's own world; needs nothing), and this
// frame's resource timing list (it still lists requests made before the extension was looked at; the hook asks the page for
// a longer list, the browser's default keeps 250 entries and drops the rest).
//
// What it says to the background is sent again every few seconds and whenever it is asked (rescan): the background keeps
// what it learned in memory and a browser may stop it at any time, and a page asks for its stream only once.
(() => {
  // Firefox's own namespace returns promises everywhere; Chrome, Edge and Opera only have chrome.*
  const chrome = globalThis.browser ?? globalThis.chrome;
  // One live copy per frame. A copy left over from before the extension was reloaded (an update of the unpacked folder)
  // can no longer talk to the extension: the new copy takes over and clears what the old one drew.
  const alive = () => {
    try {
      return !!chrome?.runtime?.id;
    } catch {
      return false;
    }
  };
  const prev = window.__subtitlyContent;
  if (prev && typeof prev.alive === "function" && prev.alive()) return;
  if (prev && typeof prev.stop === "function") {
    try {
      prev.stop();
    } catch {
      /* the old copy is gone */
    }
  }
  for (const el of document.querySelectorAll('[data-subtitly="overlay"], [data-subtitly="outline"]')) el.remove();
  const self = { alive, stop: () => undefined };
  window.__subtitlyContent = self;

  const isTop = window === window.top;
  let counter = 0;
  const idOf = (el) => {
    if (!el.__subtitlyId) el.__subtitlyId = `v${Date.now().toString(36)}${++counter}`;
    return el.__subtitlyId;
  };
  const byId = (id) => findVideos().find((v) => idOf(v) === id);
  const send = (msg) => {
    try {
      const sent = chrome.runtime.sendMessage(msg);
      sent?.catch?.(() => undefined);
    } catch {
      /* the extension was reloaded: this old script is dead */
    }
  };

  // ------------------------------------------------------------------ stream sightings

  // the same table as STREAM_URL_KINDS in lib/diagnostics.js and URL_KINDS in hook.js (a test keeps them equal)
  const STREAM_URL = [
    [/(?:^|[^a-z0-9])m3u8(?![a-z0-9])/i, "hls"],
    [/(?:^|[^a-z0-9])mpd(?![a-z0-9])/i, "dash"],
    [/\.(vtt|srt|ttml|dfxp)(\?|#|$)/i, "file"],
    [/\.(mp4|webm|m4v)(\?|#|$)/i, "media"],
  ];
  const MAX_URL = 8192; // signed addresses of some players are 1.5 KB and more
  const sightings = new Map(); // url -> { url, kind, how, role?, type?, lang?, label?, weak? }
  const KEEP = { hls: 40, dash: 20, media: 30, file: 150 }; // per kind: a flood of segments never pushes a playlist out
  let sightTimer;
  let sentCount = 0;
  let lastStreamsAt = 0;
  function trim(kind) {
    let n = 0;
    for (const v of sightings.values()) if (v.kind === kind) n += 1;
    if (n <= (KEEP[kind] || 30)) return;
    for (const [u, v] of sightings) {
      if (n <= (KEEP[kind] || 30)) break;
      if (v.kind === kind && !v.role) {
        sightings.delete(u);
        n -= 1;
      }
    }
  }
  const sight = (s) => {
    if (!s || typeof s.url !== "string" || !/^https?:\/\//i.test(s.url) || s.url.length > MAX_URL) return;
    if (!["hls", "dash", "file", "media"].includes(s.kind)) return;
    const prev = sightings.get(s.url);
    if (prev && (prev.role || !s.role) && !(s.lang && !prev.lang)) return;
    sightings.set(s.url, {
      url: s.url,
      kind: s.kind,
      how: s.how || "timing",
      ...(s.role ? { role: s.role } : {}),
      ...(s.type ? { type: String(s.type).slice(0, 80) } : {}),
      ...(s.lang ? { lang: String(s.lang).slice(0, 20) } : {}),
      ...(s.label ? { label: String(s.label).slice(0, 120) } : {}),
      ...(s.weak && !(prev && !prev.weak) ? { weak: true } : {}),
    });
    if (!prev) trim(s.kind);
    clearTimeout(sightTimer);
    sightTimer = setTimeout(flushSightings, 300);
  };
  /** What is sent: playlists first (all of them), then the newest of the others, so the message stays small. */
  function pickSightings() {
    const by = { hls: [], dash: [], media: [], file: [] };
    for (const v of sightings.values()) by[v.kind].push(v);
    return [...by.hls.slice(-40), ...by.dash.slice(-20), ...by.media.slice(-20), ...by.file.slice(-150)];
  }
  function flushSightings() {
    const all = pickSightings();
    if (all.length === sentCount && !flushSightings.force) return;
    sentCount = all.length;
    flushSightings.force = false;
    lastStreamsAt = Date.now();
    send({ type: "streams", items: all, origin: location.origin, top: isTop });
  }

  // 1. the page hook's messages (hook.js runs at document_start in the page's world; this listener is as early)
  window.addEventListener(
    "message",
    (ev) => {
      const d = ev.data;
      if (ev.source !== window || !d || typeof d !== "object" || d.source !== "subtitly-hook") return;
      if (d.kind === "mse") {
        mse.add(String(d.mime || "").slice(0, 120));
        return;
      }
      if (d.kind === "eme") {
        // the player asked the browser for a DRM key system: the video is protected
        eme.add(String(d.keySystem || "").slice(0, 60));
        // the media keys reach the <video> a moment later: say so as soon as they do
        for (const ms of [400, 1200, 2500]) setTimeout(() => report(), ms);
        return;
      }
      if (d.kind === "timedtext") {
        // the page's own player fetched its captions (YouTube: with the token its captions now need)
        if (typeof d.url === "string" && d.url.length <= MAX_URL && /^https:\/\/[^/]+\/api\/timedtext\?/.test(d.url)) captionFetches.push(d.url), captionFetches.length > 8 && captionFetches.shift();
        return;
      }
      sight({ url: d.url, kind: d.kind, how: d.how, role: d.role, type: d.type, lang: d.lang, label: d.label, weak: d.weak });
    },
    { passive: true },
  );
  const mse = new Set();
  const eme = new Set();
  const captionFetches = [];

  // 2. this frame's resource timing: everything it requested so far, including before this script looked
  const timingSight = (e) => {
    const kind = STREAM_URL.find(([re]) => re.test(e.name))?.[1];
    // a video file asked for by a script is a piece of a stream, not the video: only a media element's own request is the video
    if (kind) sight({ url: e.name, kind, how: "timing", weak: kind === "media" && e.initiatorType !== "video" && e.initiatorType !== "audio" });
  };
  function scanTiming() {
    try {
      for (const e of performance.getEntriesByType("resource")) timingSight(e);
    } catch {
      /* no resource timing here */
    }
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) timingSight(e);
    }).observe({ type: "resource", buffered: true });
  } catch {
    /* older engines: the plain scan below and in report() is enough */
  }

  // ------------------------------------------------------------------ finding videos

  function describe(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const visible = r.width > 40 && r.height > 30 && cs.visibility !== "hidden" && cs.display !== "none" && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    const tracks = [...el.querySelectorAll("track")]
      .map((t, index) => ({ index, kind: t.kind || "subtitles", lang: t.srclang || "", label: t.label || "", src: t.src || "" }))
      .filter((t) => t.src && /subtitles|captions/.test(t.kind));
    const cur = el.currentSrc || el.getAttribute("src") || "";
    return {
      id: idOf(el),
      width: Math.round(r.width),
      height: Math.round(r.height),
      visible,
      playing: !el.paused && !el.ended,
      duration: Number.isFinite(el.duration) ? Math.round(el.duration) : 0,
      src: /^blob:|^data:/.test(cur) ? "" : cur,
      // what kind of address the player uses: a blob: address means it feeds the video in pieces (MSE), as hls.js does
      srcKind: !cur ? "none" : /^blob:/.test(cur) ? "blob" : /^data:/.test(cur) ? "data" : "url",
      readyState: el.readyState,
      textTrackCount: el.textTracks ? el.textTracks.length : 0,
      // protected by DRM: the browser decrypts it for the screen only, nobody can listen to its sound
      drm: !!el.mediaKeys || (eme.size > 0 && /^blob:/.test(cur)),
      tracks,
    };
  }

  /** The text on the player itself ("Mr. Robot", "S2 E8"): what a single-page site shows even when its tab title never changes. */
  function overlayText(video) {
    try {
      const vr = video.getBoundingClientRect();
      let box = video;
      for (let el = video.parentElement, i = 0; el && i < 7; el = el.parentElement, i++) {
        const r = el.getBoundingClientRect();
        if (r.width > vr.width * 1.4 || r.height > vr.height * 1.4) break;
        box = el;
      }
      const lines = (box.innerText || "")
        .split(/\n+/)
        .map((l) => l.replace(/\s+/g, " ").trim())
        .filter((l) => l.length >= 2 && l.length <= 120)
        .filter((l) => !/^\d{1,2}:\d{2}(:\d{2})?(\s*\/\s*\d{1,2}:\d{2}(:\d{2})?)?$/.test(l) && !/^\d{1,3}$/.test(l) && !/^-?\d+(\.\d+)?x$/i.test(l));
      return lines.slice(0, 14).join("\n").slice(0, 600);
    } catch {
      return "";
    }
  }

  /** IMDb ids the page itself names for this video, from the requests it made (imdb_id=tt1234567). */
  function imdbIds() {
    const out = new Set();
    try {
      for (const e of performance.getEntriesByType("resource")) {
        const m = /[?&](?:imdb_id|imdbId|imdb)=(tt\d{6,9})\b/i.exec(e.name);
        if (m) out.add(m[1]);
      }
    } catch {
      /* none */
    }
    return [...out].slice(0, 3);
  }

  /** What the page says about its video (for the title search): tab title, og:title, headings, JSON-LD (as text), the player's text. */
  function pageMeta(mainVideo) {
    const content = (sel) => document.querySelector(sel)?.getAttribute("content") || "";
    const heading = (sel) => (document.querySelector(sel)?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200);
    const jsonld = [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 8).map((n) => (n.textContent || "").slice(0, 40000));
    return {
      title: document.title,
      og: content('meta[property="og:title"]') || content('meta[name="twitter:title"]'),
      siteName: content('meta[property="og:site_name"]'),
      h1: heading("h1"),
      h2: heading("h2"),
      jsonld,
      overlay: mainVideo ? overlayText(mainVideo) : "",
      imdb: imdbIds(),
      lang: (document.documentElement.getAttribute("lang") || "").slice(0, 20),
    };
  }

  /** Where this frame sits: its address, its depth below the top page and the origins above it (diagnostics, never content). */
  function frameInfo() {
    let depth = 0;
    try {
      for (let w = window; w !== w.parent && depth < 12; w = w.parent) depth += 1;
    } catch {
      /* cross-origin parents stop the walk */
    }
    let ancestors = [];
    try {
      ancestors = location.ancestorOrigins ? [...location.ancestorOrigins] : [];
    } catch {
      /* none */
    }
    return { origin: location.origin, depth, ancestors, referrer: document.referrer ? new URL(document.referrer).origin : "" };
  }

  // Players built as web components keep their <video> inside a shadow root, where querySelectorAll does not look; some
  // close it (mode "closed"), which only an extension can open (Chrome: chrome.dom, Firefox: openOrClosedShadowRoot).
  const shadowOf = (el) => {
    try {
      if (el.shadowRoot) return el.shadowRoot;
      if (typeof el.openOrClosedShadowRoot !== "undefined") return el.openOrClosedShadowRoot || null;
      return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) || null;
    } catch {
      return null;
    }
  };
  let deepVideos = [];
  let deepAt = 0;
  function findVideos(force = false) {
    const out = [...document.querySelectorAll("video")];
    const now = Date.now();
    // looked for every few seconds even when the page has a video of its own: a small preview in the page and the real
    // player inside a component are both there on many sites
    if (force || now - deepAt > (out.some((v) => v.clientWidth > 40) ? 4000 : 700)) {
      deepAt = now;
      const found = [];
      try {
        const roots = [document];
        let looked = 0;
        for (let i = 0; i < roots.length && roots.length < 300 && looked < 60000; i++) {
          for (const el of roots[i].querySelectorAll("*")) {
            looked += 1;
            const sr = el.localName.includes("-") || el.shadowRoot ? shadowOf(el) : null;
            if (sr) {
              roots.push(sr);
              for (const v of sr.querySelectorAll("video")) found.push(v);
            }
          }
        }
      } catch {
        /* a page that does not let us look */
      }
      deepVideos = found;
    }
    const deep = deepVideos.filter((v) => v.isConnected && !out.includes(v));
    return deep.length ? [...out, ...deep] : out;
  }

  let reportTimer;
  let reportDue = 0;
  let lastSig = "";
  let lastSentAt = 0;
  function runReport(now) {
    scanTiming();
    const all = findVideos(now);
    const videos = all.map(describe).filter((v) => v.visible || v.playing);
    const main = all.find((v) => idOf(v) === (videos.slice().sort((a, b) => Number(b.playing) - Number(a.playing) || b.width * b.height - a.width * a.height)[0] || {}).id);
    // nothing new to say: the same videos in the same state (a frame without a video says it once); still said every half
    // minute while there is a video, in case the background was restarted and nobody asked
    const overlay = main ? overlayText(main) : "";
    const sig = JSON.stringify([location.href, document.title, overlay, mse.size, eme.size, videos.map((v) => [v.id, v.width, v.height, v.playing, v.duration, v.tracks.length, v.drm, v.srcKind, v.visible])]);
    const quiet = !now && sig === lastSig && (videos.length === 0 || Date.now() - lastSentAt < 30000);
    if (!quiet) {
      lastSig = sig;
      lastSentAt = Date.now();
      send({
        type: "videos",
        videos,
        url: location.href,
        title: document.title,
        top: isTop,
        frame: frameInfo(),
        mse: [...mse].slice(0, 6),
        eme: [...eme].slice(0, 4),
        ...(isTop ? { meta: pageMeta(main) } : main ? { meta: { overlay, imdb: imdbIds() } } : {}),
      });
    }
    // asked to say everything again (the background was restarted), and every few seconds anyway: what the background
    // learned may have been lost (restarted, cleared) and a stream is only ever asked for once by the page
    if (now || (sightings.size && Date.now() - lastStreamsAt > 5000)) flushSightings.force = true;
    flushSightings();
  }
  function report(now = false) {
    clearTimeout(reportTimer);
    if (now) {
      reportDue = 0;
      return runReport(true);
    }
    // a page that never stops changing must still be heard from: at most 1.5 s after its first change
    if (!reportDue) reportDue = Date.now();
    reportTimer = setTimeout(
      () => {
        reportDue = 0;
        runReport(false);
      },
      Math.max(0, Math.min(250, 1500 - (Date.now() - reportDue))),
    );
  }

  const watched = new WeakSet();
  function watch(el) {
    if (watched.has(el)) return;
    watched.add(el);
    for (const ev of ["loadedmetadata", "play", "pause", "emptied", "resize", "loadeddata", "durationchange"]) el.addEventListener(ev, () => report(), { passive: true });
  }
  function scan() {
    for (const el of findVideos()) watch(el);
    report();
  }

  let lastHref = location.href;
  const timers = [];
  function start() {
    const mo = new MutationObserver(() => scan());
    mo.observe(document.documentElement, { childList: true, subtree: true });
    addEventListener("resize", () => report(), { passive: true });
    scan();
    // A single-page site (YouTube, ...) changes the address without a reload. The subtitles on a video stay while that
    // video still plays the same thing (a site that only writes the time into its address, a comments tab); they go when
    // the video itself changes (see the overlay's own check), and what was seen of the streams belongs to the old page.
    timers.push(
      setInterval(() => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          for (const o of overlays.values()) o.hrefChanged = true;
          sightings.clear();
          sentCount = 0;
          send({ type: "navigated", url: location.href, top: isTop });
          scan();
        }
      }, 1000),
    );
    // the player may only start loading its stream after a moment: look again a few times without waiting for an event,
    // and then every few seconds (a player inside a component is not seen by the observer above)
    for (const ms of [1500, 4000, 9000]) timers.push(setTimeout(() => report(), ms));
    timers.push(setInterval(() => scan(), 5000));
    self.stop = () => {
      mo.disconnect();
      for (const id of timers) clearInterval(id);
      for (const id of [...overlays.keys()]) removeOverlay(id);
    };
  }
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });

  // ------------------------------------------------------------------ outline

  let outline;
  function highlight(id, on) {
    outline?.remove();
    outline = undefined;
    const el = on ? byId(id) : undefined;
    if (!el) return;
    outline = document.createElement("div");
    outline.setAttribute("data-subtitly", "outline");
    outline.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:4px solid #6fd6c9;border-radius:6px;box-shadow:0 0 0 2px rgba(10,92,87,.9),0 0 24px 4px rgba(111,214,201,.55);transition:opacity .3s;";
    (document.fullscreenElement || document.documentElement).appendChild(outline);
    const place = () => {
      if (!outline) return;
      const r = el.getBoundingClientRect();
      Object.assign(outline.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      requestAnimationFrame(place);
    };
    place();
  }

  // ------------------------------------------------------------------ our subtitles

  const overlays = new Map();

  function findCue(cues, t, hint) {
    const near = (i) => cues[i] && cues[i].start <= t && t < cues[i].end;
    if (near(hint)) return hint;
    if (near(hint + 1)) return hint + 1;
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t < cues[mid].start) hi = mid - 1;
      else if (t >= cues[mid].end) lo = mid + 1;
      else return mid;
    }
    for (let i = Math.max(0, hi - 3); i <= Math.min(cues.length - 1, hi + 1); i++) if (near(i)) return i;
    return -1;
  }

  /** Is `node` inside `el`, also across shadow roots (a player component that went fullscreen holds its video in its shadow)? */
  function composedContains(el, node) {
    for (let n = node; n; n = n.parentNode || (n instanceof ShadowRoot ? n.host : null)) if (n === el) return true;
    return false;
  }

  // The overlay goes into the browser's top layer (a "popover"): there it is drawn above everything the page has, also
  // above an element in fullscreen (a player's container, a web component, the <video> itself), and no stacking context
  // or overflow of the page can hide it. It is shown again after every change of fullscreen, so it stays above the
  // element that just went fullscreen. Browsers without popovers get the old way: our box inside the fullscreen element.
  const TOP_LAYER = typeof HTMLElement.prototype.showPopover === "function";
  const lift = (o) => {
    if (!TOP_LAYER || !o.host.isConnected) return;
    try {
      if (o.host.matches(":popover-open")) o.host.hidePopover();
      o.host.showPopover();
    } catch {
      /* the page took the element out: the next frame mounts it again */
    }
  };
  const onFullscreen = () => {
    for (const o of overlays.values()) lift(o);
  };
  document.addEventListener("fullscreenchange", onFullscreen, true);
  document.addEventListener("webkitfullscreenchange", onFullscreen, true);

  function createOverlay(video, cues, opts) {
    const host = document.createElement("div");
    host.setAttribute("data-subtitly", "overlay");
    // styles through the CSS object model (a page's Content-Security-Policy may forbid style attributes, never this)
    Object.assign(host.style, { position: "fixed", pointerEvents: "none", zIndex: "2147483645", contain: "layout style", margin: "0", padding: "0", border: "0", background: "transparent", overflow: "visible", inset: "auto", color: "#fff", maxWidth: "none", maxHeight: "none" });
    if (TOP_LAYER) host.popover = "manual";
    const root = host.attachShadow({ mode: "closed" });
    const box = document.createElement("div");
    Object.assign(box.style, {
      position: "absolute",
      left: "6%",
      right: "6%",
      bottom: "7%",
      textAlign: "center",
      fontFamily: "'Segoe UI',Roboto,Arial,sans-serif",
      fontWeight: "600",
      color: "#fff",
      lineHeight: "1.25",
      whiteSpace: "pre-line",
      textShadow: "0 0 3px #000,0 0 3px #000,1px 1px 4px #000,-1px -1px 4px #000",
    });
    root.appendChild(box);
    const finite = (d) => (Number.isFinite(d) && d > 0 ? d : 0);
    const o = { host, box, video, cues, hint: 0, on: true, scale: opts.scale || 1, shiftMs: opts.shiftMs || 0, raf: 0, nativeModes: [], frames: 0, src: video.currentSrc || "", duration: finite(video.duration), hrefChanged: false, emptied: false, away: false };
    video.addEventListener("emptied", (o.onEmptied = () => (o.emptied = true)), { passive: true });
    // the page's own captions would be drawn under ours: keep them loaded but not shown, and give them back afterwards
    for (const tt of video.textTracks) {
      if (tt.mode === "showing") {
        o.nativeModes.push(tt);
        tt.mode = "hidden";
      }
    }

    const mount = () => {
      if (TOP_LAYER) {
        if (host.parentNode !== document.documentElement) document.documentElement.appendChild(host);
        if (!host.matches(":popover-open")) lift(o);
        return;
      }
      const fs = document.fullscreenElement;
      const parent = fs && fs !== video && composedContains(fs, video) ? fs : document.documentElement;
      if (host.parentNode !== parent) parent.appendChild(host);
    };
    /**
     * Is the video still playing what the subtitles are for? A new video in the same element (a single-page site's next
     * episode: another length, or another source after the address changed) ends this overlay; another length in the same
     * page (an advert played in the same element) only hides the subtitles until the film is back.
     */
    const check = () => {
      const d = finite(video.duration);
      const src = video.currentSrc || "";
      if (!o.duration && d) o.duration = d;
      const otherLength = !!(d && o.duration && Math.abs(d - o.duration) > 3);
      const otherSource = !!(src && o.src && src !== o.src);
      if (o.hrefChanged && (otherLength || otherSource || o.emptied)) return "gone";
      o.away = otherLength;
      if (otherSource && !otherLength) o.src = src; // the same film in another quality
      if (!o.src && src) o.src = src;
      return "ok";
    };
    const tick = () => {
      // a player may take its video out of the page for a moment (moving it to a mini player, re-building its frame):
      // only a video gone for two seconds is gone
      if (!video.isConnected) o.outSince ||= Date.now();
      else o.outSince = 0;
      if ((o.outSince && Date.now() - o.outSince > 2000) || check() === "gone") {
        const id = video.__subtitlyId;
        removeOverlay(id);
        return send({ type: "overlayGone", id, reason: "videoChanged" });
      }
      if (o.outSince) {
        host.style.display = "none";
        o.raf = requestAnimationFrame(tick);
        return;
      }
      mount();
      const r = video.getBoundingClientRect();
      Object.assign(host.style, { left: `${r.left}px`, top: `${r.top}px`, right: "auto", bottom: "auto", width: `${r.width}px`, height: `${r.height}px`, display: o.on && !o.away && r.width > 0 ? "block" : "none" });
      box.style.fontSize = `${Math.max(14, Math.round(r.height * 0.045 * o.scale))}px`;
      // shiftMs > 0 shows every line later (the person pressed "Later"), < 0 earlier
      const i = findCue(o.cues, Math.round(video.currentTime * 1000 - o.shiftMs), o.hint);
      if (i >= 0) o.hint = i;
      const text = i >= 0 ? o.cues[i].text : "";
      if (box.textContent !== text) box.textContent = text;
      // a player that draws its own captions as page elements (YouTube, when its CC button is on) would show them under ours
      if (++o.frames % 30 === 0) hidePlayerCaptions(o, o.on && !o.away);
      o.raf = requestAnimationFrame(tick);
    };
    mount();
    tick();
    return o;
  }

  // Captions a player draws itself as page elements: hidden while ours are on, given back afterwards (only the elements
  // we hid). YouTube's are the one case known by name; the <track> captions of every other player are hidden above.
  const PLAYER_CAPTIONS = /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname) ? ".ytp-caption-window-container" : "";
  function hidePlayerCaptions(o, hide) {
    if (!PLAYER_CAPTIONS) return;
    o.hidden ??= new Set();
    if (hide) {
      for (const el of document.querySelectorAll(PLAYER_CAPTIONS)) {
        if (o.hidden.has(el) || el.style.visibility === "hidden") continue;
        el.style.visibility = "hidden";
        o.hidden.add(el);
      }
    } else {
      for (const el of o.hidden) el.style.visibility = "";
      o.hidden.clear();
    }
  }

  function showCues(id, cues, opts = {}) {
    const video = byId(id);
    if (!video || !Array.isArray(cues)) return false;
    removeOverlay(id);
    overlays.set(id, createOverlay(video, cues, opts));
    return true;
  }
  function removeOverlay(id) {
    const o = overlays.get(id);
    if (!o) return;
    cancelAnimationFrame(o.raf);
    o.video.removeEventListener("emptied", o.onEmptied);
    o.host.remove();
    for (const tt of o.nativeModes) tt.mode = "showing";
    hidePlayerCaptions(o, false);
    overlays.delete(id);
  }

  // ------------------------------------------------------------------ the browser's own copy of a subtitle track

  const stamp = (ms) => {
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor((ms % 3600000) / 60000))}:${p(Math.floor((ms % 60000) / 1000))}.${p(ms % 1000, 3)}`;
  };
  /** A <track> element's cues as WebVTT text, once the browser has loaded them (it loads a track that is not "disabled"). */
  async function readTrackCues(trackEl) {
    const tt = trackEl.track;
    if (!tt) return { error: "no text track" };
    const was = tt.mode;
    if (was === "disabled") tt.mode = "hidden";
    try {
      // readyState: 0 none, 1 loading, 2 loaded, 3 error
      for (let i = 0; i < 50 && !(tt.cues && tt.cues.length) && trackEl.readyState < 2; i++) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (trackEl.readyState === 3) return { error: "the browser could not load the track" };
      const out = ["WEBVTT", ""];
      for (const c of tt.cues || []) out.push(`${stamp(Math.round(c.startTime * 1000))} --> ${stamp(Math.round(c.endTime * 1000))}`, String(c.text || ""), "");
      return out.length > 2 ? { vtt: out.join("\n") } : { error: "the track has no cues" };
    } finally {
      if (was === "disabled") tt.mode = "disabled";
    }
  }

  // ------------------------------------------------------------------ messages from the extension

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg.type === "scan") {
      respond({ videos: findVideos().map(describe), url: location.href, title: document.title, top: isTop });
    } else if (msg.type === "rescan") {
      // the background was restarted and lost what it knew: tell it again, at once (no answer needed)
      report(true);
    } else if (msg.type === "highlight") {
      highlight(msg.id, msg.on);
      respond({ ok: true });
    } else if (msg.type === "fetchTrack") {
      const el = byId(msg.id);
      const track = el && [...el.querySelectorAll("track")][msg.index];
      if (!track?.src) return respond({ error: "no such track" });
      // without cookies first: a server that answers "Access-Control-Allow-Origin: *" refuses a request that carries them
      fetch(track.src, { credentials: "omit" })
        .then((r) => (r.ok ? r : Promise.reject(new Error(`HTTP ${r.status}`))))
        .catch(() => fetch(track.src, { credentials: "include" }))
        .then(async (r) => (r.ok ? respond({ text: await r.text() }) : respond({ error: `HTTP ${r.status}` })))
        .catch((e) => respond({ error: String(e) }));
      return true;
    } else if (msg.type === "trackCues") {
      // the cues the browser itself loaded for a <track> element: no request of ours is involved
      const el = byId(msg.id);
      const trackEl = el && [...el.querySelectorAll("track")][msg.index];
      if (!trackEl) return respond({ error: "no such track" });
      readTrackCues(trackEl).then(respond, (e) => respond({ error: String(e) }));
      return true;
    } else if (msg.type === "showCues") {
      respond({ ok: showCues(msg.id, msg.cues, msg.opts) });
    } else if (msg.type === "setOverlay") {
      const o = overlays.get(msg.id);
      if (o) {
        o.on = !!msg.on;
        for (const tt of o.nativeModes) tt.mode = o.on ? "hidden" : "showing";
      }
      respond({ ok: !!o });
    } else if (msg.type === "setShift") {
      const o = overlays.get(msg.id);
      if (o) o.shiftMs = Number(msg.ms) || 0;
      respond({ ok: !!o });
    } else if (msg.type === "scale") {
      for (const o of overlays.values()) o.scale = msg.scale || 1;
      respond({ ok: true });
    } else if (msg.type === "hideCues") {
      for (const id of [...overlays.keys()]) removeOverlay(id);
      respond({ ok: true });
    } else if (msg.type === "overlayState") {
      const topLayer = (o) => {
        try {
          return o.host.matches(":popover-open");
        } catch {
          return false;
        }
      };
      respond({ overlays: [...overlays.entries()].map(([id, o]) => ({ id, on: o.on, text: o.box.textContent, cues: o.cues.length, shiftMs: o.shiftMs, shown: o.host.style.display !== "none", topLayer: topLayer(o), away: o.away, fullscreen: !!document.fullscreenElement })) });
    } else if (msg.type === "captionFetches") {
      // the caption addresses the page's own player asked for, newest first
      respond({ urls: [...captionFetches].reverse() });
    } else if (msg.type === "fetchHere") {
      // a file of this very site, asked for as the page itself would (its cookies): only the page's own origin
      let ok = false;
      try {
        ok = new URL(msg.url).origin === location.origin;
      } catch {
        ok = false;
      }
      if (!ok) return respond({ error: "not this site" });
      fetch(msg.url, { credentials: "include" })
        .then(async (r) => (r.ok ? respond({ text: await r.text() }) : respond({ error: `HTTP ${r.status}` })))
        .catch((e) => respond({ error: String(e) }));
      return true;
    }
    return false;
  });
})();
