// Subtitly background script (a service worker in Chrome, Edge and Opera, an event page in Firefox). Finds subtitles for
// the video on a page, translates them, and hands them to the page's content script, which draws them over the video.
// The ladder for a page video, cheapest first, and nothing paid runs without the person seeing the price and saying yes:
//   1. the page's own subtitle track in the wanted language, used as it is;
//   2. the free subtitle sites, searched by the page's TITLE through the desktop app (human-made, costs nothing);
//   3. the page's track (or a found file) in another language, translated;
//   4. the app listens to the sound.
// It never captures audio or video from the tab.
//
// What it knows about a page's streams comes from three places that do not depend on each other (the browser's request
// list, the page hook, the frame's resource list: see content.js), is kept per tab, survives the browser stopping this
// script (session storage), and is forgotten only when the browser loads another page (see wipeTab).
import { OpenRouterChatClient, cleanCues, decodeSubtitleBytes, detectLanguage, parseSubtitles, translateCues, usableReference, verifyTrack } from "./core/index.js";
import { guessLangFromUrl, isAutoCaptionName, isPictureTrack, isHlsMaster, parseHlsMaster, parseHlsMedia, parseJson3, parseMpdText, parseTtml, parseYoutubeCaptionTracks, candidateId, norm, pickById, previewOf, withParam, withTokenOf, unrollCues } from "./lib/parse.js";
import { titleCandidates, understandPage } from "./lib/pagetitle.js";
import { isOwnPage } from "./lib/sender.js";
import { browserOf, headersFor, hlsRoleOf, kindOfStreamUrl, rankStreams, streamEntry, urlLine, urlShape } from "./lib/diagnostics.js";
import { LANGUAGES, STRINGS, UI_LANGUAGES, languageName } from "./strings.js";
import { BUILD } from "./buildinfo.js";

// Firefox's own namespace returns promises everywhere; Chrome, Edge and Opera only have chrome.*
const chrome = globalThis.browser ?? globalThis.chrome;

const VERSION = chrome.runtime.getManifest().version;
const MODEL = "openai/gpt-6-luna";
const FALLBACK_MODEL = "google/gemini-3.8-flash";
const DEFAULTS = { uiLang: "en", lang: "", appPort: 47123, orKey: "", scale: 1 };
// the prices shown when the app is not there to say them (own key): the same list prices as the app's model table
// list prices per hour of video (the app's table): listening is Scribe v2 at 0.22 USD an audio hour plus the translation
const OWN_USD_PER_HOUR = { translate: 0.0425, listen: 0.2625 };
/** "About X, at most Y": the most a paid step can come to (the app's own rule, estimate.ts maxUsdFor): the yes is for Y. */
const atMostUsd = (usd) => (usd > 0 ? Math.max(usd * 1.5, 0.012) : 0);
const EUR_PER_USD = 0.86;
const SHIFT_LIMIT_MS = 60000;

let settings = { ...DEFAULTS };
const settingsReady = chrome.storage.local.get(null).then((v) => (settings = { ...DEFAULTS, ...v }));
chrome.storage.onChanged.addListener(() => chrome.storage.local.get(null).then((v) => (settings = { ...DEFAULTS, ...v })));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------- what each tab shows

const tabs = new Map();
const sessions = new Map();
const tab = (id) => {
  let t = tabs.get(id);
  if (!t) tabs.set(id, (t = { frames: new Map(), streams: [], manifests: new Map(), title: "", url: "", meta: {}, override: null, titleResult: null, versions: new Map(), navUrl: "", navAt: 0, wipes: [], rescanAt: 0 }));
  return t;
};

// ---------------------------------------------------------------------- errors, for the diagnostics

const lastErrors = [];
/** The last few things that went wrong (where, what), kept for the diagnostics report. Never any page content. */
function logError(where, e) {
  lastErrors.push({ at: new Date().toISOString(), where, message: String(e?.message || e).slice(0, 200) });
  if (lastErrors.length > 20) lastErrors.shift();
}
globalThis.addEventListener?.("unhandledrejection", (ev) => logError("unhandledrejection", ev.reason));
globalThis.addEventListener?.("error", (ev) => logError("error", ev.error || ev.message));

// ---------------------------------------------------------------------- state that survives a restart
//
// Chrome stops the service worker after about half a minute of quiet and Firefox does the same to an event page, and
// everything in memory goes with it. What the page loaded (its streams) cannot be asked for again, so it is kept in the
// session storage (cleared when the browser closes, never written to disk) and read back first thing.

const STARTED = Date.now();
let restoredTabs = 0;
const SESSION = chrome.storage?.session;
const saveTimers = new Map();
function persist(tabId) {
  if (!SESSION) return;
  clearTimeout(saveTimers.get(tabId));
  saveTimers.set(
    tabId,
    setTimeout(() => {
      const t = tabs.get(tabId);
      if (!t) return;
      const meta = { ...t.meta, jsonld: (t.meta?.jsonld || []).map((x) => String(x).slice(0, 20000)).slice(0, 4) };
      SESSION.set({ [`tab:${tabId}`]: { streams: t.streams, title: t.title, url: t.url, meta, override: t.override, navUrl: t.navUrl, navAt: t.navAt } }).catch((e) => logError("persist", e));
    }, 400),
  );
}
/**
 * The subtitles that are on a video outlive the background too (BUG-201): Chrome stops the service worker after about
 * half a minute of quiet and Firefox the event page, and the popup must still show them and switch them off, move them
 * earlier or later and offer the other versions. What a session IS (its state, source, timing, shift) is kept in the
 * session storage when it settles; the versions Subtitly made (AI, the person's own file) with their cues, so switching
 * back stays free; the title search's list for "Try the next one". The cues on the video live in the content script.
 */
const SESSION_FIELDS = ["tabId", "frameId", "videoId", "lang", "status", "steps", "path", "via", "sourceId", "sourceLang", "translated", "costUsd", "costKnown", "error", "overlayOn", "startedAt", "jobId", "cueCount", "shiftMs", "timing", "titleInfo", "notice", "trust", "ended"];
function persistSession(s) {
  if (!SESSION || !s || sessions.get(s.tabId) !== s) return;
  // only a settled session: a running one keeps its background awake (touchKeepAlive), a price question is not carried over
  if (s.status !== "ready" && s.status !== "error" && s.status !== "idle") return;
  const out = {};
  for (const k of SESSION_FIELDS) if (s[k] !== undefined) out[k] = s[k];
  SESSION.set({ [`sess:${s.tabId}`]: out }).catch((e) => logError("persist session", e));
}
function persistVersions(tabId) {
  const t = tabs.get(tabId);
  if (!SESSION || !t) return;
  // the ones that cost something to make (or are the person's own file); page tracks and found files are read again for free
  const kept = [...t.versions].filter(([, e]) => e.ai || e.sourceId === "userFile").slice(-6);
  SESSION.set({ [`ver:${tabId}`]: kept, [`title:${tabId}`]: t.titleResult || null }).catch((e) => logError("persist versions", e));
}
const tabsReady = SESSION
  ? SESSION.get(null)
      .then((all) => {
        for (const [k, v] of Object.entries(all || {})) {
          if (!v) continue;
          if (k.startsWith("tab:")) {
            const t = tab(Number(k.slice(4)));
            restoredTabs += 1;
            t.streams = Array.isArray(v.streams) ? v.streams : [];
            t.title = v.title || "";
            t.url = v.url || "";
            t.meta = v.meta || {};
            t.override = v.override || null;
            t.navUrl = v.navUrl || "";
            t.navAt = v.navAt || 0;
          } else if (k.startsWith("sess:")) {
            const s = { ...v, cancelled: false, decide: null, confirm: null };
            if (typeof s.tabId === "number") sessions.set(s.tabId, s);
          } else if (k.startsWith("ver:") && Array.isArray(v)) {
            const t = tab(Number(k.slice(4)));
            for (const [key, e] of v) if (typeof key === "string" && e && Array.isArray(e.cues)) t.versions.set(key, e);
          } else if (k.startsWith("title:")) {
            tab(Number(k.slice(6))).titleResult = v;
          }
        }
      })
      .catch((e) => logError("restore", e))
  : Promise.resolve();

// how many of each kind a tab keeps: a flood of segments never pushes the master playlist out
const KEEP = { hls: 40, dash: 20, media: 24, file: 150 };
const KEEP_WEAK_MEDIA = 10;

/** A stream the page loads, from whichever way it was seen (webRequest, the page hook, resource timing). */
function addStream(tabId, s) {
  if (tabId < 0 || !s?.url || !/^https?:/i.test(s.url)) return;
  const t = tab(tabId);
  const via = s.via || "webRequest";
  const real = !!s.headers && Object.keys(s.headers).length > 0 && !!s.realHeaders;
  const have = t.streams.find((x) => x.url === s.url);
  if (have) {
    if (!have.via.includes(via)) have.via.push(via);
    if (s.role && !have.role) have.role = s.role;
    if (s.type && !have.type) have.type = s.type;
    if (s.lang && !have.lang) have.lang = s.lang;
    if (s.label && !have.label) have.label = s.label;
    // the headers the browser really sent beat the ones worked out from the page's address
    if (real && !have.realHeaders) {
      have.headers = s.headers;
      have.realHeaders = true;
    } else if (s.headers && Object.keys(s.headers).length && !Object.keys(have.headers || {}).length) have.headers = s.headers;
    if (s.kind === "hls" && have.kind !== "hls") have.kind = "hls";
    if (!s.weak) have.weak = false; // one sighting as the video itself is enough
    // the page asked for it again (the browser's own request list, not our own re-announcement): it belongs to the page as it is now
    if (via.startsWith("webRequest")) have.at = Date.now();
    persist(tabId);
    return;
  }
  t.streams.push({
    url: s.url,
    kind: s.kind,
    via: [via],
    frameId: s.frameId,
    parentFrameId: s.parentFrameId,
    requestType: s.requestType,
    type: s.type,
    role: s.role,
    headers: s.headers || {},
    ...(real ? { realHeaders: true } : {}),
    frameUrl: s.frameUrl,
    ...(s.lang ? { lang: s.lang } : {}),
    ...(s.label ? { label: s.label } : {}),
    ...(s.weak ? { weak: true } : {}),
    at: Date.now(),
  });
  // over the limit for its kind: the oldest of that kind goes (a master playlist last), the other kinds are untouched
  const same = t.streams.filter((x) => x.kind === s.kind && !!x.weak === !!s.weak);
  const cap = s.kind === "media" && s.weak ? KEEP_WEAK_MEDIA : KEEP[s.kind] || 30;
  if (same.length > cap) {
    const drop = same.find((x) => x.role !== "master") || same[0];
    t.streams.splice(t.streams.indexOf(drop), 1);
  }
  persist(tabId);
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type === "videos" && sender.tab) {
    void tabsReady.then(() => {
      const t = tab(sender.tab.id);
      t.frames.set(sender.frameId, { url: msg.url, title: msg.title, top: msg.top, videos: msg.videos, frame: msg.frame, mse: msg.mse, eme: Array.isArray(msg.eme) ? msg.eme : [], meta: msg.top ? undefined : msg.meta, at: Date.now() });
      if (msg.top) {
        t.title = msg.title;
        t.url = msg.url;
        if (!t.navUrl) t.navUrl = pageKey(msg.url);
        if (msg.meta) t.meta = msg.meta;
        persist(sender.tab.id);
      }
      // a video that plays a plain file or playlist address (not a blob: one) names its stream itself
      for (const v of msg.videos || []) {
        if (typeof v.src === "string" && /^https?:/i.test(v.src) && v.src.length <= 8192) {
          addStream(sender.tab.id, { url: v.src, kind: kindOfStreamUrl(v.src) || "media", via: "video", frameId: sender.frameId, frameUrl: sender.url, headers: headersFor({}, sender.url, navigator.userAgent) });
        }
      }
    });
    return false;
  }
  if (msg?.type === "navigated" && sender.tab) {
    void tabsReady.then(() => softNavigation(sender.tab.id, msg.url));
    return false;
  }
  if (msg?.type === "overlayGone" && sender.tab) {
    // the video on the page changed (a single-page site played the next one): the subtitles that were on it are for the old one
    const s = sessions.get(sender.tab.id);
    if (s && s.frameId === sender.frameId && s.videoId === msg.id && s.status === "ready") {
      s.status = "idle";
      s.cancelled = true;
      s.ended = "videoChanged";
      persistSession(s);
    }
    return false;
  }
  if (msg?.type === "streams" && sender.tab) {
    void tabsReady.then(() => {
      for (const it of Array.isArray(msg.items) ? msg.items.slice(0, 300) : []) {
        if (!it || typeof it.url !== "string" || !["hls", "dash", "file", "media"].includes(it.kind)) continue;
        // no browser headers for a stream seen from the page: the page that asked for it stands in for them
        addStream(sender.tab.id, {
          url: it.url,
          kind: it.kind,
          via: it.how === "timing" ? "timing" : "hook",
          role: it.role,
          type: it.type,
          lang: it.lang,
          label: it.label,
          weak: !!it.weak,
          frameId: sender.frameId,
          frameUrl: sender.url,
          headers: headersFor({}, sender.url, navigator.userAgent),
        });
      }
    });
    return false;
  }
  // everything below can spend money or change state: only the extension's own pages may ask (F23); a content script has
  // said all it may say above
  if (!isOwnPage(sender, chrome.runtime.id, chrome.runtime.getURL(""))) {
    respond({ error: "not allowed" });
    return false;
  }
  handle(msg, sender).then(respond, (e) => {
    logError(`message ${msg?.type}`, e);
    respond({ error: String(e?.message || e) });
  });
  return true;
});

chrome.tabs.onRemoved.addListener((id) => {
  sessions.get(id)?.decide?.(false);
  pageLoads.delete(id);
  tabs.delete(id);
  sessions.delete(id);
  SESSION?.remove([`tab:${id}`, `sess:${id}`, `ver:${id}`, `title:${id}`]).catch(() => undefined);
});
// What the tab knew about the page it had is forgotten when the browser really loads another page, and ONLY then.
// The request list says so (a "main_frame" request is a page load, a reload included). tabs.onUpdated does not: Firefox
// reports every history.pushState / replaceState of a page that is still loading as { status: "loading", url }, and
// single-page sites often do that twice in their first second, so reading it as a navigation threw away the
// streams and the subtitle tracks the page had just shown and cancelled a running job.
const wipeLog = [];
const pageLoads = new Map(); // tab id -> how many pages the browser loaded in it (a count for the diagnostics)
function wipeTab(id, why) {
  void tabsReady.then(() => {
    wipeLog.push({ at: new Date().toISOString().slice(11, 19), why });
    if (wipeLog.length > 8) wipeLog.shift();
    pageLoads.set(id, (pageLoads.get(id) || 0) + 1);
    clearTimeout(saveTimers.get(id));
    tabs.delete(id);
    SESSION?.remove([`tab:${id}`, `sess:${id}`, `ver:${id}`, `title:${id}`]).catch(() => undefined);
    const s = sessions.get(id);
    if (s) {
      s.cancelled = true;
      s.decide?.(false);
    }
    sessions.delete(id);
  });
}
try {
  chrome.webRequest.onBeforeRequest.addListener(
    (d) => {
      if (d.tabId >= 0 && d.frameId === 0 && d.type === "main_frame") wipeTab(d.tabId, "the browser loaded a page");
    },
    { urls: ["<all_urls>"], types: ["main_frame"] },
  );
} catch (e) {
  logError("webRequest.onBeforeRequest", e);
}

/** The address of a page without the part that is not a place: "#top" is nothing, "#/watch/5" is a route. */
const pageKey = (u) => String(u || "").replace(/#(?!\/).*$/, "");

/**
 * The page changed its address without loading another page (a single-page site: the next episode, the next video).
 * What was seen before then belongs to the page as it was; it stays, but ranks last (see rankStreams) and a stream
 * seen again afterwards is the page's again.
 */
function softNavigation(id, url) {
  const t = tabs.get(id);
  if (!t) return;
  const key = pageKey(url);
  if (!key || key === t.navUrl) return; // the same address again: Firefox also says so for history.replaceState
  const first = !t.navUrl;
  t.navUrl = key;
  if (!first) t.navAt = Date.now();
  persist(id);
}
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.url) void tabsReady.then(() => softNavigation(id, info.url));
});

// ---------------------------------------------------------------------- sniffing what the page loads

const KEEP_HEADERS = ["referer", "origin", "user-agent", "cookie"];
// answers whose type says what they are, whatever the address looks like (a master playlist served as image/jpeg is
// caught by its address; one served as application/vnd.apple.mpegurl from /stream?id=3 by this)
const SNIFF_TYPES = [
  [/mpegurl/i, "hls"],
  [/dash\+xml/i, "dash"],
  [/^(text\/vtt|application\/x-subrip)/i, "file"],
  [/^(video|audio)\//i, "media"],
];

// what the browser sent with the latest requests, by request id: an answer's type (sniffTypes) arrives later than its request
const recentHeaders = new Map();

async function sniff(d) {
  if (d.tabId < 0) return;
  const headers = {};
  for (const h of d.requestHeaders || []) if (KEEP_HEADERS.includes(h.name.toLowerCase())) headers[h.name] = h.value;
  recentHeaders.set(d.requestId, headers);
  if (recentHeaders.size > 400) recentHeaders.delete(recentHeaders.keys().next().value);
  const kind = kindOfStreamUrl(d.url);
  if (!kind) return;
  await tabsReady;
  // a video file that a script asked for (not the media element itself) is one piece of a stream: weak, never handed to the app
  const weak = kind === "media" && d.type !== "media";
  addStream(d.tabId, { url: d.url, kind, via: "webRequest", frameId: d.frameId, parentFrameId: d.parentFrameId, requestType: d.type, frameUrl: d.documentUrl || d.originUrl || d.initiator, headers, realHeaders: true, weak });
}
async function sniffTypes(d) {
  if (d.tabId < 0) return;
  const ct = (d.responseHeaders || []).find((h) => h.name.toLowerCase() === "content-type")?.value || "";
  const kind = SNIFF_TYPES.find(([re]) => re.test(ct))?.[1];
  if (!kind) return;
  // a video/* answer to a script's request is one piece of a stream, not the video: only a media element's own request counts
  if (kind === "media" && d.type !== "media") return;
  await tabsReady;
  const headers = recentHeaders.get(d.requestId);
  addStream(d.tabId, { url: d.url, kind, via: "webRequest:type", frameId: d.frameId, parentFrameId: d.parentFrameId, requestType: d.type, type: ct.slice(0, 80), frameUrl: d.documentUrl || d.originUrl || d.initiator, ...(headers ? { headers, realHeaders: true } : {}) });
}
{
  const filter = { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other"] };
  try {
    // Chrome hides some headers (Cookie, Origin) unless "extraHeaders" is asked for; Firefox does not know that word
    chrome.webRequest.onBeforeSendHeaders.addListener(sniff, filter, ["requestHeaders", "extraHeaders"]);
  } catch {
    chrome.webRequest.onBeforeSendHeaders.addListener(sniff, filter, ["requestHeaders"]);
  }
  try {
    chrome.webRequest.onHeadersReceived.addListener(sniffTypes, filter, ["responseHeaders"]);
  } catch (e) {
    logError("webRequest.onHeadersReceived", e);
  }
}

// ---------------------------------------------------------------------- the desktop app

let appState = { up: false, connected: false, at: 0 };
const appUrl = (path) => `http://127.0.0.1:${settings.appPort}${path}`;

async function app(path, init = {}) {
  await settingsReady;
  const res = await fetch(appUrl(path), { ...init, headers: { "Content-Type": "application/json", ...(init.headers || {}) }, signal: init.signal || AbortSignal.timeout(15000) });
  return res;
}

const browserName = () => {
  const ua = navigator.userAgent;
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand).join(" ");
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Edg\//.test(ua) || /Microsoft Edge/.test(brands)) return "Edge";
  if (/OPR\//.test(ua) || /Opera/.test(brands)) return "Opera";
  if (/Brave/.test(brands) || navigator.brave) return "Brave";
  if (/Vivaldi/.test(ua + brands)) return "Vivaldi";
  return "Chrome";
};

/**
 * May the extension tell the app which version and browser it is (technical data)? Firefox asks the person at install
 * (data_collection_permissions: optional technicalAndInteraction); without a yes the ping says nothing about either, and
 * the app only learns that an extension is there. The other browsers have no such question.
 */
async function technicalDataAllowed() {
  if (!/Firefox\//.test(navigator.userAgent)) return true;
  try {
    return !!(await chrome.permissions.contains({ data_collection: ["technicalAndInteraction"] }));
  } catch {
    return false;
  }
}

async function pingApp() {
  await settingsReady;
  try {
    const res = await fetch(appUrl("/api/ext/ping"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify((await technicalDataAllowed()) ? { version: VERSION, browser: browserName() } : {}),
      signal: AbortSignal.timeout(2500),
    });
    if (res.status === 403 && (await res.json().catch(() => ({})))?.error === "blocked") {
      // the person blocked this Firefox add-on in the app: nothing goes there, and the popup says where to undo it (BUG-208)
      appState = { up: false, blocked: true, connected: false, at: Date.now() };
      return appState;
    }
    if (!res.ok) throw new Error(String(res.status));
    const j = await res.json();
    // paired: false only for a Firefox add-on the person has not allowed in the app yet (it may do nothing paid there)
    appState = { up: true, connected: !!j.connected, paired: j.paired !== false, uiLang: j.uiLang, subtitleLang: j.subtitleLang, version: typeof j.version === "string" ? j.version : undefined, builtAt: typeof j.builtAt === "string" ? j.builtAt : undefined, at: Date.now() };
  } catch {
    appState = { up: false, connected: false, at: Date.now() };
  }
  return appState;
}

const scheduleAlarms = () => {
  chrome.alarms.create("ping", { periodInMinutes: 5, delayInMinutes: 0.1 });
  void pingApp();
};
chrome.runtime.onInstalled.addListener(scheduleAlarms);
chrome.runtime.onStartup.addListener(scheduleAlarms);
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "ping") return;
  void pingApp();
  void reloadIfFilesChanged();
});

/**
 * The unpacked install (Chrome, Edge, Brave, Opera, Vivaldi) runs from a folder the Subtitly app keeps up to date: after
 * an app update the folder holds a newer extension, but the browser goes on running the old one until it is reloaded.
 * When the files on disk say another version than the one running, the extension reloads itself (at most once in two
 * minutes). Never for an install from a store (installType "normal"): a store updates it itself.
 */
async function reloadIfFilesChanged() {
  try {
    const me = await chrome.management?.getSelf?.();
    if (me?.installType !== "development") return;
    const disk = await (await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" })).json();
    if (!disk?.version || disk.version === VERSION) return;
    const { lastReloadAt = 0 } = await chrome.storage.local.get("lastReloadAt");
    if (Date.now() - lastReloadAt < 120000) return;
    await chrome.storage.local.set({ lastReloadAt: Date.now(), reloadedFrom: VERSION, reloadedTo: disk.version });
    chrome.runtime.reload();
  } catch (e) {
    logError("reload check", e);
  }
}
let lastFilesCheck = 0;
setTimeout(() => void reloadIfFilesChanged(), 3000);

// ---------------------------------------------------------------------- finding subtitle sources

/**
 * A GET that tries the given ways of sending cookies in turn. A server that answers "Access-Control-Allow-Origin: *"
 * (many subtitle hosts do) refuses a request that carries cookies when the extension has no access
 * to that site, and a public file needs none: subtitle files go without first ("omit"), playlists with first.
 */
const fetchText = async (url, order = ["include", "omit"]) => {
  let last;
  for (const credentials of Array.isArray(order) ? order : [order]) {
    try {
      // a site that never answers must end in "could not be read", not in a job that works for ever
      const res = await fetch(url, { credentials, signal: AbortSignal.timeout(20000) });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status}`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
};
const fetchSubtitle = (url) => fetchText(url, ["omit", "include"]);

async function manifestOf(t, stream) {
  if (t.manifests.has(stream.url)) return t.manifests.get(stream.url);
  let out = null;
  try {
    const text = await (await fetchText(stream.url)).text();
    if (stream.kind === "hls" && isHlsMaster(text)) out = { kind: "hls", ...parseHlsMaster(text, stream.url) };
    else if (stream.kind === "dash") out = { kind: "dash", sets: parseMpdText(text, stream.url) };
  } catch {
    out = null;
  }
  t.manifests.set(stream.url, out);
  return out;
}

/** Everything the page offers as subtitles, best known language first. */
async function discover(tabId) {
  const t = tab(tabId);
  const cands = [];
  for (const [frameId, f] of t.frames) {
    for (const v of f.videos) for (const tr of v.tracks) cands.push({ kind: "track", frameId, videoId: v.id, index: tr.index, lang: tr.lang, label: tr.label, url: tr.src, auto: false });
  }
  for (const s of t.streams) {
    if (s.kind === "file") cands.push({ kind: "file", lang: s.lang ? norm(s.lang) : guessLangFromUrl(s.url), label: s.label || "", url: s.url, auto: isAutoCaptionName(s.url) });
    else if (s.kind === "hls" || s.kind === "dash") {
      const m = await manifestOf(t, s);
      if (m?.kind === "hls") for (const r of m.media) if (r.type === "SUBTITLES" && r.uri && !r.forced) cands.push({ kind: "hls", lang: r.lang || "", label: r.name || "", url: r.uri, headers: s.headers, auto: false });
      if (m?.kind === "dash") for (const set of m.sets) cands.push({ kind: "dash", lang: set.lang, label: set.label, url: set.urls[0], urls: set.urls, mime: set.mime, headers: s.headers, auto: false });
    }
  }
  if (/^https?:\/\/(www\.|m\.)?youtube\.com\/watch/.test(t.url)) {
    try {
      const html = await (await fetchText(t.url)).text();
      for (const c of parseYoutubeCaptionTracks(html)) cands.push({ kind: "youtube", lang: c.lang, label: c.name, url: c.baseUrl, auto: c.auto });
    } catch {
      /* the app can still do it through yt-dlp */
    }
  }
  // the same subtitle file is often seen twice: as the video's <track> and again as a request the page made
  const seen = new Set();
  return cands.filter((c) => !c.url || (!seen.has(c.url) && !!seen.add(c.url)));
}

const parseAny = (text, hint = "") => {
  if (/<tt\b|<\?xml/i.test(text.slice(0, 400)) && /<p\b/.test(text)) return parseTtml(text);
  return parseSubtitles(text, hint);
};

/**
 * The subtitle sites put an advertisement into the files they host ("Please rate this subtitle at www.osdb.link/...", a 60-second cue at the end,
 * "Downloaded from ...", "Subtitles by ..."): a track that comes with the page has it too, and it would be shown, used as a timing reference
 * and sent to be translated (and paid for). The same cleaning as for files found by title; a track is never cleaned down to nothing.
 */
function cleanPageCues(cues) {
  try {
    const r = cleanCues(cues);
    return r.cues.length >= Math.min(8, cues.length) ? r.cues : cues;
  } catch {
    return cues;
  }
}

async function readCues(c, session) {
  if (c.kind === "track") {
    // The extension itself asks first: it may read any site it has been given access to (players often keep their subtitle
    // files on another domain). Without that access a public file is still readable when the request carries no cookies.
    try {
      const buf = new Uint8Array(await (await fetchSubtitle(c.url)).arrayBuffer());
      const cues = parseAny(decodeSubtitleBytes(buf), c.url);
      if (cues.length) return cues;
    } catch (e) {
      logError("track from the extension", e);
    }
    // The page's own request: the way for a file that needs the page's login. Last, the browser's own copy: the cues the
    // browser loaded for the <track> element (no request of ours, so no permission and no cross-site rule is in the way).
    const target = { frameId: c.frameId };
    const r = await chrome.tabs.sendMessage(session.tabId, { type: "fetchTrack", id: c.videoId, index: c.index }, target).catch(() => null);
    if (r?.text) {
      const cues = parseAny(r.text, c.url);
      if (cues.length) return cues;
    }
    const own = await chrome.tabs.sendMessage(session.tabId, { type: "trackCues", id: c.videoId, index: c.index }, target).catch(() => null);
    if (own?.vtt) {
      const cues = parseAny(own.vtt, "x.vtt");
      if (cues.length) return cues;
    }
    throw new Error(own?.error || r?.error || "track unreadable");
  }
  if (c.kind === "file") {
    const buf = new Uint8Array(await (await fetchSubtitle(c.url)).arrayBuffer());
    return parseAny(decodeSubtitleBytes(buf), c.url);
  }
  if (c.kind === "hls") {
    const media = parseHlsMedia(await (await fetchText(c.url)).text(), c.url);
    const all = [];
    let done = 0;
    const queue = [...media.segments];
    const worker = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        try {
          const text = await (await fetchSubtitle(s.uri)).text();
          all.push(...parseAny(text, s.uri));
        } catch {
          /* a missing segment only leaves a gap */
        }
        done += 1;
        step(session, "read", "active", { key: "popup.step.read", progress: done / media.segments.length });
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return dedupe(all);
  }
  if (c.kind === "dash") {
    const parts = [];
    for (const u of (c.urls || [c.url]).slice(0, 1200)) {
      try {
        parts.push(...parseAny(await (await fetchSubtitle(u)).text(), u));
      } catch {
        /* skip */
      }
    }
    return dedupe(parts);
  }
  if (c.kind === "youtube") return readYoutube(c, session);
  throw new Error(`unknown source ${c.kind}`);
}

/**
 * YouTube's own captions of the video (free). YouTube now hands most of them out only with a token its player makes
 * ("exp=xpe" in the track's address): asked without it, the answer is empty. So, in this order:
 *   1. the track's address with the token of a caption request the page's own player made (the token is for the video,
 *      so it serves every track of it), asked from the page itself (its cookies), then from here;
 *   2. the track's address as it is (videos whose captions need no token);
 *   3. the Subtitly app, which reads them with yt-dlp.
 * Nothing found: the person is told to turn YouTube's own captions on once (the player then makes the token), or to
 * start the app.
 */
async function readYoutube(c, session) {
  const caught = await withTimeout(chrome.tabs.sendMessage(session.tabId, { type: "captionFetches" }, { frameId: 0 }), 3000).catch(() => null);
  const tokens = [...new Set((caught?.urls || []).map((u) => withTokenOf(c.url, u)).filter(Boolean))];
  const pageUrl = tab(session.tabId)?.url;
  const viaTheApp = appState.up && appState.paired !== false && pageUrl;
  // the player made a token: YouTube answers at once. No token: YouTube answers the address empty (it wants the token
  // since 2025), so the app's yt-dlp goes first (a few seconds) and the plain address is only the last try.
  if (tokens.length) {
    const cues = await youtubeDirect(tokens, session);
    if (cues) return cues;
  }
  if (viaTheApp) {
    let cues = await youtubeViaApp(pageUrl, c);
    // YouTube turns a reader away now and then (a bot check, a refused file): a human track is asked for once more
    // before anything else is tried (BUG-204: a slow or refused first run fell through to the paid way)
    if (!cues && !c.auto) {
      await new Promise((r) => setTimeout(r, 1500));
      cues = await youtubeViaApp(pageUrl, c, true);
    }
    if (cues) return cues;
  }
  const cues = await youtubeDirect([c.url], session);
  if (cues) return cues;
  throw Object.assign(new Error("empty captions"), { code: "ytCaptions" });
}

/** A promise that gives up after `ms` (a page that never answers a message must not hold the whole ladder). */
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timed out")), ms))]);

/** The track's addresses asked from the page (its cookies), then from here: json3 first, WebVTT second. */
async function youtubeDirect(bases, session) {
  for (const base of bases) {
    for (const fmt of ["json3", "vtt"]) {
      const u = withParam(base, "fmt", fmt);
      const here = await withTimeout(chrome.tabs.sendMessage(session.tabId, { type: "fetchHere", url: u }, { frameId: 0 }), 8000).catch(() => null);
      let text = here?.text || "";
      if (!text.trim()) {
        try {
          const res = await fetch(u, { credentials: "include", signal: AbortSignal.timeout(8000) });
          text = res.ok ? await res.text() : "";
        } catch {
          text = "";
        }
      }
      if (!text.trim()) continue;
      try {
        const cues = fmt === "json3" ? parseJson3(JSON.parse(text)) : parseAny(text, "x.vtt");
        if (cues.length) return cues;
      } catch {
        /* the next way */
      }
    }
  }
  return null;
}

// one yt-dlp read per video, language and kind at a time: the same track asked twice (the ladder, a version list) shares it
const appCaptionReads = new Map();
/** The app reads the track with yt-dlp. null when it cannot (the answer is kept a few minutes either way). */
function youtubeViaApp(pageUrl, c, fresh = false) {
  const key = `${pageUrl}|${norm(c.lang)}|${c.auto ? "auto" : "human"}`;
  if (fresh) appCaptionReads.delete(key);
  const hit = appCaptionReads.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.p;
  const p = (async () => {
    try {
      const r = await app("/api/ext/page-track", { method: "POST", body: JSON.stringify({ pageUrl, lang: c.lang, auto: !!c.auto }), signal: AbortSignal.timeout(90000) });
      const j = r.ok ? await r.json() : null;
      if (j?.problem) logError("page-track", new Error(String(j.problem)));
      if (Array.isArray(j?.cues) && j.cues.length) return j.cues.map((x, i) => ({ id: i + 1, start: x.start, end: x.end, text: x.text }));
    } catch (e) {
      logError("page-track", e);
    }
    return null;
  })();
  appCaptionReads.set(key, { at: Date.now(), p });
  // a failure is not remembered for long: the next press asks again
  void p.then((v) => {
    if (!v) setTimeout(() => appCaptionReads.get(key)?.p === p && appCaptionReads.delete(key), 15_000);
  });
  if (appCaptionReads.size > 50) appCaptionReads.delete(appCaptionReads.keys().next().value);
  return p;
}

function dedupe(cues) {
  const seen = new Set();
  const out = [];
  for (const c of cues.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const key = `${c.start}|${c.end}|${c.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...c, id: out.length + 1 });
  }
  return out;
}

// ---------------------------------------------------------------------- what the page says about its video

/** The language the page says it is written in (<html lang>): the app reads a non-English title through Wikidata with it. */
function pageLangOf(t) {
  const l = String(t.meta?.lang || "").trim().split(/[-_]/)[0].toLowerCase();
  return /^[a-z]{2,3}$/.test(l) ? { pageLang: l } : {};
}

/** Title, season, episode and year of the video: what the page says, or what the person corrected it to. */
function pageOf(t) {
  const o = t.override;
  if (o) {
    const kind = o.season !== undefined && o.episode !== undefined ? "episode" : o.title ? "movie" : "unknown";
    return { title: o.title, ...(o.year !== undefined ? { year: o.year } : {}), ...(o.season !== undefined ? { season: o.season } : {}), ...(o.episode !== undefined ? { episode: o.episode } : {}), kind, from: "edited", edited: true };
  }
  return { ...understandPage(metaOf(t)), edited: false };
}

/** Everything the page says about its video: the top page's tab title, headings and JSON-LD, and the player's own text from whichever frame has it. */
function metaOf(t) {
  const meta = { ...t.meta, title: t.meta?.title || t.title, url: t.url };
  const imdb = new Set(meta.imdb || []);
  for (const f of t.frames.values()) {
    if (!meta.overlay && f.meta?.overlay) meta.overlay = f.meta.overlay;
    for (const id of f.meta?.imdb || []) imdb.add(id);
  }
  meta.imdb = [...imdb];
  return meta;
}

/** The titles to search for, best first: what the person typed (only that), or what the page and its player say. */
function candidatesOf(t) {
  const o = t.override;
  if (o) return [{ title: o.title, ...(o.year !== undefined ? { year: o.year } : {}), ...(o.season !== undefined ? { season: o.season } : {}), ...(o.episode !== undefined ? { episode: o.episode } : {}), via: "edited" }];
  const meta = metaOf(t);
  const page = understandPage(meta);
  const list = titleCandidates(meta, page);
  if (list[0] && page.imdbId) list[0].imdbId = page.imdbId;
  return list;
}

function cleanOverride(p) {
  const int = (v, hi) => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 0 && n <= hi ? n : undefined;
  };
  const title = String(p?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  return { title, season: int(p?.season, 99), episode: int(p?.episode, 999), year: int(p?.year, 2100) };
}

// ---------------------------------------------------------------------- a session = one video, one language

function publicSession(s) {
  if (!s) return null;
  const { cancelled, decide, extra, signal, restore, ...rest } = s;
  void cancelled;
  void decide;
  void signal;
  void restore;
  return { ...rest, extraRunning: !!extra?.running };
}

function step(s, id, state, detail) {
  const st = s.steps.find((x) => x.id === id);
  if (!st) return;
  st.state = state;
  if (detail !== undefined) st.detail = detail;
}

/** The "searching the sites by title" step appears only when that search really runs. */
function ensureStep(s, id, afterId) {
  if (s.steps.some((x) => x.id === id)) return;
  const at = s.steps.findIndex((x) => x.id === afterId);
  s.steps.splice(at + 1, 0, { id, state: "pending" });
}

/** Map whatever was thrown to a code the popup explains in plain words. */
/** The codes the popup has words for ("popup.err.<code>"): anything else (a Node error code, a made-up one) is "generic", never a raw key. */
const KNOWN_ERRORS = new Set(Object.keys(STRINGS.en).filter((k) => k.startsWith("popup.err.")).map((k) => k.slice("popup.err.".length)));

function errorCodeOf(e) {
  if (e?.code && typeof e.code === "string") return KNOWN_ERRORS.has(e.code) ? e.code : "generic";
  if (e?.status === 401 || e?.status === 403) return "badKey";
  if (e?.status === 402) return "noCredit";
  return "generic";
}

function fail(s, code, detail, extra = {}) {
  s.status = "error";
  s.error = { code, ...(detail ? { detail: String(detail).slice(0, 200) } : {}), ...extra };
  logError(`session: ${code}`, detail || code);
  for (const st of s.steps) if (st.state === "active") st.state = "pending";
  persistSession(s);
}

/** The language of the subtitles: the person's choice, else the app's setting, else the browser's own language (never a fixed one). */
const effectiveLang = () => settings.lang || appState.subtitleLang || (navigator.language || "en").toLowerCase().split(/[-_]/)[0];
let keepAlive;
const touchKeepAlive = () => {
  clearInterval(keepAlive);
  if ([...sessions.values()].some((s) => s.status === "working" || s.status === "confirm")) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
};

const stopped = (s) => s.cancelled || s.extra?.cancelled;

async function startSession(tabId, sel) {
  await settingsReady;
  await pingApp();
  const prev = sessions.get(tabId);
  if (prev) {
    prev.cancelled = true;
    prev.decide?.(false);
  }
  // switching from subtitles that are on the video: if the person says no to a price, those stay
  const restore = prev?.status === "ready" && (sel.cacheId || sel.sourceId || sel.titlePick) ? prev : undefined;
  const s = {
    tabId,
    frameId: sel.frameId,
    videoId: sel.videoId,
    lang: sel.lang || effectiveLang(),
    status: "working",
    steps: [
      { id: "find", state: "active" },
      { id: "read", state: "pending" },
      { id: "translate", state: "pending" },
      { id: "ready", state: "pending" },
    ],
    path: null,
    via: null,
    costUsd: 0,
    costKnown: true,
    error: null,
    overlayOn: true,
    startedAt: Date.now(),
    cancelled: false,
    jobId: null,
    cueCount: 0,
    confirm: null,
    shiftMs: 0,
    timing: null,
    titleInfo: null,
    notice: null,
    restore,
  };
  sessions.set(tabId, s);
  touchKeepAlive();
  void run(s, sel).catch((e) => fail(s, errorCodeOf(e), e?.message || e)).finally(touchKeepAlive);
  return publicSession(s);
}

const videoDuration = (t, s) => t.frames.get(s.frameId)?.videos.find((v) => v.id === s.videoId)?.duration || 0;
/** Is the video protected by DRM? Its sound then cannot be listened to (by the app or anyone): no "from the sound", no sound sync. */
const isDrm = (t, s) => {
  const f = t.frames.get(s.frameId);
  return !!(f?.videos.find((v) => v.id === s.videoId)?.drm || (f?.eme?.length && f.videos.some((v) => v.srcKind === "blob")));
};
const isPageJobUrl = (u) => /^https?:\/\/(www\.|m\.)?(youtube\.com\/watch|youtu\.be\/|vimeo\.com\/|dailymotion\.com\/|twitch\.tv\/)/i.test(u);

/**
 * How much a video looks like the page's main video, for the order of the list (the first one is the default): subtitle
 * tracks and a real length count most, a short clip (an advert before the film, BUG-206) counts against, playing and
 * being on screen count a little. Ties go to the bigger picture.
 */
const mainScore = (v) => ((v.tracks?.length || v.pageTracks) > 0 ? 4 : 0) + (v.duration >= 120 ? 2 : v.duration > 0 && v.duration < 60 ? -2 : 0) + (v.playing ? 1 : 0) + (v.visible ? 1 : 0);
const cueLength = (cues) => (cues.length ? Math.max(...cues.map((c) => c.end)) / 1000 : 0);

/** About what a paid step costs: the app's own table when it is there, the same list prices otherwise. */
async function priceOf(kind, durationSec) {
  const known = durationSec > 30;
  const sec = known ? durationSec : 7200;
  if (appState.up) {
    try {
      const res = await app("/api/ext/estimate", { method: "POST", body: JSON.stringify({ route: kind, durationSec: sec }), signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const j = await res.json();
        const maxUsd = typeof j.maxUsd === "number" && j.maxUsd > 0 ? j.maxUsd : atMostUsd(j.usd);
        return { usd: j.usd, eur: j.eur, maxUsd, maxEur: maxUsd * EUR_PER_USD, assumed: !known };
      }
    } catch {
      /* the local figure below */
    }
  }
  const usd = (sec / 3600) * OWN_USD_PER_HOUR[kind];
  const maxUsd = atMostUsd(usd);
  return { usd, eur: usd * EUR_PER_USD, maxUsd, maxEur: maxUsd * EUR_PER_USD, assumed: !known };
}

/** Show the price and wait for the person's answer. Nothing paid runs before this returns true. */
async function askConsent(s, kind, durationSec, extra = {}, given = undefined) {
  const price = given ?? (await priceOf(kind, durationSec));
  if (stopped(s)) return false;
  s.status = "confirm";
  s.confirm = { kind, ...price, ...extra };
  s.asked = { kind, ...(extra.from ? { from: extra.from } : {}) };
  touchKeepAlive();
  const ok = await new Promise((resolve) => (s.decide = resolve));
  s.decide = null;
  s.confirm = null;
  // the yes goes to the app WITH the price it was given for: the app runs the paid step only for about that price (N1)
  // (for the most it can come to: the card shows "about X, at most Y", BUG-213)
  if (ok && !stopped(s)) s.approvedUsd = price.maxUsd ?? price.usd;
  if (!ok || stopped(s)) {
    if (!s.cancelled) {
      // "not now": nothing was spent; the subtitles that were on the video stay, or the popup goes back to the start
      if (s.restore && sessions.get(s.tabId) === s) {
        s.restore.cancelled = false;
        sessions.set(s.tabId, s.restore);
      }
      s.status = "idle";
      s.cancelled = true;
      persistSession(sessions.get(s.tabId));
    }
    touchKeepAlive();
    return false;
  }
  s.status = "working";
  touchKeepAlive();
  return true;
}

// ---------------------------------------------------------------------- the title search (through the app)

/** The page's own track to time a found file against: the first readable one, manual captions before automatic ones. */
async function referenceFor(s, cands, cache, t) {
  // The wanted language first, then English, then the rest (manual captions before automatic ones). A track that was found not
  // to belong to this video is no reference for anything: on a site with a hundred tracks some are for another episode (a real
  // site served the Bulgarian track of S02E09 for S02E08), so each is checked against the subtitle sites' files before it is used.
  const rank = (c) => (norm(c.lang) === norm(s.lang) ? 0 : norm(c.lang) === "en" ? 1 : 2);
  const order = [...cands.filter((c) => !c.auto), ...cands.filter((c) => c.auto)].sort((a, b) => rank(a) - rank(b)).slice(0, 6);
  let unjudged = null;
  for (const c of order) {
    let cues;
    try {
      cues = await cachedRead(s, c, cache);
    } catch {
      continue; // the next one
    }
    if (cues.length < 25) continue;
    const check = t ? await checkTrack(s, t, c, cues, { cands, cache }) : { verdict: "unchecked" };
    if (stopped(s)) return null;
    if (check.verdict === "mismatch") continue;
    if (check.verdict === "match") return cues;
    unjudged ??= cues; // could not be compared: usable, but a track that was judged right is better
  }
  return unjudged;
}

async function cachedRead(s, c, cache) {
  const id = candidateId(c);
  if (!cache.has(id)) {
    const cues = cleanPageCues(await readCues(c, s));
    // the thumbnail strip of a seek bar is a WebVTT file of picture addresses: not subtitles (BUG-212)
    cache.set(id, isPictureTrack(cues) ? [] : cues);
  }
  const cues = cache.get(id);
  // a file that names no language (film.vtt, film.asr.srt): its own text says which it is (BUG-211: English text was
  // offered for a paid translation into English)
  if (!c.lang && cues.length) c.lang = textLang(cues);
  return cues;
}

/** The language a track's own text is in ("" when it cannot be told). */
function textLang(cues) {
  try {
    const g = detectLanguage(cues.slice(0, 400).map((x) => x.text).join("\n"));
    return g && g.confidence >= 0.2 ? g.lang : "";
  } catch {
    return "";
  }
}

/** Ask the app to search the subtitle sites for this page's video. Never throws: null means "nothing to go on". */
async function titleFind(s, t, cands, cache, extra = {}) {
  const list = candidatesOf(t);
  if (!list.length || !appState.up) return null;
  ensureStep(s, "title", "find");
  step(s, "title", "active");
  // A page track is a poor clock: it is for some release, the stream is another (one real site's own English tracks sat 0 s, -0.2 s and
  // +4.6 s from the HDTV timing while its stream spoke 3.3 s later). When the stream can be listened to, the sound times the
  // found file instead (see soundSync) and no page track is sent as the reference.
  const listenable = !extra.noReference && appState.up && !isDrm(t, s) && !!(await streamFor(s, t));
  const ref = extra.noReference || listenable ? null : await referenceFor(s, cands, cache, t);
  // a pick, a preview list or "the next one" belongs to the search that already found something: same title again
  const again = extra.pick || extra.previews ? t.titleResult?.page : null;
  const attempts = again ? [again] : list;
  const tried = [];
  let res = null;
  let used = attempts[0];
  for (const cand of attempts) {
    const body = {
      title: cand.title,
      ...(cand.year ? { year: cand.year } : {}),
      ...(cand.season !== undefined ? { season: cand.season } : {}),
      ...(cand.episode !== undefined ? { episode: cand.episode } : {}),
      ...(cand.imdbId ? { imdbId: cand.imdbId } : {}),
      lang: s.lang,
      ...pageLangOf(t),
      ...(videoDuration(t, s) > 30 ? { durationSec: videoDuration(t, s) } : {}),
      ...(ref ? { reference: ref.slice(0, 8000).map((c) => [c.start, c.end, c.text.length]) } : {}),
      ...(extra.pick ? { pick: extra.pick } : {}),
      ...(extra.previews ? { previews: extra.previews } : {}),
    };
    let r1 = null;
    try {
      const r = await app("/api/ext/find-by-title", { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(150000) });
      r1 = r.ok ? await r.json() : null;
    } catch (e) {
      logError("find-by-title", e);
      r1 = null;
    }
    if (stopped(s)) return null;
    tried.push({ title: cand.title, ...(cand.season !== undefined ? { season: cand.season } : {}), ...(cand.episode !== undefined ? { episode: cand.episode } : {}), via: cand.via });
    res = r1;
    used = cand;
    // go on to the next way of reading the page only when the sites answered and had nothing for this one
    const nothing = r1 && r1.outcome === "nothing-found" && !(r1.candidates || []).length && !r1.chosen;
    if (!nothing) break;
  }
  step(s, "title", "done");
  if (res && res.outcome !== "disabled") {
    t.titleResult = { at: Date.now(), page: used, tried, outcome: res.outcome, candidates: res.candidates || [], sources: res.sources || [], hadReference: !!ref };
  } else if (tried.length) {
    t.titleResult = { ...(t.titleResult || {}), at: Date.now(), page: used, tried, outcome: res?.outcome || "unreachable", candidates: [], sources: [], hadReference: !!ref };
  }
  return res && res.outcome !== "disabled" ? res : null;
}

/**
 * Is a subtitle track that came with the page really for this video? A site can serve the track of another episode (the owner saw
 * subtitles about another part of the story). The app compares it, for free, with the files the subtitle sites hold for the same
 * title: by timing (two tracks of one video are silent and talking at the same moments in any language) and, in the same language,
 * by wording. Returns { verdict: "match" | "mismatch" | "unchecked", ... }; never throws; an app that cannot answer means "unchecked".
 */
async function checkTrack(s, t, c, cues, ctx) {
  const id = candidateId(c);
  t.trackChecks ??= new Map();
  if (t.trackChecks.has(id)) return t.trackChecks.get(id);
  // YouTube's caption list is the video's own: no track of it can be for another video, and reading its other languages
  // to compare (each one a yt-dlp run in the app) only kept people waiting (BUG-204)
  if (c.kind === "youtube") {
    const own = { verdict: "unchecked", reason: "own" };
    t.trackChecks.set(id, own);
    return own;
  }
  let out = { verdict: "unchecked", reason: appState.up ? "short" : "app" };
  const page = pageOf(t);
  // a track with fewer than 25 lines, or less than two minutes of them, has too little timing to compare (nothing is asked of the app)
  const span = cues.length ? Math.max(...cues.map((x) => x.end)) - Math.min(...cues.map((x) => x.start)) : 0;
  const checkable = appState.up && !isPageJobUrl(t.url) && page.kind !== "unknown" && cues.length >= 25 && span >= 120000;
  if (checkable) {
    try {
      const track = { lang: norm(c.lang) || undefined, cues: cues.slice(0, 8000).map((x) => ({ start: x.start, end: x.end, text: String(x.text || "").slice(0, 300) })) };
      for (const cand of candidatesOf(t).slice(0, 2)) {
        const body = {
          title: cand.title,
          ...(cand.year ? { year: cand.year } : {}),
          ...(cand.season !== undefined ? { season: cand.season } : {}),
          ...(cand.episode !== undefined ? { episode: cand.episode } : {}),
          ...(cand.imdbId ? { imdbId: cand.imdbId } : {}),
          lang: s.lang,
          ...pageLangOf(t),
          ...(videoDuration(t, s) > 30 ? { durationSec: videoDuration(t, s) } : {}),
          track,
        };
        const r = await app("/api/ext/verify-track", { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(150000) });
        if (stopped(s)) return out;
        if (!r.ok) break; // an older app has no such question: nothing could be checked
        const j = await r.json();
        out = { verdict: j.verdict, reason: j.reason, checked: j.checked || 0, ...(j.best ? { confidence: j.best.confidence, offsetMs: j.best.offsetMs, ...(j.best.textOverlap !== undefined ? { textOverlap: j.best.textOverlap } : {}) } : {}), ...(j.against ? { against: j.against } : {}) };
        if (j.checked > 0) break;
      }
    } catch (e) {
      logError("verify-track", e);
    }
  }
  // The sites could not be asked (the app is not running) or had nothing to compare with: the page's OTHER tracks are the next
  // best witnesses. A site that serves the wrong episode's track in one language often serves thirty-odd tracks in another that
  // agree with each other and not with it.
  if (out.verdict === "unchecked" && ctx) {
    const peers = await peerCheck(s, c, cues, ctx);
    if (peers.verdict !== "unchecked") out = peers;
    else if (!appState.up) out = { ...out, reason: "app" };
  }
  t.trackChecks.set(id, out);
  return out;
}

/**
 * Compare a page track with the page's other tracks (each read as for any use). It is judged wrong only when the others agree with
 * each other (there is a consensus) and it agrees with none of them; it is judged right when it agrees with one of them. Fewer than
 * three other readable tracks, or no consensus: no verdict.
 */
async function peerCheck(s, c, cues, { cands, cache }) {
  const lang = norm(s.lang);
  const rank = (x) => (norm(x.lang) === lang ? 0 : norm(x.lang) === "en" ? 1 : 2);
  const others = cands.filter((x) => !x.auto && candidateId(x) !== candidateId(c)).sort((a, b) => rank(a) - rank(b));
  // the same file listed twice (a <track> and an entry of the player's list) is one witness, not two
  const signature = (cs) => `${cs.length}|${cs[0]?.start}|${cs[cs.length >> 1]?.text}|${cs[cs.length - 1]?.end}`;
  const seen = new Set([signature(cues)]);
  const peers = [];
  for (const o of others) {
    if (peers.length >= 4 || stopped(s)) break;
    try {
      // an extra witness is never worth waiting for: a slow or hanging file is skipped
      const pc = await Promise.race([cachedRead(s, o, cache), new Promise((_, no) => setTimeout(() => no(new Error("timed out")), 8000))]);
      if (!usableReference(pc) || seen.has(signature(pc))) continue;
      seen.add(signature(pc));
      peers.push({ key: candidateId(o), lang: norm(o.lang) || undefined, cues: pc, exact: true });
    } catch {
      /* the next one */
    }
  }
  if (peers.length < 3) return { verdict: "unchecked", reason: "no-peers" };
  const mine = verifyTrack(cues, norm(c.lang) || undefined, peers);
  const agreeing = mine.results.filter((r) => r.confidence >= 0.65).length;
  if (mine.verdict === "match") return { verdict: "match", reason: "peers", basis: "peers", checked: peers.length, confidence: mine.best?.confidence, ...(mine.best?.textOverlap !== undefined ? { textOverlap: mine.best.textOverlap } : {}) };
  if (agreeing > 0) return { verdict: "unchecked", reason: "no-peers" };
  // is there a consensus among the others? Some pair of them agrees (a site's list holds wrong ones too: one real S02E08 list had
  // an episode of another series among its English tracks, so "the first against the rest" is not enough)
  let consensus = false;
  for (let i = 0; i < peers.length - 1 && !consensus; i++) consensus = verifyTrack(peers[i].cues, peers[i].lang, peers.slice(i + 1)).results.some((r) => r.confidence >= 0.65);
  if (!consensus) return { verdict: "unchecked", reason: "no-consensus" };
  return { verdict: "mismatch", reason: "peers", basis: "peers", checked: peers.length };
}

/** The stream the page plays, as the app can read it: address and the player's headers. null when none was seen. */
async function streamFor(s, t) {
  let stream = await resolveStream(t, s.frameId);
  if (!stream && !s.streamAsked) {
    // none seen yet (the player had not asked for its stream when this was pressed, or the background just restarted): the frames say it again
    s.streamAsked = true;
    await recapture(s.tabId, true);
    stream = await resolveStream(t, s.frameId);
  }
  if (!stream) return null;
  const body = bodyForStream({ ...stream, frameUrl: stream.frameUrl || t.url }, s, "");
  return { url: body.streamUrl, headers: body.headers };
}

/**
 * Time a plan's subtitles to the sound of the page's own stream (free: the app decodes about four minutes of its audio).
 * A subtitle file found by title is timed for some release, the stream is another. Without a stream, or when the sound
 * cannot be matched, the file stays as found and the early / later buttons are offered: a shift derived from a page track
 * (whose own timing is unknown) is never presented as checked.
 */
async function soundSync(s, t, plan) {
  if (!plan || !plan.cues?.length || !appState.up) return plan;
  let stream = null;
  try {
    stream = await streamFor(s, t);
  } catch (e) {
    logError("stream for sound sync", e);
  }
  const uncertain = (p) => (p.timing && p.timing.basis === "reference" ? { ...p, timing: { ...p.timing, kind: "uncertain", uncertain: true } } : p);
  if (!stream || isDrm(t, s)) return uncertain(plan);
  ensureStep(s, "sync", "title");
  step(s, "sync", "active");
  try {
    const r = await app("/api/ext/sync-stream", {
      method: "POST",
      // pageUrl: the top-level page (the app allows a stream on a private address only when that page is on the same host)
      body: JSON.stringify({ stream, pageUrl: /^https?:/.test(t.url || "") ? t.url : undefined, durationSec: videoDuration(t, s) > 30 ? videoDuration(t, s) : undefined, cues: plan.cues.map((c) => ({ start: c.start, end: c.end, text: String(c.text || "").slice(0, 300) })) }),
      signal: AbortSignal.timeout(200000),
    });
    if (stopped(s)) return plan;
    const j = r.ok ? await r.json() : null;
    step(s, "sync", "done");
    if (j && j.basis === "sound") {
      const cues = j.cues.map((c, i) => ({ id: i + 1, ...c }));
      return { ...plan, cues, timing: { kind: j.alreadyInSync ? "in-sync" : "adjusted", basis: "sound", uncertain: j.level === "low", offsetMs: j.offsetMs, confidence: j.confidence } };
    }
  } catch (e) {
    logError("sync-stream", e);
    step(s, "sync", "done");
  }
  return uncertain(plan);
}

/** A plan from the search's chosen file. */
function titlePlan(res) {
  const ch = res.chosen;
  return {
    cues: ch.cues.map((c, i) => ({ id: i + 1, ...c })),
    path: "title",
    sourceId: `title:${ch.id}`,
    sourceLang: ch.lang,
    from: ch.lang,
    translate: ch.needsTranslation,
    titleInfo: { id: ch.id, site: ch.site, name: ch.name, ...(ch.pageUrl ? { pageUrl: ch.pageUrl } : {}) },
    timing: { kind: ch.timing, basis: ch.timingBasis, uncertain: !!ch.timingUncertain, ...(ch.offsetMs !== undefined ? { offsetMs: ch.offsetMs } : {}), ...(ch.confidence !== undefined ? { confidence: ch.confidence } : {}) },
  };
}

const enFirst = (a, b) => Number(norm(b.lang) === "en") - Number(norm(a.lang) === "en");

// ---------------------------------------------------------------------- the ladder

async function run(s, sel) {
  // the app may have been quit a moment ago: ask again before anything depends on it
  if (Date.now() - appState.at > 3000) await pingApp();
  const t = tab(s.tabId);
  const title = (t.title || "video").replace(/\s*[-|–]\s*YouTube\s*$/i, "").slice(0, 200);
  const cache = new Map();
  const cands = sel.userCues ? [] : await discover(s.tabId);
  if (s.cancelled) return;
  step(s, "find", "done");

  // a version already made for this page: switching to it costs nothing and needs no question
  if (sel.cacheId && t.versions.has(sel.cacheId)) return present(s, t.versions.get(sel.cacheId));

  // 1. the person's own choice, or the automatic ladder
  // automatic captions (made by a machine) say so in the popup: "auto"
  const pageTrack = async (c, cues, translate, check) => ({ cues, path: c.auto ? "auto" : c.kind, sourceId: candidateId(c), sourceLang: c.lang || "", from: c.lang || undefined, translate, ...(check ? { trust: check } : {}) });
  const readOne = async (c) => {
    s.path = c.kind;
    step(s, "read", "active");
    try {
      const cues = await cachedRead(s, c, cache);
      return cues.length ? cues : null;
    } catch (e) {
      logError(`reading ${c.kind} ${urlLine(c.url || "")}`, e);
      if (e?.code) s.readError = e.code;
      return null;
    }
  };
  let plan;
  if (sel.userCues) {
    plan = { cues: sel.userCues, path: "userFile", sourceId: "userFile", sourceLang: sel.userLang || "", from: sel.userLang || undefined, translate: sel.userLang !== s.lang };
  } else if (sel.listen) {
    plan = { listen: true };
  } else if (sel.titlePick) {
    const res = await titleFind(s, t, cands, cache, { pick: [sel.titlePick] });
    if (stopped(s)) return;
    if (!res?.chosen) return fail(s, "titleGone");
    plan = await soundSync(s, t, titlePlan(res));
  } else if (sel.sourceId && pickById(cands, sel.sourceId, s.lang)) {
    // a version the person chose is used as chosen and never swapped for another
    const picked = pickById(cands, sel.sourceId, s.lang);
    const cues = await readOne(picked.cand);
    if (stopped(s)) return;
    if (!cues) return fail(s, "noCaptions");
    plan = await pageTrack(picked.cand, cues, picked.translate);
  } else {
    plan = await ladder(s, t, cands, cache, sel, pageTrack, readOne);
    if (stopped(s)) return;
  }

  if (plan.needApp) return fail(s, "needApp");
  if (plan.failCode) return fail(s, plan.failCode);
  // the popup says it before any price is asked: the page's own subtitles were for another video
  s.trust = trustOf(t, plan);
  if (plan.none) {
    const p = pageOf(t);
    // what was searched, as data: the popup writes it out in the person's language ("Mr. Robot · season 2 · episode 8")
    const tried = t.titleResult?.tried?.length ? t.titleResult.tried : [{ title: p.title, ...(p.season !== undefined ? { season: p.season } : {}), ...(p.episode !== undefined ? { episode: p.episode } : {}), via: "page" }];
    return fail(s, p.title ? "titleNone" : "noTitle", "", p.title ? { tried } : {});
  }

  // 2. the sound: the app listens (paid, after the price was shown and agreed)
  let cues;
  if (plan.listen) {
    // a protected video: nobody can listen to it; what is possible is said plainly (title search, a file, the page's captions)
    if (isDrm(t, s)) return fail(s, "drm");
    // the platform's own captions exist but would not come (YouTube without its token): say that, not "start the app to listen"
    if (!appState.up && s.readError === "ytCaptions") return fail(s, "ytCaptions");
    if (!appState.up) return fail(s, "needApp");
    if (!appState.connected) return fail(s, "needAppKey");
    if (!appState.paired) return fail(s, "pair");
    const body = await listenBodyFor(s.tabId, t, s, title);
    if (!body) return fail(s, "noStream");
    if (!(await askConsent(s, "listen", videoDuration(t, s)))) return;
    s.path = "listen";
    s.via = "app";
    s.sourceId = "ai:listen";
    step(s, "read", "active");
    cues = await viaApp(s, body);
    if (!cues) return;
    plan = { cues, path: "listen", sourceId: "ai:listen", sourceLang: "", translated: true, ai: true };
  } else {
    // 3. a file in another language is translated (paid, price first); one in the wanted language is used as it is
    cues = plan.cues;
    s.path = plan.path;
    step(s, "read", "done");
    s.sourceId = plan.sourceId;
    s.sourceLang = plan.sourceLang || "";
    s.translated = !!plan.translate;
    if (plan.translate) {
      if (!(appState.up && appState.connected) && !settings.orKey) return fail(s, "noKey");
      if (appState.up && appState.connected && !appState.paired && !settings.orKey) return fail(s, "pair");
      // priced by what the app charges by: the longer of the video and the subtitles (their last line), so the yes covers it
      if (!(await askConsent(s, "translate", Math.max(videoDuration(t, s), cueLength(cues)), { from: plan.sourceLang || "" }))) return;
      step(s, "translate", "active");
      cues = await translateFor(s, cues, plan.from, title);
      step(s, "translate", "done");
    } else {
      step(s, "translate", "done", { key: "popup.path.same" });
      s.via = null;
    }
    plan = { ...plan, cues, translated: !!plan.translate };
  }
  if (stopped(s)) return;
  const entry = { ...plan, id: plan.sourceId };
  t.versions.set(`${entry.sourceId}|${s.lang}`, entry);
  return present(s, entry);
}

/** The steps of the automatic ladder, cheapest first. Returns a plan: { cues, ... } | { listen: true } | { none: true }. */
async function ladder(s, t, cands, cache, sel, pageTrack, readOne) {
  const lang = s.lang;
  // a file that names no language (film.vtt, film.asr.srt) is read first: its own text says which it is, so English
  // text is never sorted as "another language" and offered for a paid translation into English (BUG-211)
  for (const c of cands) {
    if (!c.lang && c.kind === "file") await readOne(c);
    if (s.cancelled) return { none: true };
  }
  const same = cands.filter((c) => !c.auto && norm(c.lang) === norm(lang));
  const other = cands.filter((c) => !c.auto && norm(c.lang) !== norm(lang)).sort(enFirst);
  const autos = cands.filter((c) => c.auto).sort((a, b) => Number(norm(b.lang) === norm(lang)) - Number(norm(a.lang) === norm(lang)));

  // 1. the page's own track in the wanted language, once it is known to be for this video
  if (!sel.forceTitle) {
    for (const c of same) {
      const cues = await readOne(c);
      if (s.cancelled) return { none: true };
      if (!cues) continue;
      const check = await checkTrack(s, t, c, cues, { cands, cache });
      if (s.cancelled) return { none: true };
      if (check.verdict !== "mismatch") return pageTrack(c, cues, false, check);
    }
  }
  // YouTube lists human captions in the wanted language but none could be read (YouTube turned the reader away): say so
  // plainly instead of offering a paid way while free human captions exist (BUG-204)
  if (!sel.forceTitle && same.some((c) => c.kind === "youtube")) return { failCode: "ytCaptions" };
  // 2. the free sites, by title
  let res = null;
  const page = pageOf(t);
  if (sel.forceTitle || (appState.up && !isPageJobUrl(t.url) && page.kind !== "unknown")) {
    if (!appState.up) return { needApp: true };
    res = await titleFind(s, t, cands, cache, {});
    if (s.cancelled) return { none: true };
    if (res?.chosen && !res.chosen.needsTranslation) return soundSync(s, t, titlePlan(res));
    if (sel.forceTitle) return res?.chosen ? soundSync(s, t, titlePlan(res)) : { none: true };
  }
  // 2b. the page's automatic captions in the wanted language (made by a machine, but free): before anything paid
  const sameAutos = autos.filter((c) => norm(c.lang) === norm(lang));
  for (const c of sameAutos) {
    const cues = await readOne(c);
    if (s.cancelled) return { none: true };
    if (cues) return pageTrack(c, cues, false);
  }
  // 3. the page's track in another language (a found file in another language when the page has none)
  for (const c of other) {
    const cues = await readOne(c);
    if (s.cancelled) return { none: true };
    if (!cues) continue;
    // translating costs money: not the track of another episode
    const check = await checkTrack(s, t, c, cues, { cands, cache });
    if (s.cancelled) return { none: true };
    if (check.verdict !== "mismatch") return pageTrack(c, cues, true, check);
  }
  if (res?.chosen) return soundSync(s, t, titlePlan(res));
  for (const c of autos.filter((x) => !sameAutos.includes(x))) {
    const cues = await readOne(c);
    if (s.cancelled) return { none: true };
    if (cues) return pageTrack(c, cues, norm(c.lang) !== norm(lang));
  }
  // 4. the sound
  return { listen: true };
}

/**
 * How far the page's own subtitles were trusted, for the popup: "verified" (compared with the subtitle sites' files for the same
 * title: same timing, same words), "unchecked" (could not be compared), "mismatchOnline" (they were for another video and the
 * sites' files are used instead), "mismatchListen" (they were for another video and nothing else was found). null: no page track
 * was involved.
 */
function trustOf(t, e) {
  // a page track was found to be for another video: whatever is on the video now, the person is told
  const rejected = [...(t.trackChecks?.values() ?? [])].some((c) => c.verdict === "mismatch");
  if (rejected) return { state: e.path === "title" ? "mismatchOnline" : e.path === "listen" ? "mismatchListen" : "mismatchPeers" };
  // the video's own captions (YouTube's list): nothing to check, nothing to say
  if (e.trust?.reason === "own") return null;
  if (e.trust) {
    return e.trust.verdict === "match"
      ? { state: e.trust.basis === "peers" ? "verifiedPeers" : "verified", ...(e.trust.against ? { against: e.trust.against } : {}), ...(e.trust.confidence !== undefined ? { confidence: e.trust.confidence } : {}), ...(e.trust.textOverlap !== undefined ? { textOverlap: e.trust.textOverlap } : {}) }
      : { state: "unchecked", reason: e.trust.reason };
  }
  return null;
}

/** Put a finished version on the video. */
async function present(s, e) {
  s.trust = trustOf(tab(s.tabId), e);
  s.path = e.path;
  s.sourceId = e.sourceId;
  s.sourceLang = e.sourceLang || "";
  s.translated = !!e.translated;
  s.titleInfo = e.titleInfo || null;
  s.timing = e.timing || null;
  s.shiftMs = 0;
  s.cueCount = e.cues.length;
  s.error = null;
  s.notice = null;
  step(s, "ready", "active");
  const r = await chrome.tabs.sendMessage(s.tabId, { type: "showCues", id: s.videoId, cues: unrollCues(e.cues), opts: { scale: settings.scale, shiftMs: 0 } }, { frameId: s.frameId }).catch(() => null);
  if (!r?.ok) return fail(s, "noVideo");
  step(s, "ready", "done");
  s.status = "ready";
  persistSession(s);
  persistVersions(s.tabId);
}

/** The streams that count: not the pieces a script loaded, and those of the page before its last in-page navigation marked stale. */
const liveStreams = (t) => t.streams.filter((x) => !x.weak).map((x) => ({ ...x, stale: !!t.navAt && x.at < t.navAt - 3000 }));

function bestStream(t, frameId) {
  return rankStreams(liveStreams(t), { frameId })[0];
}

/** The first lines of a playlist the page hook could not read (it came in as bytes, or the page hook is not there): master or media. */
async function probeRole(stream) {
  try {
    const res = await fetch(stream.url, { credentials: "include", signal: AbortSignal.timeout(6000) });
    if (!res.ok || !res.body) return undefined;
    const reader = res.body.getReader();
    const { value } = await reader.read();
    reader.cancel().catch(() => undefined);
    return hlsRoleOf(new TextDecoder().decode(value || new Uint8Array()));
  } catch {
    return undefined;
  }
}

/** The best stream, after looking at the first lines of the top playlists whose role is not known (a master beats a variant). */
async function resolveStream(t, frameId) {
  for (const c of rankStreams(liveStreams(t), { frameId }).slice(0, 4)) {
    if (c.kind !== "hls" || c.role) continue;
    const role = await probeRole(c);
    const own = t.streams.find((x) => x.url === c.url);
    if (role && own) own.role = role;
  }
  return bestStream(t, frameId);
}

/** What the app needs to listen to this stream: the player's headers (or the page that asked for it, standing in for them). */
function bodyForStream(stream, s, title) {
  const headers = headersFor(stream, stream.frameUrl, navigator.userAgent);
  // the page the person is on goes along: the app lets a stream from that very origin through only when it is their own
  // private media server (safe-net.ts), and remembers what it heard per page
  const pageUrl = tab(s.tabId)?.url;
  // how long the page's player says the video is: the app keeps its work per page AND length, so the next episode at the
  // same address is never given the last one's subtitles
  const videoSec = tab(s.tabId) ? videoDuration(tab(s.tabId), s) : 0;
  return { streamUrl: stream.url, streamKind: stream.kind, ...(videoSec > 30 ? { videoSec: Math.round(videoSec) } : {}), headers: Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n"), title, lang: s.lang, ...(pageUrl && /^https?:/.test(pageUrl) ? { pageUrl } : {}) };
}

/** What the app needs to listen to this page's video: its stream (with the player's headers), or the page for yt-dlp. */
function listenBody(t, s, title) {
  const stream = bestStream(t, s.frameId);
  if (stream) return bodyForStream({ ...stream, frameUrl: stream.frameUrl || t.url }, s, title);
  if (/^https?:/.test(t.url) && isPageJobUrl(t.url)) return { pageUrl: t.url, title, lang: s.lang };
  return null;
}

/**
 * The same, but it also looks harder: when no stream is known the frames are asked to say again what they saw (the
 * browser's own list of the page's requests included), and playlists of unknown role are read.
 */
async function listenBodyFor(tabId, t, s, title) {
  let stream = await resolveStream(t, s.frameId);
  if (!stream) {
    await recapture(tabId, true);
    stream = await resolveStream(t, s.frameId);
  }
  if (stream) return bodyForStream({ ...stream, frameUrl: stream.frameUrl || t.url }, s, title);
  const plain = listenBody(t, s, title);
  if (plain) return plain;
  // no stream address on the page (a player fed in pieces): the app's yt-dlp may still read the page itself (its site
  // extractors only); asked for free first, so no price is shown for a page nothing can listen to (BUG-207)
  if (/^https?:/.test(t.url) && appState.up && appState.paired !== false) {
    try {
      const r = await app("/api/ext/page-readable", { method: "POST", body: JSON.stringify({ pageUrl: t.url }), signal: AbortSignal.timeout(60000) });
      const j = r.ok ? await r.json() : null;
      if (j?.readable) return { pageUrl: t.url, title, lang: s.lang };
    } catch (e) {
      logError("page-readable", e);
    }
  }
  return null;
}

/** Translate with the app when it runs and is connected, else with the extension's own key. The price was shown and agreed before. */
async function translateFor(s, cues, from, title) {
  if (appState.up && appState.connected && (appState.paired || !settings.orKey)) {
    s.via = "app";
    const out = await viaApp(s, { cues: cues.map((c) => ({ start: c.start, end: c.end, text: c.text })), sourceLang: from, title, lang: s.lang });
    if (out) return out;
    throw new Error("cancelled");
  }
  if (!settings.orKey) throw Object.assign(new Error("no key"), { code: "noKey" });
  s.via = "own";
  const client = new OpenRouterChatClient({ apiKey: settings.orKey, appTitle: "Subtitly" });
  const run1 = (model) =>
    translateCues(cues, {
      client,
      model,
      targetLang: s.lang,
      sourceLang: from || "auto",
      title,
      onProgress: (p) => step(s, "translate", "active", { key: "popup.step.translate", progress: p.total ? p.done / p.total : 0 }),
    });
  let res;
  try {
    res = await run1(MODEL);
  } catch (e) {
    if (e?.status === 401 || e?.status === 402 || e?.status === 403 || stopped(s)) throw e;
    res = await run1(FALLBACK_MODEL);
  }
  if (res.usage?.costUsd === undefined) s.costKnown = false;
  else s.costUsd += res.usage.costUsd;
  return res.cues;
}

/** One job in the desktop app; resolves with the finished cues (ms) or undefined when stopped. The person agreed to its price. */
async function viaApp(s, body) {
  // the page the video plays on: the app remembers the job by it (stream addresses change between visits), so the
  // same episode is never pulled or paid for twice, and a second click joins the running job
  const tabUrl = tab(s.tabId)?.url;
  const pageUrl = body.pageUrl || (/^https?:/.test(tabUrl || "") ? tabUrl : undefined);
  for (let round = 0; ; round++) {
    // every paid request carries the price the person saw and said yes to (approvedUsd): the app refuses a paid step
    // without it, and one that turns out dearer than that price comes back as confirmPaid with the app's own price (N1)
    const payload = { ...body, ...(pageUrl ? { pageUrl } : {}), confirmPaid: true, ...(typeof s.approvedUsd === "number" && Number.isFinite(s.approvedUsd) ? { approvedUsd: s.approvedUsd } : {}) };
    const out = await appJob(s, payload);
    if (!out.dearer) return out.cues;
    // the price the app worked out is higher than the one shown: show it and ask again (at most twice; nothing was spent)
    if (round >= 2) throw Object.assign(new Error("the price keeps changing"), { code: "confirmPaid" });
    const usd = out.dearer;
    const maxUsd = out.dearerMax ?? atMostUsd(usd);
    const manual = !!s.extra;
    const ok = manual ? await askAgainManual(s, usd, maxUsd) : await askConsent(s, s.asked?.kind || (body.cues ? "translate" : "listen"), 0, { higher: true, ...(s.asked?.from ? { from: s.asked.from } : {}) }, { usd, eur: usd * EUR_PER_USD, maxUsd, maxEur: maxUsd * EUR_PER_USD, assumed: false });
    if (!ok) return undefined;
    s.status = "working";
  }
}

/** A manual way (translate / listen) whose step costs more than the card said: the card again, with the new price. */
async function askAgainManual(s, usd, maxUsd = atMostUsd(usd)) {
  s.confirm = { kind: s.asked?.kind || "translate", higher: true, ...(s.asked?.from ? { from: s.asked.from } : {}), usd, eur: usd * EUR_PER_USD, maxUsd, maxEur: maxUsd * EUR_PER_USD, assumed: false };
  touchKeepAlive();
  const ok = await new Promise((resolve) => (s.decide = resolve));
  s.decide = null;
  s.confirm = null;
  if (ok && !stopped(s)) s.approvedUsd = maxUsd;
  return ok && !stopped(s);
}

/** One job in the app, followed to its end: { cues } (undefined when it was stopped), or { dearer: usd } when the app wants a yes for a higher price. */
async function appJob(s, payload) {
  const res = await app("/api/ext/jobs", { method: "POST", body: JSON.stringify(payload) });
  if (res.status === 403) throw Object.assign(new Error("not allowed in the app yet"), { code: "pair" });
  if (!res.ok) throw new Error(`app answered ${res.status}`);
  const { job: first } = await res.json();
  s.jobId = first.id;
  for (;;) {
    if (stopped(s)) {
      await app(`/api/ext/jobs/${first.id}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
      return { cues: undefined };
    }
    const body = await (await app(`/api/ext/jobs/${first.id}`, { method: "POST", body: "{}" })).json();
    const job = body.job;
    if (!job) throw new Error(`the app answered ${JSON.stringify(body).slice(0, 120)}`);
    for (const st of job.steps) {
      if (st.id === "read" || st.id === "translate") step(s, st.id, st.state === "skipped" ? "done" : st.state, st.progress !== undefined ? { key: `popup.step.${st.id}`, progress: st.progress } : undefined);
    }
    if (job.state === "done") {
      s.costUsd += job.costUsd || 0;
      if (!job.costKnown) s.costKnown = false;
      const { cues } = await (await app(`/api/ext/jobs/${first.id}/cues`, { method: "POST", body: "{}" })).json();
      step(s, "read", "done");
      step(s, "translate", "done");
      return { cues: cues.map((c, i) => ({ id: i + 1, ...c })) };
    }
    if (job.state === "error") {
      // the app names a protected (DRM) stream on its own since 0.2.8; the popup's "live, protected or..." sentence covers it
      const code = job.error?.code === "pageDrm" ? "liveStream" : job.error?.code;
      const est = Number(job.error?.estimateUsd);
      const max = Number(job.error?.maxUsd);
      if (code === "confirmPaid" && Number.isFinite(est) && est > 0 && !(est <= (payload.approvedUsd ?? -1))) return { dearer: est, ...(Number.isFinite(max) && max > 0 ? { dearerMax: max } : {}) };
      throw Object.assign(new Error(job.error?.detail || code), { code: ["noKey", "badKey", "noCredit", "cap", "confirmPaid", "busy", "network", "noAudio", "badReply", "streamFetch", "unreadable", "diskFull", "localAddress", "liveStream", "unreachable", "tooLong", "overBudget"].includes(code) ? code : "generic" });
    }
    if (job.state === "cancelled") return { cues: undefined };
    await sleep(900);
  }
}

// ---------------------------------------------------------------------- the manual "other ways"

/**
 * "Translate the [English] subtitles instead": the best subtitles in another language that the page or the title search
 * has. Returns { kind: "page", cand, lang } | { kind: "title", id, lang } | null.
 */
async function otherLanguageSource(tabId, s) {
  const t = tab(tabId);
  const lang = s?.lang || effectiveLang();
  const cands = (await discover(tabId)).filter((c) => !c.auto && c.lang && norm(c.lang) !== norm(lang)).sort(enFirst);
  if (cands[0]) return { kind: "page", cand: cands[0], lang: norm(cands[0].lang) };
  const found = (t.titleResult?.candidates || []).filter((c) => c.lang && c.lang !== lang && c.state !== "failed" && !c.machineTranslated).sort((a, b) => Number(b.lang === "en") - Number(a.lang === "en"));
  return found[0] ? { kind: "title", id: found[0].id, lang: found[0].lang } : null;
}

const listenPossible = (t, s) => appState.up && appState.connected && appState.paired !== false && !!listenBody(t, s, "video");

/** Which manual actions the picker offers right now, and for which language. */
async function extraOptions(tabId, s) {
  const t = tab(tabId);
  const lang = s.lang;
  const out = { translate: null, listen: false };
  // not offered when the version in use already is a translation, or Subtitly already made one for this page
  if (!s.translated && !t.versions.has(`ai:translate|${lang}`)) {
    const src = await otherLanguageSource(tabId, s);
    if (src) out.translate = { from: src.lang };
  }
  out.listen = !t.versions.has(`ai:listen|${lang}`) && s.sourceId !== "ai:listen" && !isDrm(t, s) && listenPossible(t, s);
  return out;
}

/** The person pressed one of the two buttons: work out the price and ask. Nothing runs yet. */
async function extraAsk(tabId, way) {
  const s = sessions.get(tabId);
  if (!s || s.status !== "ready") return { error: "no subtitles are on yet" };
  const t = tab(tabId);
  let ex;
  if (way === "translate") {
    const src = await otherLanguageSource(tabId, s);
    if (!src) return { error: "no subtitles in another language" };
    if (!(appState.up && appState.connected) && !settings.orKey) {
      s.notice = { code: "noKey" };
      return publicSession(s);
    }
    ex = { way, src };
  } else if (way === "listen") {
    if (isDrm(t, s) || !listenPossible(t, s)) return { error: "the app cannot listen to this video" };
    ex = { way };
  } else return { error: "unknown way" };
  let dur = videoDuration(t, s);
  // translating is charged by the longer of the video and the subtitles: a page track is read now, so the price shown
  // is the one the app will work out (a found file is read later; if it runs longer, the app asks again with its price)
  if (way === "translate" && ex.src.kind === "page") {
    const cues = await cachedRead(s, ex.src.cand, new Map()).catch(() => null);
    if (cues?.length) dur = Math.max(dur, cueLength(cues));
  }
  const price = await priceOf(way === "listen" ? "listen" : "translate", dur);
  s.extra = { ...ex, cancelled: false, running: false };
  s.confirm = { kind: way === "listen" ? "listen" : "translate", manual: true, from: ex.src?.lang || "", ...price };
  return publicSession(s);
}

/** The person said yes (or no) to the price of a manual action. */
function extraAnswer(s, ok) {
  if (!ok) {
    s.confirm = null;
    s.extra = undefined;
    return;
  }
  s.approvedUsd = s.confirm?.maxUsd ?? s.confirm?.usd;
  s.asked = { kind: s.confirm?.kind, ...(s.confirm?.from ? { from: s.confirm.from } : {}) };
  s.confirm = null;
  void runExtra(s).catch((e) => {
    s.notice = { code: errorCodeOf(e), ...(e?.message ? { detail: String(e.message).slice(0, 200) } : {}) };
    s.status = "ready";
    s.steps = s.steps.map((x) => (x.state === "active" ? { ...x, state: "pending" } : x));
    s.extra = undefined;
    persistSession(s);
    touchKeepAlive();
  });
}

async function runExtra(s) {
  const ex = s.extra;
  const t = tab(s.tabId);
  const title = (t.title || "video").slice(0, 200);
  s.status = "working";
  s.notice = null;
  s.error = null;
  s.costUsd = 0;
  s.costKnown = true;
  s.steps = [
    { id: "read", state: "active" },
    { id: "translate", state: "pending" },
    { id: "ready", state: "pending" },
  ];
  ex.running = true;
  touchKeepAlive();
  let entry;
  if (ex.way === "translate") {
    let cues;
    if (ex.src.kind === "page") {
      // a page's tracks are not all for this video (a real S02E08 list had another episode's and another series' among them):
      // the one that is translated is checked first, and the next one is taken when it does not match
      const all = (await discover(s.tabId)).filter((c) => !c.auto && c.lang && norm(c.lang) !== norm(s.lang)).sort(enFirst);
      const cache = new Map();
      let chosen = null;
      for (const cand of [ex.src.cand, ...all.filter((c) => candidateId(c) !== candidateId(ex.src.cand))].slice(0, 5)) {
        if (stopped(s)) return finishExtraCancelled(s);
        let got;
        try {
          got = await cachedRead(s, cand, cache);
        } catch {
          continue;
        }
        if (!got.length) continue;
        const check = await checkTrack(s, t, cand, got, { cands: all, cache });
        if (check.verdict !== "mismatch") {
          chosen = { cand, cues: got };
          break;
        }
      }
      if (!chosen) throw Object.assign(new Error("no track that matches"), { code: "noCaptions" });
      cues = chosen.cues;
      ex.src = { ...ex.src, cand: chosen.cand, lang: norm(chosen.cand.lang) };
    } else {
      const res = await titleFind(s, t, await discover(s.tabId), new Map(), { pick: [ex.src.id], noReference: true });
      if (!res?.chosen) throw Object.assign(new Error("gone"), { code: "titleGone" });
      cues = res.chosen.cues.map((c, i) => ({ id: i + 1, ...c }));
    }
    step(s, "read", "done");
    if (stopped(s)) return finishExtraCancelled(s);
    step(s, "translate", "active");
    const out = await translateFor(s, cues, ex.src.lang, title);
    if (stopped(s)) return finishExtraCancelled(s);
    entry = { id: "ai:translate", sourceId: "ai:translate", path: "ai", cues: out, sourceLang: ex.src.lang, translated: true, ai: true, aiFrom: ex.src.lang };
  } else {
    const body = await listenBodyFor(s.tabId, t, s, title);
    if (!body) throw Object.assign(new Error("no stream"), { code: "noStream" });
    s.via = "app";
    const out = await viaApp(s, body);
    if (!out || stopped(s)) return finishExtraCancelled(s);
    entry = { id: "ai:listen", sourceId: "ai:listen", path: "ai", cues: out, sourceLang: "", translated: true, ai: true };
  }
  t.versions.set(`${entry.sourceId}|${s.lang}`, entry);
  s.extra = undefined;
  await present(s, entry);
  touchKeepAlive();
}

function finishExtraCancelled(s) {
  s.extra = undefined;
  s.status = "ready";
  s.steps = [{ id: "ready", state: "done" }];
  persistSession(s);
  touchKeepAlive();
}

// ---------------------------------------------------------------------- messages from the popup and options page

/** Ask every frame of the tab to say again what it knows: its videos and every stream it saw (the page's own request list included). */
async function recapture(tabId, wait = false) {
  tab(tabId).rescanAt = Date.now();
  await chrome.tabs.sendMessage(tabId, { type: "rescan" }).catch(() => undefined);
  if (wait) await sleep(700);
}

async function injectIfNeeded(tabId) {
  const t = tab(tabId);
  if (t.frames.size > 0) {
    // frames are known but no stream: what was learned may have been lost (the background restarted, a page cleared it): ask again, not more often than every few seconds
    if (!bestStream(t) && Date.now() - t.rescanAt > 4000) void recapture(tabId);
    return;
  }
  // The background may just have been restarted (it is stopped when idle) and so forgot what the frames told it: ask them
  // to say it again before anything else
  await chrome.tabs.sendMessage(tabId, { type: "rescan" }).catch(() => undefined);
  for (let i = 0; i < 8 && t.frames.size === 0; i++) await sleep(150);
  if (t.frames.size > 0) return;
  // a page opened before the extension was loaded has none of its scripts: add them (the hook sees only what comes after)
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["hook.js"], world: "MAIN" });
  } catch (e) {
    logError("injecting the page hook", e);
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
    await sleep(600);
  } catch (e) {
    logError("injecting the content script", e);
  }
}

/** Does the extension have access to every site? Firefox does not always grant that on its own; Chrome lets people restrict it. */
async function permissionState() {
  try {
    const all = await chrome.permissions.getAll();
    return { allUrls: !!(await chrome.permissions.contains({ origins: ["<all_urls>"] })), origins: all.origins || [] };
  } catch (e) {
    logError("permissions", e);
    return { allUrls: true, origins: [], unknown: true };
  }
}

/** The stream the app would be given, in a few words for the popup. */
function streamSummary(t) {
  const best = bestStream(t);
  return { found: !!best, count: t.streams.filter((s) => s.kind !== "file" && !s.weak).length, ...(best ? { kind: best.kind, host: urlShape(best.url).host } : {}) };
}

async function handle(msg, sender) {
  await settingsReady;
  await tabsReady;
  const tabId = msg.tabId ?? sender.tab?.id;
  switch (msg.type) {
    case "state": {
      // the popup opened: also the moment to notice that the app brought newer files (an unpacked install)
      if (Date.now() - lastFilesCheck > 30000) {
        lastFilesCheck = Date.now();
        void reloadIfFilesChanged();
      }
      await injectIfNeeded(tabId);
      if (Date.now() - appState.at > 3000) await pingApp();
      const t = tab(tabId);
      const videos = [];
      for (const [frameId, f] of t.frames) for (const v of f.videos) videos.push({ ...v, frameId, pageTitle: f.title, frameUrl: f.url, top: f.top });
      videos.sort((a, b) => mainScore(b) - mainScore(a) || b.width * b.height - a.width * a.height);
      const tr = t.titleResult;
      return {
        videos,
        app: appState,
        session: publicSession(sessions.get(tabId)),
        page: pageOf(t),
        settings: { uiLang: settings.uiLang, lang: effectiveLang(), hasKey: !!settings.orKey, scale: settings.scale },
        tabTitle: t.title,
        tabUrl: t.url,
        permissions: await permissionState(),
        stream: streamSummary(t),
        titleUsed: tr?.page ? { title: tr.page.title, season: tr.page.season, episode: tr.page.episode, via: tr.page.via, tried: tr.tried || [], outcome: tr.outcome } : null,
        languages: LANGUAGES.map((code) => ({ code, name: languageName(code, settings.uiLang) })),
      };
    }
    case "permissionsChanged": {
      // the person allowed more sites: what was missed is looked at again
      await chrome.tabs.sendMessage(tabId, { type: "rescan" }).catch(() => undefined);
      return { ok: true, permissions: await permissionState() };
    }
    case "diagnostics":
      return buildDiagnostics(tabId);
    case "start":
      return startSession(tabId, { frameId: msg.frameId, videoId: msg.videoId, lang: msg.lang });
    case "versions":
      return listVersions(tabId);
    case "useVersion": {
      const s = sessions.get(tabId);
      if (!s || (s.status !== "ready" && s.status !== "error")) return { error: "no subtitles are on yet" };
      const id = String(msg.id);
      const base = { frameId: s.frameId, videoId: s.videoId, lang: s.lang, cacheId: `${id}|${s.lang}` };
      if (id.startsWith("ai:")) return startSession(tabId, base);
      if (id.startsWith("title:")) return startSession(tabId, { ...base, titlePick: id.slice("title:".length) });
      return startSession(tabId, { ...base, sourceId: id });
    }
    case "useFile": {
      const cues = parseAny(String(msg.text || ""), msg.name || "");
      if (!cues.length) return { error: "no subtitles in that file" };
      return startSession(tabId, { frameId: msg.frameId, videoId: msg.videoId, lang: msg.lang, userCues: cues, userLang: guessLangFromUrl(msg.name || "") || "" });
    }
    case "cancel": {
      const s = sessions.get(tabId);
      if (s) {
        if (s.extra?.running) {
          // stopping a manual action leaves the subtitles that are on the video
          s.extra.cancelled = true;
          return { ok: true };
        }
        s.cancelled = true;
        s.decide?.(false);
        s.status = "idle";
        s.confirm = null;
        persistSession(s);
        await chrome.tabs.sendMessage(tabId, { type: "hideCues" }, { frameId: s.frameId }).catch(() => undefined);
      }
      return { ok: true };
    }
    case "confirm": {
      const s = sessions.get(tabId);
      if (!s?.confirm) return { ok: false };
      if (s.decide) s.decide(!!msg.ok);
      else extraAnswer(s, !!msg.ok);
      return { ok: true, session: publicSession(s) };
    }
    case "extraAsk":
      return extraAsk(tabId, msg.way);
    case "overlay": {
      const s = sessions.get(tabId);
      if (!s) return { ok: false };
      s.overlayOn = !!msg.on;
      persistSession(s);
      await chrome.tabs.sendMessage(tabId, { type: "setOverlay", id: s.videoId, on: s.overlayOn }, { frameId: s.frameId }).catch(() => undefined);
      return { ok: true };
    }
    case "shift": {
      const s = sessions.get(tabId);
      if (!s || s.status !== "ready") return { ok: false };
      s.shiftMs = msg.reset ? 0 : Math.max(-SHIFT_LIMIT_MS, Math.min(SHIFT_LIMIT_MS, s.shiftMs + (Number(msg.deltaMs) || 0)));
      persistSession(s);
      await chrome.tabs.sendMessage(tabId, { type: "setShift", id: s.videoId, ms: s.shiftMs }, { frameId: s.frameId }).catch(() => undefined);
      return { ok: true, shiftMs: s.shiftMs };
    }
    case "nextTitle": {
      // "Try the next one": the next file the title search ranked, whichever site it is from
      const s = sessions.get(tabId);
      const t = tab(tabId);
      if (!s || (s.status !== "ready" && s.status !== "error")) return { error: "no subtitles are on yet" };
      const list = (t.titleResult?.candidates || []).filter((c) => c.state !== "failed");
      const now = s.titleInfo?.id;
      const at = list.findIndex((c) => c.id === now);
      const next = list.length > 1 ? list[(at + 1) % list.length] : null;
      if (!next || next.id === now) return { error: "no other file" };
      return startSession(tabId, { frameId: s.frameId, videoId: s.videoId, lang: s.lang, titlePick: next.id, cacheId: `title:${next.id}|${s.lang}` });
    }
    case "setPage": {
      const t = tab(tabId);
      t.override = msg.reset ? null : cleanOverride(msg.page);
      t.trackChecks = new Map();
      if (t.override && !t.override.title) t.override = null;
      return { page: pageOf(t) };
    }
    case "highlight":
      return chrome.tabs.sendMessage(tabId, { type: "highlight", id: msg.videoId, on: msg.on }, { frameId: msg.frameId }).catch(() => ({ ok: false }));
    case "searchElsewhere": {
      // no browser tab any more: the title search runs again, with the title as the person corrected it
      const t = tab(tabId);
      if (msg.page) {
        t.override = cleanOverride(msg.page);
        t.trackChecks = new Map();
        if (!t.override.title) t.override = null;
      }
      return startSession(tabId, { frameId: msg.frameId, videoId: msg.videoId, lang: msg.lang, forceTitle: true });
    }
    case "getSettings":
      return { settings: { ...settings, orKey: settings.orKey ? "set" : "" }, app: await pingApp() };
    case "setSettings": {
      const patch = {};
      for (const k of ["uiLang", "lang", "appPort", "scale"]) if (k in msg.patch) patch[k] = msg.patch[k];
      if ("uiLang" in patch && !UI_LANGUAGES.includes(patch.uiLang)) delete patch.uiLang; // only a language the extension speaks
      if ("orKey" in msg.patch) patch.orKey = String(msg.patch.orKey || "").trim();
      await chrome.storage.local.set(patch);
      settings = { ...settings, ...patch };
      if ("scale" in patch) for (const s of sessions.values()) await chrome.tabs.sendMessage(s.tabId, { type: "scale", scale: settings.scale }, { frameId: s.frameId }).catch(() => undefined);
      return { ok: true };
    }
    case "checkKey": {
      const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${String(msg.key || "").trim()}` } }).catch(() => null);
      return { ok: !!res?.ok, status: res?.status ?? 0 };
    }
    case "connect":
      return connectOwn();
    case "ping":
      return pingApp();
    case "checkFiles":
      // the same check as every five minutes (tests and the options page): reloads when the folder holds another version
      await reloadIfFilesChanged();
      return { ok: true, running: VERSION };
    default:
      return { error: "unknown message" };
  }
}

/**
 * "Other versions" for the video on this page, in the shape of the app's version picker: the one in use, the other
 * subtitle sources the page offers, the files the subtitle sites have for this title (each with two lines from the
 * middle and how well it fits), versions Subtitly made, and the two manual ways (translate, listen) with their state.
 */
async function listVersions(tabId) {
  const s = sessions.get(tabId);
  const t = tab(tabId);
  const lang = s?.lang || effectiveLang();
  const cands = (await discover(tabId)).slice(0, 8);
  const cache = new Map();
  const reader = s || { tabId, steps: [] };
  const previews = await Promise.all(
    cands.map((c) =>
      cachedRead(reader, c, cache)
        .then(previewOf)
        .catch(() => ""),
    ),
  );
  const items = cands
    .map((c, i) => ({
      id: candidateId(c),
      kind: c.kind,
      lang: c.lang,
      label: c.label,
      auto: !!c.auto,
      translate: norm(c.lang) !== norm(lang),
      preview: previews[i],
      current: s?.sourceId === candidateId(c),
    }))
    // a file that turned out to hold no subtitles (a seek bar's thumbnail strip: BUG-212) is not offered
    .filter((it, i) => !(cands[i].kind === "file" && cache.has(it.id) && cache.get(it.id).length === 0));
  // the free sites, by the page's title (only when the app is there, the title is known, and this is not a YouTube-style page)
  let titleNote = "off";
  const page = pageOf(t);
  if (s && appState.up && page.title && page.kind !== "unknown" && !isPageJobUrl(t.url)) {
    const res = await titleFind(s, t, cands, cache, { previews: 6 });
    titleNote = !res ? "unavailable" : res.chosen || res.candidates.length ? "ok" : res.outcome === "sources-unavailable" ? "unavailable" : "none";
    for (const c of res?.candidates || []) {
      if (c.state === "failed") continue;
      items.push({
        id: `title:${c.id}`,
        kind: "title",
        lang: c.lang || "",
        label: c.name,
        site: c.site,
        auto: false,
        translate: !!c.needsTranslation,
        fit: c.fit,
        timing: c.timing,
        timingBasis: c.timingBasis,
        offsetMs: c.offsetMs,
        hearingImpaired: c.hearingImpaired,
        downloads: c.downloads,
        preview: c.preview || "",
        current: s?.sourceId === `title:${c.id}`,
      });
    }
  }
  // versions made here: your own file, and the ones Subtitly made with AI (kept so you can switch to them and back)
  for (const [key, e] of t.versions) {
    if (!key.endsWith(`|${lang}`)) continue;
    if (e.sourceId === "userFile") items.unshift({ id: "userFile", kind: "userFile", lang: e.sourceLang, translate: !!e.translated, preview: previewOf(e.cues), current: s?.sourceId === "userFile" });
    if (e.ai) items.push({ id: e.sourceId, kind: "ai", lang: e.aiFrom || "", translate: false, ai: true, preview: previewOf(e.cues), current: s?.sourceId === e.sourceId });
  }
  if (s?.sourceId === "userFile" && !items.some((i) => i.id === "userFile")) items.unshift({ id: "userFile", kind: "userFile", lang: s.sourceLang, translate: !!s.translated, preview: "", current: true });
  // the one in use first, then what needs no translation, then the rest in the order found
  const order = new Map(items.map((it, i) => [it, i]));
  items.sort((a, b) => Number(b.current) - Number(a.current) || Number(!!a.translate) - Number(!!b.translate) || order.get(a) - order.get(b));
  const extra = s ? await extraOptions(tabId, s) : { translate: null, listen: false };
  return { items, extra, titleNote, page };
}

/**
 * The report behind "Copy diagnostics": what this tab's frames, videos, streams and subtitle tracks look like to the
 * extension, how the title was read, which permissions are granted and the last errors. No secrets: addresses are cut
 * down to host + path pattern (see lib/diagnostics.js), query values and headers' values never appear.
 */
async function buildDiagnostics(tabId) {
  const t = tab(tabId);
  const meta = metaOf(t);
  const page = pageOf(t);
  const manifest = chrome.runtime.getManifest();
  const perms = await permissionState();
  const granted = await chrome.permissions.getAll().catch(() => ({}));
  const s = sessions.get(tabId);
  const frames = [...t.frames].map(([frameId, f]) => ({
    frameId,
    top: !!f.top,
    page: urlLine(f.url),
    origin: f.frame?.origin ?? "",
    depth: f.frame?.depth ?? null,
    ancestorOrigins: f.frame?.ancestors ?? [],
    referrerOrigin: f.frame?.referrer ?? "",
    mediaSource: f.mse || [],
    videos: f.videos.map((v) => ({
      size: `${v.width}x${v.height}`,
      durationSec: v.duration,
      playing: v.playing,
      visible: v.visible,
      srcKind: v.srcKind ?? (v.src ? "url" : "unknown"),
      readyState: v.readyState ?? null,
      textTrackCount: v.textTrackCount ?? null,
      pageTracks: v.tracks.length,
      pageTrackLanguages: [...new Set(v.tracks.map((x) => x.lang || "?"))].slice(0, 40),
      pageTrackHosts: [...new Set(v.tracks.map((x) => urlShape(x.src).host))].slice(0, 6),
    })),
  }));
  // the subtitle files are many on a busy page (one real page: 140 from its API): counted, not listed one by one
  const streams = t.streams.filter((x) => x.kind !== "file").map(streamEntry);
  const subFiles = t.streams.filter((x) => x.kind === "file");
  const subtitleFiles = { count: subFiles.length, languages: [...new Set(subFiles.map((f) => f.lang || "?"))].slice(0, 40), hosts: [...new Set(subFiles.map((f) => urlShape(f.url).host))].slice(0, 6), seenBy: [...new Set(subFiles.flatMap((f) => f.via))] };
  const findings = [];
  if (t.navAt) findings.push("The page changed its address without loading another page; streams seen before that rank last.");
  if (!perms.allUrls) findings.push("The extension has no access to every site: streams from other sites are only seen by the page hook and the resource list.");
  const blob = frames.some((f) => f.videos.some((v) => v.srcKind === "blob"));
  if (blob && !streams.some((x) => x.kind === "hls" || x.kind === "dash")) findings.push("The video plays from a blob: address (fed in pieces) but no HLS or DASH address was seen.");
  if (!frames.length) findings.push("No frame has reported to the extension.");
  if (frames.some((f) => f.videos.some((v) => v.pageTracks > 0)) && !t.versions.size && s?.status === "error") findings.push("The page offers subtitle tracks but none could be read.");
  return {
    report: "Subtitly diagnostics",
    generatedAt: new Date().toISOString(),
    extension: { name: manifest.name, version: VERSION, builtAt: BUILD.builtAt, id: chrome.runtime.id, backgroundStartedSecondsAgo: Math.round((Date.now() - STARTED) / 1000), tabsRestoredFromSession: restoredTabs },
    browser: { ...browserOf(navigator.userAgent), platform: navigator.platform || "" },
    permissions: { allUrls: perms.allUrls, hosts: perms.origins, others: granted.permissions || [] },
    app: { up: appState.up, connected: appState.connected, port: settings.appPort, version: appState.version ?? null, builtAt: appState.builtAt ?? null },
    settings: { interfaceLanguage: settings.uiLang, subtitleLanguage: effectiveLang() },
    tab: { page: urlLine(t.url), frames: frames.length },
    frames,
    streams,
    subtitleFiles,
    capture: { navigatedInPage: !!t.navAt, clearedByPageLoads: pageLoads.get(tabId) || 0, secondsSinceLastRescan: t.rescanAt ? Math.round((Date.now() - t.rescanAt) / 1000) : null, bestStream: (() => { const b = bestStream(t); return b ? { kind: b.kind, ...(b.role ? { role: b.role } : {}), url: urlLine(b.url), sentHeaders: Object.keys(b.headers || {}) } : null; })() },
    titleParse: {
      read: { tabTitle: meta.title ?? "", ogTitle: meta.og ?? "", siteName: meta.siteName ?? "", heading1: meta.h1 ?? "", heading2: meta.h2 ?? "", playerText: meta.overlay ?? "", imdbIdsOnPage: meta.imdb ?? [], addressPattern: urlLine(t.url) },
      understood: page,
      candidates: candidatesOf(t),
      searched: t.titleResult ? { outcome: t.titleResult.outcome, tried: t.titleResult.tried, usedTitle: t.titleResult.page?.title ?? "", sources: t.titleResult.sources, candidateCount: t.titleResult.candidates?.length ?? 0 } : null,
    },
    session: s ? { status: s.status, error: s.error, path: s.path, via: s.via, lang: s.lang, steps: s.steps.map((x) => `${x.id}:${x.state}`) } : null,
    findings,
    lastErrors,
  };
}

// OpenRouter sign-in without the app: PKCE through the browser's own web-auth flow, no key to copy
async function connectOwn() {
  if (!chrome.identity?.launchWebAuthFlow) throw new Error("this browser cannot sign in here: paste a key instead");
  const rnd = crypto.getRandomValues(new Uint8Array(48));
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const verifier = b64(rnd);
  const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const redirect = chrome.identity.getRedirectURL("openrouter");
  const url = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(redirect)}&code_challenge=${challenge}&code_challenge_method=S256&key_label=${encodeURIComponent("Subtitly (browser)")}`;
  const result = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const code = new URL(result).searchParams.get("code");
  if (!code) throw new Error("sign-in was cancelled");
  const res = await fetch("https://openrouter.ai/api/v1/auth/keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.key) throw new Error(`OpenRouter refused the sign-in (${res.status})`);
  await chrome.storage.local.set({ orKey: body.key });
  settings.orKey = body.key;
  return { ok: true };
}
