// Subtitly page hook. Runs in the PAGE's own world (manifest: content_scripts "world": "MAIN"), at document_start, in every
// frame (iframes included). It watches the page's fetch and XMLHttpRequest calls and the media source the player builds,
// and tells the content script (through window.postMessage) the address of every video stream it sees: HLS (.m3u8) and
// DASH (.mpd) manifests, MP4/WebM files, subtitle files, and also playlists that hide behind another name or type
// (a "playlist.jpg" that really is a playlist is recognised by its first bytes, so is "/stream/m3u8?d=..." served as
// text/plain), and lists of subtitle files a player asks an API for (JSON with a language and an address per file).
//
// Why: the browser's webRequest sees these requests too, but only when the extension has access to the site that serves
// them (in Firefox the person has to grant that), and a video player inside another site's iframe loads its stream from
// a third domain. This hook needs no permission beyond the page it runs on. It never changes what the page gets: every
// call goes on exactly as before, and the hook never throws into the page.
(() => {
  if (window.__subtitlyHook) return;
  try {
    Object.defineProperty(window, "__subtitlyHook", { value: true });
  } catch {
    return;
  }

  const SOURCE = "subtitly-hook";
  const MAX_URL = 8192; // signed addresses of some players are 1.5 KB and more
  // the same table as STREAM_URL_KINDS in lib/diagnostics.js and STREAM_URL in content.js (a test keeps them equal)
  const URL_KINDS = [
    [/(?:^|[^a-z0-9])m3u8(?![a-z0-9])/i, "hls"],
    [/(?:^|[^a-z0-9])mpd(?![a-z0-9])/i, "dash"],
    [/\.(vtt|srt|ttml|dfxp)(\?|#|$)/i, "file"],
    [/\.(mp4|webm|m4v)(\?|#|$)/i, "media"],
  ];
  const TYPE_KINDS = [
    [/mpegurl/i, "hls"],
    [/dash\+xml/i, "dash"],
    [/^(text\/vtt|application\/x-subrip)/i, "file"],
    [/^(video|audio)\//i, "media"],
  ];
  // answers that are surely not a playlist: no need to look at their first bytes
  const SKIP_PEEK = /^(application\/json|text\/html|text\/css|text\/javascript|application\/javascript|font\/|application\/wasm|image\/svg)/i;
  // a request that may answer with a list of subtitle files
  const CAPTION_URL = /subtitle|caption|(^|[/?&=_.-])subs?([/?&=_.-]|$)|(^|[/?&=_.-])(cc|tracks?)([/?&=_.-]|$)/i;
  const seen = new Set();

  // the page's list of its own requests is 250 entries long and then silently drops the rest: a busy page loads its
  // stream after that, and the resource list the content script reads later would not have it
  try {
    if (performance && typeof performance.setResourceTimingBufferSize === "function") performance.setResourceTimingBufferSize(3000);
  } catch {
    /* ignore */
  }

  const absolute = (u) => {
    try {
      return new URL(String(u), location.href).href;
    } catch {
      return "";
    }
  };
  const post = (url, kind, how, extra) => {
    try {
      if (!/^https?:/i.test(url) || url.length > MAX_URL) return;
      const key = `${kind}|${url}|${(extra && extra.role) || ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 600) seen.clear();
      window.postMessage({ source: SOURCE, url, kind, how, ...(extra || {}) }, "*");
    } catch {
      /* never into the page */
    }
  };
  const kindOfUrl = (url) => URL_KINDS.find(([re]) => re.test(url))?.[1];
  // the player's own request for its captions (YouTube's carries the token its captions need now: the extension reuses it)
  const TIMEDTEXT = /^https:\/\/[^/]+\/api\/timedtext\?/;
  const noteCaptions = (url) => {
    try {
      if (TIMEDTEXT.test(url) && url.length <= MAX_URL) window.postMessage({ source: SOURCE, kind: "timedtext", how: "player", url }, "*");
    } catch {
      /* never into the page */
    }
  };
  const kindOfType = (ct) => TYPE_KINDS.find(([re]) => re.test(ct || ""))?.[1];
  /** "#EXTM3U ... #EXT-X-STREAM-INF" is a master playlist, "#EXTINF" a media playlist. */
  const classify = (text) => {
    if (!/^\s*#EXTM3U/.test(text)) return undefined;
    return { kind: "hls", role: /#EXT-X-STREAM-INF/.test(text) ? "master" : "media" };
  };
  const decode = (bytes) => {
    try {
      return new TextDecoder().decode(bytes);
    } catch {
      return "";
    }
  };

  // ---- lists of subtitle files from an API: [{ url, language, display }, ...], however the player names the fields
  const LANG_KEYS = ["lang", "language", "srclang", "lang_code", "langcode", "code", "iso", "iso639", "locale"];
  const LABEL_KEYS = ["label", "display", "name", "title", "release", "filename", "file_name"];
  const URL_KEYS = ["url", "file", "src", "link", "href", "download", "downloadUrl", "download_url"];
  const SUB_TYPE = /^(vtt|srt|ass|ssa|ttml|dfxp|subrip|webvtt|sub)$/i;
  const firstString = (o, keys) => {
    for (const k of keys) if (typeof o[k] === "string" && o[k].trim()) return o[k].trim();
    return "";
  };
  function findCaptionItems(node, depth, out) {
    if (out.length >= 300 || depth > 4 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const it of node) {
        if (it && typeof it === "object" && !Array.isArray(it)) {
          const u = firstString(it, URL_KEYS);
          const lang = firstString(it, LANG_KEYS);
          if (u && (lang || firstString(it, LABEL_KEYS)) && (/\.(vtt|srt|ass|ssa|ttml|dfxp)(\?|#|$)/i.test(u) || SUB_TYPE.test(String(it.type || it.format || it.ext || "")) || /subtitle|caption|\/subs?\//i.test(u))) {
            out.push({ url: u, lang, label: firstString(it, LABEL_KEYS) });
            continue;
          }
        }
        findCaptionItems(it, depth + 1, out);
      }
      return;
    }
    for (const k of Object.keys(node)) findCaptionItems(node[k], depth + 1, out);
  }
  function captionList(text, requestUrl, how) {
    try {
      if (!text || text.length > 600000 || !/^\s*[[{]/.test(text)) return;
      const found = [];
      findCaptionItems(JSON.parse(text), 0, found);
      for (const c of found) {
        const u = absolute(c.url);
        if (u) post(u, "file", how, { lang: c.lang.slice(0, 20), label: c.label.slice(0, 120) });
      }
    } catch {
      /* not JSON, or not that kind of JSON */
    }
    void requestUrl;
  }

  // fetch: the address now, the answer's type when it arrives, and (for an unlabelled answer) its first bytes
  const realFetch = window.fetch;
  if (typeof realFetch === "function") {
    window.fetch = function (input, init) {
      let url = "";
      try {
        url = absolute(input && typeof input === "object" && "url" in input ? input.url : input);
        noteCaptions(url);
        const k = kindOfUrl(url);
        if (k) post(url, k, "fetch", k === "media" ? { weak: true } : undefined);
      } catch {
        /* ignore */
      }
      const p = realFetch.apply(this, arguments);
      try {
        p.then((res) => {
          try {
            const ct = res.headers.get("content-type") || "";
            const typeKind = kindOfType(ct);
            const urlKind = kindOfUrl(url);
            const len = Number(res.headers.get("content-length") || 0);
            if (/json/i.test(ct) && CAPTION_URL.test(url) && len < 600000) {
              res
                .clone()
                .text()
                .then((t) => captionList(t, url, "fetch"), () => undefined);
              return undefined;
            }
            // a video/* answer to a script's request is one piece of a stream (a segment), not the video: weak
            if (typeKind && typeKind !== "hls") return post(url, typeKind, "fetch", { type: ct, ...(typeKind === "media" ? { weak: true } : {}) });
            if (urlKind && urlKind !== "hls") return undefined;
            const isHls = typeKind === "hls" || urlKind === "hls";
            if (!isHls && (SKIP_PEEK.test(ct) || len > 1_000_000)) return undefined;
            if (isHls && len > 3_000_000) return undefined;
            const body = res.clone().body;
            if (!body) return typeKind === "hls" ? post(url, typeKind, "fetch", { type: ct }) : undefined;
            const reader = body.getReader();
            return reader.read().then(
              ({ value }) => {
                reader.cancel().catch(() => undefined);
                const c = value ? classify(decode(value.subarray(0, 4096))) : undefined;
                if (c) post(url, c.kind, "fetch", { role: c.role, type: ct });
                else if (typeKind === "hls") post(url, typeKind, "fetch", { type: ct });
              },
              () => undefined,
            );
          } catch {
            return undefined;
          }
        }, () => undefined);
      } catch {
        /* ignore */
      }
      return p;
    };
  }

  // XMLHttpRequest (hls.js and most players use it)
  const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (proto && typeof proto.open === "function") {
    const realOpen = proto.open;
    proto.open = function (method, url) {
      try {
        const abs = absolute(url);
        noteCaptions(abs);
        const k = kindOfUrl(abs);
        if (k) post(abs, k, "xhr", k === "media" ? { weak: true } : undefined);
        this.addEventListener(
          "readystatechange",
          () => {
            try {
              if (this.readyState !== 4 || this.status < 200 || this.status >= 300) return;
              const ct = this.getResponseHeader("content-type") || "";
              const byType = kindOfType(ct);
              const rt = this.responseType;
              if (/json/i.test(ct) && CAPTION_URL.test(abs)) {
                if (rt === "" || rt === "text") captionList(String(this.responseText || ""), abs, "xhr");
                else if (rt === "json" && this.response) captionList(JSON.stringify(this.response).slice(0, 600000), abs, "xhr");
                return;
              }
              if (byType && byType !== "hls") return post(abs, byType, "xhr", { type: ct, ...(byType === "media" ? { weak: true } : {}) });
              if (k && k !== "hls") return;
              const isHls = byType === "hls" || k === "hls";
              if (!isHls && SKIP_PEEK.test(ct)) return;
              let head = "";
              if (rt === "" || rt === "text") head = String(this.responseText || "").slice(0, 4096);
              else if (rt === "arraybuffer" && this.response && this.response.byteLength <= 600000) head = decode(new Uint8Array(this.response, 0, Math.min(4096, this.response.byteLength)));
              const c = head ? classify(head) : undefined;
              if (c) post(abs, c.kind, "xhr", { role: c.role, type: ct });
              else if (byType === "hls") post(abs, byType, "xhr", { type: ct });
            } catch {
              /* ignore */
            }
          },
          { passive: true },
        );
      } catch {
        /* ignore */
      }
      return realOpen.apply(this, arguments);
    };
  }

  // the player's media source: the codecs it asks for say whether the page plays by pieces (a blob: address)
  try {
    const MS = window.MediaSource;
    if (MS && MS.prototype && typeof MS.prototype.addSourceBuffer === "function") {
      const real = MS.prototype.addSourceBuffer;
      MS.prototype.addSourceBuffer = function (mime) {
        try {
          window.postMessage({ source: SOURCE, kind: "mse", how: "mediasource", mime: String(mime).slice(0, 120) }, "*");
        } catch {
          /* ignore */
        }
        return real.apply(this, arguments);
      };
    }
  } catch {
    /* ignore */
  }

  // DRM: the player asks the browser for a key system (Widevine, PlayReady, FairPlay). The video is protected and nobody can
  // listen to its sound; Subtitly then offers only what works without that (titles, files, the page's own captions).
  try {
    const nav = window.navigator;
    const realKeys = nav && nav.requestMediaKeySystemAccess;
    if (typeof realKeys === "function") {
      nav.requestMediaKeySystemAccess = function (keySystem) {
        try {
          window.postMessage({ source: SOURCE, kind: "eme", how: "eme", keySystem: String(keySystem).slice(0, 60) }, "*");
        } catch {
          /* ignore */
        }
        return realKeys.apply(this, arguments);
      };
    }
  } catch {
    /* ignore */
  }

  // a plain <video src="..."> set from script
  try {
    const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
    if (d && d.set) {
      Object.defineProperty(HTMLMediaElement.prototype, "src", {
        ...d,
        set(v) {
          try {
            const abs = absolute(v);
            if (abs && !/^(blob|data):/i.test(abs)) post(abs, kindOfUrl(abs) || "media", "src");
          } catch {
            /* ignore */
          }
          return d.set.call(this, v);
        },
      });
    }
  } catch {
    /* ignore */
  }
})();
