// Subtitly popup: the video found on the page (outlined there), the language, one big "Subtitles" button, and a
// "Details" panel with what was understood about the video (editable), the steps, the versions and the manual ways.
// English by default, Bulgarian from the settings.
import { BRAND, buildLabel, languageName, ownName, t as tr, tLang, uiLanguageList, versionNote } from "./strings.js";
import { BUILD } from "./buildinfo.js";

// Firefox's own namespace returns promises everywhere; Chrome, Edge and Opera only have chrome.*
const chrome = globalThis.browser ?? globalThis.chrome;

const root = document.getElementById("root");
const params = new URLSearchParams(location.search);
/** Replace the content of an element with markup whose text parts were escaped (esc) before: parsed, never executed. */
const setHtml = (el, html) => el.replaceChildren(...new DOMParser().parseFromString(html, "text/html").body.childNodes);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const send = (msg) => chrome.runtime.sendMessage(msg);

let state = null;
let tabId = null;
let selected = 0; // index in state.videos
let busyStart = false;
let lastHighlight = "";
let timer;
let detailsOpen; // the person's own open/close of Details; undefined = the default for the state
let versions = { open: false, loading: false, items: null, failed: false, extra: null, titleNote: "" }; // "Other versions" of the subtitles in use
let editing = false; // the title editor is open: the popup does not redraw under the person's typing
let reloadAfter = false; // a manual way was started: the list of versions is read again when it is done
let langOpen = false; // the globe menu is open
let verAll = false; // the whole list of versions is shown, not just the best five
let diag = null; // { note: "copied" | "failed", text } after "Copy diagnostics"
let permNote = ""; // "denied" after the person said no to the permission question

const ICONS = {
  check: '<path d="M5 13l4 4L19 7"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3.2 3 3.2 15 0 18M12 3c-3.2 3-3.2 15 0 18"/>',
  check: '<path d="M5 13l4 4L19 7"/>',
};
const icon = (n) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;
const mark = `<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="var(--accent)"/><rect x="9" y="13" width="46" height="31" rx="7" fill="none" stroke="var(--accent-ink)" stroke-width="4"/><path d="M17 51h30M19 28h26M19 36h15" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round"/></svg>`;

const lang = () => state?.settings?.uiLang || "en";
const t = (key, p) => tr(lang(), key, p);
/** A sentence with a language in it ({lang} = an ISO code): the name in sentence case ("преведено от английски"). */
const tl = (key, p) => tLang(lang(), key, p);

function duration(sec) {
  if (!sec) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m || 1} min`;
}

let stateFailures = 0; // in a row: the first one may only be the background script waking up
let knownLang = "en";

async function refresh() {
  try {
    state = await send({ type: "state", tabId });
    // the background answers { error } when its own handling failed: never a raw message, never a blank popup
    if (state && state.error) state = null;
  } catch {
    state = null;
  }
  stateFailures = state ? 0 : stateFailures + 1;
  if (reloadAfter && state?.session?.status === "ready") {
    reloadAfter = false;
    versions.items = null;
    if (versions.open) void loadVersions();
  }
  paint();
  clearTimeout(timer);
  timer = setTimeout(refresh, state?.session?.status === "working" || state?.session?.status === "confirm" ? 700 : 2500);
}

function stepsHtml(s) {
  return s.steps
    .map((st) => {
      const prog = typeof st.detail?.progress === "number" && st.state === "active" ? ` (${Math.round(st.detail.progress * 100)}%)` : "";
      return `<li class="${esc(st.state)}"><span class="dot"></span><span>${esc(t(`popup.step.${st.id}`))}${esc(prog)}${st.detail?.key && st.id === "translate" && st.state === "done" ? ` – ${esc(t(st.detail.key))}` : ""}</span></li>`;
    })
    .join("");
}

const EUR_PER_USD = 0.86; // the same rate the app shows (OpenRouter bills in US dollars)
const BEST_VERSIONS = 5; // the list shows this many versions, then "Show all (N)"

/** "Mr. Robot · season 2 · episode 8", written in the person's language. */
function whatText(p) {
  const parts = [p.title];
  if (p.year) parts.push(String(p.year));
  if (p.season !== undefined) parts.push(t("popup.page.season", { n: p.season }));
  if (p.episode !== undefined) parts.push(t("popup.page.episode", { n: p.episode }));
  return parts.join(" · ");
}

/** What a job really cost, in euros like everywhere else (a few cents keep a third decimal). */
function costText(s) {
  if (!s.costUsd && s.costKnown) return t("popup.costNone");
  const eur = s.costUsd * EUR_PER_USD;
  let text;
  try {
    text = new Intl.NumberFormat(lang(), { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: eur < 0.01 ? 3 : 2 }).format(Math.max(eur, 0.001));
  } catch {
    text = `€${eur.toFixed(3)}`;
  }
  return s.costKnown ? text : `≥ ${text}`;
}

/** "€0.04", or "less than €0.01". */
function priceText(eur) {
  let f;
  try {
    f = new Intl.NumberFormat(lang(), { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  } catch {
    f = { format: (n) => `€${n.toFixed(2)}` };
  }
  return eur < 0.01 ? t("price.less", { price: f.format(0.01) }) : t("price.about", { price: f.format(eur) });
}

const seconds = (ms) => `${ms >= 0 ? "+" : "−"}${(Math.abs(ms) / 1000).toFixed(1)}`;

// a site name an older app sent ("OpenSubtitles (legacy REST)"), shown as the plain name (BUG-281)
const OLD_SITE_NAMES = { "OpenSubtitles (legacy REST)": "OpenSubtitles", "OpenSubtitles (via Stremio add-on)": "OpenSubtitles" };
const plainSite = (name) => OLD_SITE_NAMES[String(name ?? "").trim()] ?? String(name ?? "");

/** "Using: Bulgarian · Subs.Sab.bz · found by title": which version is on the video now. */
function usingText(s) {
  if (s.sourceId === "ai:listen") return `${t("ver.src.ai")} · ${t("ver.hint.fromSound")}`;
  if (s.sourceId === "ai:translate") return `${t("ver.src.ai")} · ${(s.sourceLang ? tl("ver.hint.translatedFrom", { lang: s.sourceLang }) : t("ver.hint.translatedFrom", { lang: "?" }))}`;
  const parts = [];
  if (s.sourceLang) parts.push(languageName(s.sourceLang, lang()));
  parts.push(s.path === "title" && s.titleInfo?.site ? `${plainSite(s.titleInfo.site)} · ${t("ver.src.title")}` : t(`ver.src.${s.path}`));
  parts.push(s.translated ? t("ver.translated") : t("ver.hint.same"));
  return parts.join(" · ");
}

/** The hint line of a version: fit, timing, what it costs. */
function hintOf(v) {
  if (v.kind === "listen") return t("ver.hint.listen");
  if (v.kind === "ai") return [v.lang ? tl("ver.hint.translatedFrom", { lang: v.lang }) : t("ver.hint.fromSound"), t("ver.hint.same")].join(" · ");
  const bits = [];
  if (v.kind === "title") {
    bits.push(t(`ver.fit.${v.fit || "other"}`));
    if (v.hearingImpaired) bits.push(t("ver.hint.hi"));
    if (v.timingBasis === "reference") bits.push(v.timing === "in-sync" ? t("ver.hint.timingMatched") : v.timing === "adjusted" ? t("ver.hint.timingMoved", { seconds: seconds(v.offsetMs || 0) }) : t("ver.hint.timingUnchecked"));
    else if (v.preview) bits.push(t("ver.hint.timingUnchecked"));
    if (v.downloads) bits.push(t("ver.hint.downloads", { n: new Intl.NumberFormat(lang()).format(v.downloads) }));
  }
  if (v.auto) bits.push(t("ver.hint.auto"));
  bits.push(v.translate ? t(v.current ? "ver.hint.translated" : "ver.hint.translate") : t("ver.hint.same"));
  return bits.join(" · ");
}

/** One version in the list: the same layout as the app's version picker (language and source, a hint, two lines of text, "Use this"). */
function versionRow(v) {
  const name = v.kind === "ai" ? t("ver.src.ai") : v.lang ? languageName(v.lang, lang()) : v.label || t("ver.unknownLang");
  const site = v.kind === "title" ? plainSite(v.site) : v.kind === "ai" ? "" : t(`ver.src.${v.kind}`);
  const hint = hintOf(v);
  const preview = v.preview ? `<blockquote class="preview">${esc(v.preview)}</blockquote>` : v.kind === "title" ? `<p class="hint">${esc(v.label || "")}</p>` : `<p class="hint">${esc(t("ver.noPreview"))}</p>`;
  const action = v.current ? `<span class="inuse">${icon("check")}${esc(t("ver.inUse"))}</span>` : `<button class="btn" data-act="ver-use" data-id="${esc(v.id)}">${esc(t("ver.use"))}</button>`;
  return `<li class="ver${v.current ? " now" : ""}"><div class="verhead"><strong>${esc(name)}</strong>${site ? `<span class="site">${esc(site)}</span>` : ""}</div><p class="fit">${esc(hint)}</p>${preview}<div class="verfoot">${action}</div></li>`;
}

/** The price question for a paid step: shown at once for the ladder, inside the picker for a manual action. */
function confirmHtml(s) {
  const c = s.confirm;
  if (!c) return "";
  const price = priceText(c.eur);
  const text =
    c.kind === "listen" ? t("confirm.listen", { price }) : c.from ? tl("confirm.translateFrom", { lang: c.from, price }) : t("confirm.translate", { price });
  // "about X" and "at most Y": the yes is for Y (BUG-213)
  const most = typeof c.maxEur === "number" && c.maxEur > 0 ? `<p class="hint">${esc(t("confirm.atMost", { price: priceText(c.maxEur) }))}</p>` : "";
  return `<div class="confirm" role="alertdialog" aria-live="polite"><strong>${esc(t("confirm.title"))}</strong><p>${esc(text)}</p>${most}${c.higher ? `<p class="hint">${esc(t("confirm.higher"))}</p>` : ""}${c.assumed ? `<p class="hint">${esc(t("confirm.assumed"))}</p>` : ""}<div class="row"><button class="btn btn-primary" data-act="confirm-yes">${esc(t("confirm.yes"))}</button><button class="btn" data-act="confirm-no">${esc(t("confirm.no"))}</button></div></div>`;
}

/** The two manual ways, each with its price first; never started on their own. */
function waysHtml(s) {
  const e = versions.extra;
  if (!e || (!e.translate && !e.listen && !s.confirm?.manual)) return "";
  const busy = s.status === "working";
  const buttons = [
    e.translate ? `<button class="btn way" data-act="way" data-way="translate" ${busy || s.confirm ? "disabled" : ""}>${esc(tl("ver.way.translate", { lang: e.translate.from }))}</button>` : "",
    e.listen ? `<button class="btn way" data-act="way" data-way="listen" ${busy || s.confirm ? "disabled" : ""}>${esc(t("ver.way.listen"))}</button>` : "",
  ].join("");
  return `<section class="ways"><h2>${esc(t("ver.ways"))}</h2><p class="hint">${esc(t("ver.way.note"))}</p>${buttons}${s.confirm?.manual ? confirmHtml(s) : ""}</section>`;
}

function versionsHtml(s) {
  if (s.status !== "ready") return "";
  const link = `<p class="usingmore"><button class="linkbtn" data-act="ver-open" aria-expanded="${versions.open}">${esc(t("ver.link"))}</button></p>`;
  let box = "";
  if (versions.open) {
    if (versions.loading) box = `<div class="status"><span class="spin"></span><span>${esc(t("ver.loading"))}</span></div>`;
    else if (versions.failed) box = `<p class="problem" role="alert">${esc(t("ver.failed"))}</p>`;
    else if (versions.items) {
      const note = versions.titleNote && versions.titleNote !== "ok" ? `<p class="hint">${esc(t(`ver.note.${versions.titleNote}`))}</p>` : "";
      // the best five (the one in use always among them), then "Show all (N)"
      const all = versions.items;
      let shown = all;
      if (!verAll && all.length > BEST_VERSIONS) {
        shown = all.slice(0, BEST_VERSIONS);
        const current = all.find((v) => v.current);
        if (current && !shown.includes(current)) shown = [...shown.slice(0, BEST_VERSIONS - 1), current];
      }
      const more = all.length > BEST_VERSIONS ? `<p class="usingmore"><button class="linkbtn" data-act="ver-all">${esc(shown.length < all.length ? t("ver.showAll", { n: all.length }) : t("ver.showFewer"))}</button></p>` : "";
      box = `<section class="versions"><h2>${esc(t("ver.title"))}</h2>${all.length <= 1 ? `<p class="hint">${esc(t("ver.none"))}</p>` : ""}${note}<ul>${shown.map(versionRow).join("")}</ul>${more}${waysHtml(s)}</section>`;
    }
  }
  return `<p class="using"><span class="label">${esc(t("ver.using"))}</span> <span id="usingtext">${esc(usingText(s))}</span></p>${link}<div id="versionbox">${box}</div>`;
}

/** "Mr. Robot · season 2 · episode 8" with a pencil, or the editor. */
function pageHtml() {
  const p = state.page || { title: "" };
  const parts = p.title ? [esc(p.title)] : [`<span class="dim">${esc(t("popup.page.none"))}</span>`];
  if (p.title && p.year) parts.push(esc(String(p.year)));
  if (p.season !== undefined) parts.push(esc(t("popup.page.season", { n: p.season })));
  if (p.episode !== undefined) parts.push(esc(t("popup.page.episode", { n: p.episode })));
  const line = `<p class="pageline" id="pageline"><span class="k">${esc(t("popup.page.looking"))}</span> <span class="v">${parts.join(" · ")}</span> <button class="icon-btn small" data-act="page-edit" aria-label="${esc(t("popup.page.edit"))}" title="${esc(t("popup.page.edit"))}">${icon("pencil")}</button></p>`;
  if (!editing) return line;
  const val = (v) => (v === undefined ? "" : esc(v));
  return `<div class="pageedit"><label class="l">${esc(t("popup.page.titleField"))}<input class="input" id="pe-title" value="${val(p.title)}" autocomplete="off"></label><div class="two"><label class="l">${esc(t("popup.page.seasonField"))}<input class="input" id="pe-season" inputmode="numeric" value="${val(p.season)}" autocomplete="off"></label><label class="l">${esc(t("popup.page.episodeField"))}<input class="input" id="pe-episode" inputmode="numeric" value="${val(p.episode)}" autocomplete="off"></label></div><p class="hint">${esc(t("popup.page.hint"))}</p><div class="row"><button class="btn btn-primary" data-act="page-search">${esc(t("popup.page.search"))}</button><button class="btn btn-quiet" data-act="page-cancel">${esc(t("popup.page.cancel"))}</button></div></div>`;
}

/** The early / late nudge (prominent when the timing could not be checked) and "Try the next one". */
function timingHtml(s) {
  if (s.status !== "ready" || s.path !== "title") return "";
  const tm = s.timing || {};
  const unsure = tm.kind === "uncertain";
  const next = `<button class="linkbtn" data-act="next-title">${esc(t("timing.next"))}</button>`;
  if (!unsure) {
    // checked against the video's own sound, or against the page's captions
    const by = tm.basis === "sound" ? "timing.matchedSound" : "timing.matched";
    const line = tm.kind === "adjusted" ? t(`${by === "timing.matched" ? "timing.matchedMoved" : "timing.matchedSoundMoved"}`, { seconds: seconds(tm.offsetMs || 0) }) : t(by);
    return `<p class="timing ok">${esc(line)}</p>`;
  }
  const now = s.shiftMs ? t("timing.now", { seconds: seconds(s.shiftMs) }) : "";
  return `<div class="nudge" role="group" aria-label="${esc(t("timing.title"))}"><strong>${esc(t("timing.title"))}</strong><p>${esc(tm.basis === "reference" ? t("timing.hintLow") : t("timing.hint"))}</p><div class="row"><button class="btn" data-act="shift" data-delta="-500">${esc(t("timing.earlier"))}</button><button class="btn" data-act="shift" data-delta="500">${esc(t("timing.later"))}</button><span class="nowshift" id="nowshift">${esc(now)}</span></div><p class="nextone">${next}</p></div>`;
}

/** Which title the sites were finally asked for (when it was not simply the page's own title), the video stream, and "Copy diagnostics". */
function searchedHtml() {
  const u = state.titleUsed;
  if (!u?.title) return "";
  const how = u.via && u.via !== "page" ? ` (${t(`popup.page.via.${u.via}`)})` : "";
  return `<p class="pageline"><span class="k">${esc(t("popup.page.used"))}</span> <span class="v">${esc(whatText(u))}${esc(how)}</span></p>`;
}

function diagnosticsHtml() {
  const st = state.stream;
  const line = st ? `<p class="hint">${esc(st.found ? t("popup.stream.found", { kind: st.kind === "hls" ? "HLS" : st.kind === "dash" ? "DASH" : "MP4", host: st.host }) : t("popup.stream.none"))}</p>` : "";
  const note = diag ? `<p class="hint" role="status">${esc(t(diag.note === "copied" ? "popup.diag.copied" : "popup.diag.failed"))}</p>${diag.note === "failed" ? `<textarea class="diagtext" readonly rows="6" id="diagtext">${esc(diag.text)}</textarea>` : ""}` : "";
  return `${line}<p class="usingmore"><button class="linkbtn" data-act="diag-copy">${esc(t("popup.diag.copy"))}</button></p>${note}`;
}

function detailsHtml(s) {
  const working = s?.status === "working";
  const open = detailsOpen ?? (s && (s.status === "error" || working || s.status === "confirm")) ? " open" : "";
  const facts = s
    ? [s.path ? t(`popup.path.${s.path}`) : "", s.via ? t(`popup.via.${s.via}`) : "", s.status === "ready" || s.costUsd ? `${t("popup.cost")}: ${costText(s)}` : "", s.trust?.state === "verified" ? t("popup.trust.verified") : s.trust?.state === "verifiedPeers" ? t("popup.trust.verifiedPeers") : s.trust?.state === "unchecked" ? t("popup.trust.unchecked") : ""]
        .filter(Boolean)
        .map((x) => `<span>${esc(x)}</span>`)
        .join("")
    : "";
  const nextLink = s && s.status === "ready" && s.path === "title" && s.timing?.kind !== "uncertain" ? `<p class="nextone"><button class="linkbtn" data-act="next-title">${esc(t("timing.next"))}</button></p>` : "";
  return `<details${open}><summary>${esc(t("popup.details"))}</summary>${pageHtml()}${searchedHtml()}${s ? `<ul class="steps">${stepsHtml(s)}</ul><div class="facts">${facts}</div>${nextLink}${versionsHtml(s)}` : ""}${diagnosticsHtml()}</details>`;
}

function sessionHtml(s) {
  // the page played another video in the same player: the subtitles were taken off, a press makes them for this one
  if (s?.status === "idle" && s.ended === "videoChanged") return `<p class="hint" role="status">${esc(t("popup.videoChanged"))}</p>${detailsHtml(null)}`;
  if (!s || s.status === "idle") return detailsHtml(null);
  const working = s.status === "working";
  const active = s.steps.find((x) => x.state === "active");
  const p = typeof active?.detail?.progress === "number" ? active.detail.progress : undefined;
  let head;
  if (working) head = `<div class="status"><span class="spin"></span><span>${esc(t("popup.working"))}</span></div><div class="bar"><i style="--p:${p === undefined ? 0.12 : p.toFixed(3)}"></i></div>`;
  else if (s.status === "ready") head = `<div class="status ready">✓ <span>${esc(t("popup.ready"))}</span></div>`;
  else head = "";
  // "Nothing was found ... Searched: Mr. Robot · season 2 · episode 8; Mr. Robot": what was asked, written out here in the person's language
  const detailOf = (e) => (Array.isArray(e.tried) && e.tried.length ? e.tried.map(whatText).join("; ") : e.detail || "");
  const err = s.status === "error" ? `<div class="problem" role="alert">${esc(t(`popup.err.${s.error.code}`, { detail: detailOf(s.error) }))}</div>` : "";
  const notice = s.notice && s.status === "ready" ? `<div class="problem" role="alert">${esc(t(`popup.err.${s.notice.code}`, { detail: s.notice.detail || "" }))}</div>` : "";
  // the page's own subtitles were for another video (a warning), or could not be checked because the app is not running (a plain hint)
  const trustWarn =
    s.trust && ["mismatchOnline", "mismatchListen", "mismatchPeers"].includes(s.trust.state)
      ? `<div class="trustwarn" role="status">${esc(t(`popup.trust.${s.trust.state}`))}</div>`
      : s.trust && s.trust.state === "unchecked" && s.trust.reason === "app" && s.status === "ready"
        ? `<div class="trusthint" role="status">${esc(t("popup.trust.uncheckedApp"))}</div>`
        : "";
  const ask = s.status === "confirm" || (s.confirm && !s.confirm.manual) ? confirmHtml(s) : "";
  const actions = working
    ? `<button class="btn" data-act="cancel">${esc(t("popup.stop"))}</button>`
    : s.status === "ready"
      ? `<button class="btn" data-act="overlay">${esc(s.overlayOn ? t("popup.turnOff") : t("popup.turnOn"))}</button><button class="btn btn-quiet" data-act="cancel">${esc(t("popup.stop"))}</button>`
      : s.status === "confirm"
        ? ""
        : `<button class="btn" data-act="elsewhere">${esc(t("popup.searchElsewhere"))}</button>`;
  return `${head}${err}${notice}${trustWarn}${ask}${timingHtml(s)}<div class="row">${actions}</div>${detailsHtml(s)}`;
}

/** The small globe menu, "English ▾": every language written in its own name, English first. */
function langMenuHtml() {
  const cur = lang();
  const options = uiLanguageList()
    .map(({ code, name }) => `<li role="presentation"><button type="button" role="option" class="langopt" data-act="lang-pick" data-code="${esc(code)}" lang="${esc(code)}" aria-selected="${code === cur}">${esc(name)}${code === cur ? icon("check") : ""}</button></li>`)
    .join("");
  const list = langOpen ? `<ul class="langlist" role="listbox" aria-label="${esc(t("popup.lang.menu"))}">${options}</ul>` : "";
  return `<div class="langmenu"><button type="button" class="langbtn" data-act="lang-toggle" aria-haspopup="listbox" aria-expanded="${langOpen}" aria-label="${esc(t("popup.lang.menu"))}" title="${esc(t("popup.lang.menu"))}">${icon("globe")}<span lang="${esc(cur)}">${esc(ownName(cur))}</span><svg class="caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>${list}</div>`;
}

function permissionHtml() {
  let site = "";
  try {
    site = new URL(state.tabUrl || "").hostname;
  } catch {
    /* no site */
  }
  return `<div class="perm" role="group" aria-label="${esc(t("popup.perm.title"))}"><strong>${esc(t("popup.perm.title"))}</strong><p>${esc(t("popup.perm.body"))}</p><div class="row"><button class="btn btn-primary" data-act="perm-all">${esc(t("popup.perm.all"))}</button>${site ? `<button class="btn" data-act="perm-site">${esc(t("popup.perm.site", { site }))}</button>` : ""}</div>${permNote ? `<p class="hint" role="status">${esc(t("popup.perm.denied"))}</p>` : ""}</div>`;
}

function paint(force = false) {
  if (editing && !force) return;
  if (!state) {
    // blank for the first try (the background script may be waking up), plain words and a button after that
    if (stateFailures < 2) return void root.replaceChildren();
    setHtml(root, `<main><div class="problem" role="alert">${esc(tr(knownLang, "popup.err.generic"))}</div></main>`);
    return;
  }
  const L = lang();
  knownLang = L;
  document.documentElement.lang = L;
  const vids = state.videos;
  if (selected >= vids.length) selected = 0;
  const v = vids[selected];
  const s = state.session;
  const top = `<header class="top">${mark}<span class="name">${esc(BRAND)}</span>${langMenuHtml()}<button class="icon-btn" data-act="options" aria-label="${esc(t("popup.settings"))}" title="${esc(t("popup.settings"))}">${icon("gear")}</button></header>`;
  // the browser has not given the extension access to every site: ask, from here (a permission can only be asked for on a click)
  const perm = state.permissions && !state.permissions.allUrls ? permissionHtml() : "";
  let body;
  if (!v) {
    body = `<div class="empty"><strong>${esc(t("popup.noVideo"))}</strong><p>${esc(t("popup.noVideoHint"))}</p></div>`;
  } else {
    const picker =
      vids.length > 1
        ? `<label class="l">${esc(t("popup.found"))}<select class="select" id="vid">${vids.map((x, i) => `<option value="${i}" ${i === selected ? "selected" : ""}>${esc(t("popup.video", { n: i + 1 }))}: ${esc(`${x.width}×${x.height}${x.duration ? `, ${duration(x.duration)}` : ""}`)}</option>`).join("")}</select></label>`
        : "";
    const langs = state.languages.map((l) => `<option value="${esc(l.code)}" ${l.code === state.settings.lang ? "selected" : ""}>${esc(l.name)}</option>`).join("");
    const working = s?.status === "working" || s?.status === "confirm";
    body = `
      <div class="video"><div class="k">${esc(t("popup.found"))} · ${esc(t("popup.highlighted"))}</div><div class="t" title="${esc(v.pageTitle || state.tabTitle)}">${esc(v.pageTitle || state.tabTitle || "")}</div><div class="m">${esc(`${v.width}×${v.height}${v.duration ? ` · ${duration(v.duration)}` : ""}`)}</div></div>
      ${picker}
      ${v.drm ? `<p class="hint drm" role="note">${esc(t("popup.drmNote"))}</p>` : ""}
      <label class="l">${esc(t("popup.language"))}<select class="select" id="lang">${langs}</select></label>
      <button class="btn btn-primary btn-big" data-act="make" ${working || busyStart ? "disabled" : ""}>${esc(t("popup.make"))}</button>
      ${sessionHtml(s)}`;
  }
  const appLine = state.app?.up ? `<span class="led on"></span>${esc(t("popup.app.up"))}` : `<span class="led"></span>${esc(t(state.app?.blocked ? "popup.app.blocked" : "popup.app.down"))}`;
  const noEngine = !state.app?.up && !state.settings.hasKey ? `<button class="linkbtn" data-act="options">${esc(t("popup.connect"))}</button>` : "";
  // which build this is (so the person can tell whether it is the newest), and a gentle note when the app is another one
  const verNote = state.app?.up ? versionNote(lang(), BUILD.version, state.app.version) : "";
  // a Firefox add-on the app has not been told to trust yet: the paid steps wait for one "Allow" in the app
  const pairNote = state.app?.up && state.app.paired === false ? `<div class="vernote" role="status">${esc(t("popup.pairHint"))}</div>` : "";
  const verLine = `<div class="buildver" id="buildver">${esc(buildLabel(lang(), BUILD))}</div>${verNote ? `<div class="vernote" role="status">${esc(verNote)}</div>` : ""}${pairNote}`;
  const foot = `<footer class="foot"><div>${appLine}</div>${noEngine}<label class="linkbtn" for="file">${esc(t("popup.useFile"))}</label><input type="file" id="file" accept=".srt,.vtt,.ttml,.dfxp,.xml,.txt" hidden>${v && !(s && s.status === "error") ? `<button class="linkbtn" data-act="elsewhere">${esc(t("popup.searchElsewhere"))}</button>` : ""}${verLine}</footer>`;
  setHtml(root, `${top}<main>${perm}${body}</main>${foot}`);
  // outline the chosen video on the page
  const key = v ? `${v.frameId}:${v.id}` : "";
  if (key !== lastHighlight) {
    if (lastHighlight) void send({ type: "highlight", tabId, frameId: Number(lastHighlight.split(":")[0]), videoId: lastHighlight.split(":")[1], on: false });
    if (v) void send({ type: "highlight", tabId, frameId: v.frameId, videoId: v.id, on: true });
    lastHighlight = key;
  }
}

const resetVersions = () => {
  verAll = false;
  versions = { open: false, loading: false, items: null, failed: false, extra: null, titleNote: "" };
};

/** Ask the browser for access to more sites (Firefox does not always grant it on its own; Chrome lets people restrict it). */
async function askPermission(origins) {
  let ok = false;
  try {
    ok = !!(await chrome.permissions.request({ origins }));
  } catch {
    ok = false;
  }
  permNote = ok ? "" : "denied";
  if (ok) await send({ type: "permissionsChanged", tabId });
  return refresh();
}

/** Put the diagnostics report (JSON, no secrets) on the clipboard; when the browser refuses, show it to be copied by hand. */
async function copyDiagnostics() {
  let text = "";
  try {
    text = JSON.stringify(await send({ type: "diagnostics", tabId }), null, 2);
  } catch (e) {
    text = JSON.stringify({ error: String(e?.message || e) });
  }
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.append(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
  }
  diag = { note: ok ? "copied" : "failed", text };
  detailsOpen = true;
  paint(true);
}

async function loadVersions() {
  versions = { ...versions, open: true, loading: true, failed: false };
  paint();
  try {
    const r = await send({ type: "versions", tabId });
    if (!Array.isArray(r?.items)) throw new Error("no list");
    versions = { open: true, loading: false, items: r.items, failed: false, extra: r.extra || null, titleNote: r.titleNote || "" };
  } catch {
    versions = { open: true, loading: false, items: null, failed: true, extra: null, titleNote: "" };
  }
  paint();
}

async function openVersions() {
  versions = { ...versions, open: !versions.open };
  if (!versions.open || versions.items) return paint();
  return loadVersions();
}

async function useVersion(id) {
  resetVersions();
  state.session = await send({ type: "useVersion", tabId, id });
  return refresh();
}

async function readFileText(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const utf8 = new TextDecoder("utf-8").decode(buf);
  return utf8.includes("�") ? new TextDecoder("windows-1251").decode(buf) : utf8;
}

/** The values in the title editor. */
function editedPage() {
  const num = (id) => {
    const v = document.getElementById(id)?.value.trim();
    return v ? Number(v) : undefined;
  };
  return { title: document.getElementById("pe-title")?.value.trim() || "", season: num("pe-season"), episode: num("pe-episode") };
}

/** Run the title search again (with the title as it stands, or as just corrected); the candidates open in the list. */
async function searchAgain(v, page) {
  resetVersions();
  detailsOpen = true;
  busyStart = true;
  paint(true);
  state.session = await send({ type: "searchElsewhere", tabId, frameId: v.frameId, videoId: v.id, lang: document.getElementById("lang")?.value, ...(page ? { page } : {}) });
  busyStart = false;
  await refresh();
  // when something was found, show what the sites have; the list loads while the person looks at the result
  const wait = async () => {
    for (let i = 0; i < 400 && state?.session?.status === "working"; i++) await new Promise((r) => setTimeout(r, 300));
    if (state?.session?.status === "ready") await loadVersions();
  };
  void wait();
}

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  const v = state?.videos?.[selected];
  // a permission can only be asked for straight from a click, so these two come first and ask before anything is awaited
  if (act === "perm-all") return askPermission(["<all_urls>"]);
  if (act === "perm-site") {
    let origin = "";
    try {
      origin = `${new URL(state.tabUrl).origin}/*`;
    } catch {
      /* no site */
    }
    return origin ? askPermission([origin]) : undefined;
  }
  if (act === "lang-toggle") {
    langOpen = !langOpen;
    return paint(true);
  }
  if (act === "lang-pick") {
    langOpen = false;
    await send({ type: "setSettings", patch: { uiLang: el.dataset.code } });
    return refresh();
  }
  if (act === "ver-all") {
    verAll = !verAll;
    return paint();
  }
  if (act === "diag-copy") return copyDiagnostics();
  if (act === "options") return chrome.runtime.openOptionsPage();
  if (act === "ver-open") return openVersions();
  if (act === "ver-use") return useVersion(el.dataset.id);
  if (act === "make" && v) {
    resetVersions();
    detailsOpen = undefined;
    busyStart = true;
    paint();
    state.session = await send({ type: "start", tabId, frameId: v.frameId, videoId: v.id, lang: document.getElementById("lang")?.value });
    busyStart = false;
    return refresh();
  }
  if (act === "cancel") {
    await send({ type: "cancel", tabId });
    return refresh();
  }
  if (act === "overlay") {
    await send({ type: "overlay", tabId, on: !state.session.overlayOn });
    return refresh();
  }
  if (act === "confirm-yes" || act === "confirm-no") {
    const r = await send({ type: "confirm", tabId, ok: act === "confirm-yes" });
    if (r?.session) state.session = r.session;
    if (act === "confirm-yes" && versions.open) reloadAfter = true;
    return refresh();
  }
  if (act === "way") {
    const r = await send({ type: "extraAsk", tabId, way: el.dataset.way });
    if (r && !r.error) state.session = r;
    await refresh();
    return;
  }
  if (act === "shift") {
    await send({ type: "shift", tabId, deltaMs: Number(el.dataset.delta) });
    return refresh();
  }
  if (act === "next-title") {
    resetVersions();
    const r = await send({ type: "nextTitle", tabId });
    if (r && !r.error) state.session = r;
    return refresh();
  }
  if (act === "page-edit") {
    editing = true;
    detailsOpen = true;
    return paint(true);
  }
  if (act === "page-cancel") {
    editing = false;
    return paint(true);
  }
  if (act === "page-search" && v) {
    const page = editedPage();
    editing = false;
    return searchAgain(v, page);
  }
  if (act === "elsewhere" && v) {
    const page = editing ? editedPage() : undefined;
    editing = false;
    return searchAgain(v, page);
  }
});

document.addEventListener("change", async (ev) => {
  const el = ev.target;
  if (el.id === "vid") {
    selected = Number(el.value);
    return paint();
  }
  if (el.id === "lang") {
    await send({ type: "setSettings", patch: { lang: el.value } });
    return refresh();
  }
  if (el.id === "file" && el.files?.[0]) {
    const v = state?.videos?.[selected];
    if (!v) return;
    const text = await readFileText(el.files[0]);
    await send({ type: "useFile", tabId, frameId: v.frameId, videoId: v.id, lang: document.getElementById("lang")?.value, text, name: el.files[0].name });
    return refresh();
  }
});

// the globe menu closes on a click elsewhere and on Escape
document.addEventListener("click", (ev) => {
  if (langOpen && !ev.target.closest(".langmenu")) {
    langOpen = false;
    paint(true);
  }
});
document.addEventListener("keydown", (ev) => {
  if (langOpen && ev.key === "Escape") {
    langOpen = false;
    paint(true);
    document.querySelector(".langbtn")?.focus();
  }
});

// Enter in the title editor searches
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && editing && ev.target.closest?.(".pageedit")) {
    ev.preventDefault();
    document.querySelector('[data-act="page-search"]')?.click();
  }
});

// remember whether the person opened or closed Details, so the page refresh every few seconds does not undo it
document.addEventListener("click", (ev) => {
  const summary = ev.target.closest("summary");
  if (summary) setTimeout(() => (detailsOpen = summary.parentElement.open));
});

addEventListener("pagehide", () => {
  if (lastHighlight) void send({ type: "highlight", tabId, frameId: Number(lastHighlight.split(":")[0]), videoId: lastHighlight.split(":")[1], on: false });
});

(async () => {
  tabId = params.get("tabId") ? Number(params.get("tabId")) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  if (params.get("w")) document.body.style.width = `${params.get("w")}px`;
  await refresh();
})();
