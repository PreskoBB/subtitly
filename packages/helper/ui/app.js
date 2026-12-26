// Subtitly window. No framework: the first-run wizard, Home, Job and Settings, rendered from template strings.
// Every visible string comes from the helper's string tables (en.json / bg.json); nothing is hard-coded here.

const boot = JSON.parse(document.getElementById("boot").textContent);

/**
 * The API token. The app's own window never needs to know it: the app adds it to this page's requests itself. A test
 * harness in a plain browser may hand it over in the address fragment (#t=..., never sent to any server): it is kept
 * for this tab only and the fragment is cleared at once.
 */
function takeToken() {
  const m = /(?:^#|&)t=([0-9a-f]{64})(?:&|$)/.exec(location.hash);
  if (m) {
    try {
      sessionStorage.setItem("subtitly.t", m[1]);
    } catch {
      /* storage off: memory only */
    }
    const rest = location.hash.replace(/(^#|&)t=[0-9a-f]{64}(&|$)/, (_all, a, b) => (a === "#" ? "#" : b ? "&" : ""));
    history.replaceState(null, "", rest === "#" ? location.pathname : `${location.pathname}${rest}`);
    return m[1];
  }
  try {
    return sessionStorage.getItem("subtitly.t") || "";
  } catch {
    return "";
  }
}

const S = {
  token: takeToken(),
  // the settings and the history load with the token at start (start() at the end); until then only the language is known
  settings: { uiLang: boot.uiLang || "en" },
  strings: boot.strings,
  eurPerUsd: boot.eurPerUsd || 0.86,
  // the languages the app can speak (sent by the app itself), the VLC key, whether the globe menu is open
  uiLocales: boot.uiLocales || ["en"],
  version: boot.version || "",
  builtAt: boot.builtAt || "",
  vlcHotkey: boot.vlcHotkey || "F9",
  /** the settings are here (start()): nothing is drawn before */
  ready: false,
  langOpen: false,
  verAll: false,
  home: { file: null, url: "", lang: null, error: "", busy: false, pre: null, preKey: "", confirmAgain: false },
  models: null,
  key: null,
  setup: null,
  ext: null,
  // Settings > Updates: what the app's updater says (GET /api/updates)
  upd: null,
  jobs: [],
  tvPlaying: new Set(),
  wiz: { step: 0, choice: { rightClick: true, vlc: true, startup: true, overlay: true }, working: false, warnings: [], showPaste: false },
};

// ---------------------------------------------------------------- helpers

const $app = document.getElementById("app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const locale = () => S.settings.uiLang;
/** The product name is never translated: one constant, everywhere. */
const BRAND = boot.brand || "Subtitly";

function t(key, params) {
  let s = S.strings[key] ?? key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, n) => (n in params ? params[n] : m));
  return s;
}

/** A language's name as a word, in the case the interface language writes it inside a sentence ("английски", "anglais", "Englisch"). */
function langWord(code) {
  try {
    return new Intl.DisplayNames([locale()], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}

/** A language's name standing alone (a menu, a list item, a heading): first letter capitalised. */
function langName(code) {
  const n = langWord(code);
  return n.charAt(0).toLocaleUpperCase(locale()) + n.slice(1);
}

/** t() for a sentence with a {lang} parameter (an ISO code): the name keeps its sentence case and is capitalised only when the sentence starts with it. */
function tLang(key, params) {
  const word = langWord(params.lang);
  const s = t(key, { ...params, lang: word });
  return word && s.startsWith(word) ? langName(params.lang) + s.slice(word.length) : s;
}

// Names of subtitle sites that older builds stored in their history ("OpenSubtitles (legacy REST)"): shown as the plain name
// people know (BUG-281). The history file itself is never rewritten.
const OLD_SITE_NAMES = { "OpenSubtitles (legacy REST)": "OpenSubtitles", "OpenSubtitles (via Stremio add-on)": "OpenSubtitles" };
function plainSite(name) {
  const n = String(name ?? "").replace(/\s*\[file hash\]$/, "").trim();
  return OLD_SITE_NAMES[n] ?? n;
}

/** A message from the engine: {key, params}; a `lang` parameter is an ISO code shown as a language name, a site by its plain name. */
function msg(m) {
  if (!m) return "";
  const p = { ...(m.params || {}) };
  for (const k of ["source", "site"]) if (typeof p[k] === "string") p[k] = plainSite(p[k]);
  return typeof p.lang === "string" && p.lang ? tLang(m.key, p) : t(m.key, p);
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} ${t("unit.min")} ${String(s).padStart(2, "0")} ${t("unit.sec")}` : `${s} ${t("unit.sec")}`;
}

/** Euros, from the dollars OpenRouter bills. Small amounts keep a third decimal so a few cents stay readable. */
function fmtEur(eur) {
  const v = Number.isFinite(eur) && eur > 0 ? Math.max(eur, 0.001) : 0;
  const digits = v === 0 || v >= 0.01 ? 2 : 3; // a few cents show as cents; only fractions of a cent need a third digit
  return new Intl.NumberFormat(locale(), { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: digits }).format(v);
}
const money = (usd) => fmtEur(usd * S.eurPerUsd);
/** The most a price can come to (the app's own figure when it sent one): what the person sees as "at most" and says yes to. */
const atMost = (usd, max) => (typeof max === "number" && max > 0 ? max : usd > 0 ? Math.max(usd * 1.5, 0.012) : 0);
const atMostLine = (usd, max) => (atMost(usd, max) > 0 ? t("price.atMost", { max: money(atMost(usd, max)) }) : "");

function hoursText(h) {
  return h < 1 ? t("unit.lessThanHour") : t("unit.hoursApprox", { n: Math.round(h) });
}

function whenText(ms) {
  try {
    return new Intl.DateTimeFormat(locale(), { dateStyle: "medium" }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleDateString();
  }
}

function jobCost(job) {
  if (!job.costUsd && job.costKnown) return job.state === "done" ? t("job.costNone") : "—";
  const s = money(job.costUsd);
  return job.costKnown ? s : t("job.costAtLeast", { cost: s });
}

async function api(path, method = "GET", body) {
  const res = await fetch(path, {
    method,
    headers: { ...(S.token ? { "X-Subtitly-Token": S.token } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const err = new Error(json?.error || res.statusText);
    err.status = res.status;
    err.json = json;
    throw err;
  }
  return json;
}

const ICONS = {
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  dash: '<path d="M7 12h10"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.4v.1"/>',
  back: '<path d="M10 6l-6 6 6 6M4 12h16"/>',
  next: '<path d="M14 6l6 6-6 6M20 12H4"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  home: '<path d="M4 11.5L12 5l8 6.5M6.5 10v9h11v-9"/>',
  folder: '<path d="M3 7.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  play: '<path d="M8 5.5l11 6.5-11 6.5z"/>',
  tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
  download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  frame: '<rect x="3" y="4.5" width="18" height="13" rx="3"/><path d="M7 14h6M7 10.5h10M8 20.5h8"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3.2 3 3.2 15 0 18M12 3c-3.2 3-3.2 15 0 18"/>',
  menu: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 13h8M8 17h4"/>',
  player: '<rect x="3.5" y="5" width="17" height="14" rx="3"/><path d="M10 9.2v5.6l4.6-2.8z"/>',
  power: '<path d="M12 3.5v8"/><path d="M6.6 6.8a8 8 0 1 0 10.8 0"/>',
  puzzle: '<path d="M10 4a2 2 0 0 1 4 0v2h4v4h-2a2 2 0 0 0 0 4h2v4h-4v-2a2 2 0 0 0-4 0v2H6v-4h2a2 2 0 0 0 0-4H6V6h4z"/>',
  key: '<circle cx="8" cy="12" r="3.5"/><path d="M11.5 12H21M17 12v3M20.5 12v2.5"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  redo: '<path d="M20 11a8 8 0 1 0-2.3 5.6M20 5v6h-6"/>',
  tray: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M3 20h18M15 20h.01M18 20h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.1"/>',
  drop: '<path d="M12 3v11m0 0l-4-4m4 4l4-4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
};
const icon = (name, cls = "") => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

const brandMark = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="var(--accent)"/><rect x="9" y="13" width="46" height="31" rx="7" fill="none" stroke="var(--accent-ink)" stroke-width="4"/><path d="M17 51h30M19 28h26M19 36h15" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round"/></svg>`;

// ---------------------------------------------------------------- the language menu (globe, top right)

/** A language written in its own language ("es" -> "Español", "bg" -> "Български"). */
function ownName(code) {
  try {
    const n = new Intl.DisplayNames([code], { type: "language" }).of(code) || code;
    return n.charAt(0).toLocaleUpperCase(code) + n.slice(1);
  } catch {
    return code;
  }
}

/** English first (the default), then every other language by its own name. None is singled out. */
function uiLanguageList() {
  const collator = new Intl.Collator("en");
  const others = S.uiLocales
    .filter((c) => c !== "en")
    .map((c) => ({ c, n: ownName(c) }))
    .sort((a, b) => collator.compare(a.n, b.n));
  return [{ c: "en", n: ownName("en") }, ...others];
}

/** The small globe menu, "English ▾": top right of the header and of every wizard step. */
function langMenuHtml() {
  const cur = S.settings.uiLang;
  const options = uiLanguageList()
    .map(
      ({ c, n }) =>
        `<li role="presentation"><button type="button" role="option" class="langopt" data-act="lang-pick" data-code="${esc(c)}" lang="${esc(c)}" aria-selected="${c === cur}">${esc(n)}${c === cur ? icon("check") : ""}</button></li>`,
    )
    .join("");
  const list = S.langOpen ? `<ul class="langlist" role="listbox" aria-label="${esc(t("lang.menu"))}">${options}</ul>` : "";
  return `<div class="langmenu" id="langmenu"><button type="button" class="langbtn" data-act="lang-toggle" aria-haspopup="listbox" aria-expanded="${S.langOpen}" aria-label="${esc(t("lang.menu"))}" title="${esc(t("lang.menu"))}">${icon("globe")}<span lang="${esc(cur)}">${esc(ownName(cur))}</span><svg class="caret" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>${list}</div>`;
}

function repaintLangMenu(focus = "") {
  const box = document.getElementById("langmenu");
  if (!box) return;
  box.replaceWith(...new DOMParser().parseFromString(langMenuHtml(), "text/html").body.childNodes);
  if (focus === "selected") (document.querySelector('.langopt[aria-selected="true"]') || document.querySelector(".langbtn"))?.focus();
  else if (focus === "button") document.querySelector(".langbtn")?.focus();
}

function route() {
  const h = location.hash.replace(/^#/, "") || "/";
  const m = /^\/job\/([\w-]+)$/.exec(h);
  if (m) return { name: "job", id: m[1] };
  if (h === "/settings" || h === "/settings/cap") return { name: "settings", sub: h.split("/")[2] || "" };
  if (h === "/setup") return { name: "setup" };
  if (h === "/extension") return { name: "extension" };
  return { name: "home" };
}

// ---------------------------------------------------------------- shell

let timers = [];
function clearTimers() {
  for (const id of timers) clearInterval(id);
  timers = [];
}

function shell(r, inner) {
  document.title = BRAND;
  document.documentElement.lang = locale();
  return `
  <div class="frame">
    <header class="top">
      <a class="brand" href="#/" aria-label="${esc(BRAND)}">${brandMark}<span>${esc(BRAND)}</span></a>
      <div class="top-r">
        <nav class="nav" aria-label="${esc(BRAND)}">
          <a href="#/" ${r.name === "home" || r.name === "job" ? 'aria-current="page"' : ""}>${icon("home")}${esc(t("nav.home"))}</a>
          <a href="#/settings" ${r.name === "settings" ? 'aria-current="page"' : ""}>${icon("sliders")}${esc(t("nav.settings"))}</a>
        </nav>
        ${langMenuHtml()}
      </div>
    </header>
    <main>${inner}</main>
  </div>`;
}

async function render() {
  // asked for a screen before the settings are here (a click in the tray right after the start): start() draws it in a
  // moment; without them the setup looks unfinished, and a person who finished it would be sent through it again
  if (!S.ready) return;
  clearTimers();
  window.scrollTo(0, 0);
  const r = route();
  // the first time the app is opened, the wizard comes first
  if (!S.settings.setupDone && r.name !== "setup" && r.name !== "extension") {
    // a video was handed over before the setup was finished (a right-click in Explorer): its screen comes when the setup is done
    if (r.name === "job") S.afterSetup = location.hash;
    location.hash = "#/setup";
    return;
  }
  if (r.name === "job") return renderJob(r.id);
  if (r.name === "settings") return renderSettings(r.sub);
  if (r.name === "setup") return renderSetup();
  if (r.name === "extension") return renderExtension();
  return renderHome();
}

window.addEventListener("hashchange", render);

// ---------------------------------------------------------------- home

const COMMON_LANGS = ["bg", "en", "de", "fr", "es", "it", "ru", "uk", "ro", "el", "tr", "pl", "cs", "sk", "sr", "hr", "mk", "sl", "hu", "nl", "pt", "sv", "da", "no", "fi", "ja", "ko", "zh", "ar", "he", "hi"];

function languageOptions(selected) {
  const codes = COMMON_LANGS.includes(selected) ? COMMON_LANGS : [selected, ...COMMON_LANGS];
  return codes
    .map((c) => ({ c, n: langName(c) }))
    .sort((a, b) => a.n.localeCompare(b.n, locale()))
    .map(({ c, n }) => `<option value="${esc(c)}" ${c === selected ? "selected" : ""}>${esc(n)}</option>`)
    .join("");
}

function baseName(p) {
  return p.split(/[\\/]/).pop() || p;
}

function recentRows() {
  const jobs = S.jobs.slice(0, 8);
  if (jobs.length === 0) return `<p class="empty">${esc(t("home.noRecent"))}</p>`;
  const label = { done: "recent.done", running: "recent.working", queued: "recent.working", error: "recent.failed", cancelled: "recent.stopped" };
  // a job waiting for the person's yes to a price did not fail: it says so, without the red dot
  const asks = (j) => j.state === "error" && j.error?.code === "confirmPaid";
  return `<ul>${jobs
    .map(
      (j) => `<li><a href="#/job/${esc(j.id)}"><span class="dot ${esc(asks(j) ? "ask" : j.state)}"></span><span class="t">${esc(j.input.title || j.input.url || "")}</span><span class="m">${esc(langName(j.lang))} · ${esc(asks(j) ? t("state.ask") : t(label[j.state] || "recent.working"))}</span></a></li>`,
    )
    .join("")}</ul>`;
}

async function refreshJobs() {
  try {
    S.jobs = (await api("/api/jobs")).jobs;
  } catch {
    /* keep the old list */
  }
}

/** The line under the form: what pressing the button will do and cost. */
function preHtml() {
  const h = S.home;
  const p = h.pre;
  if (!p) return "";
  if (p === "checking") return `<div class="estimate"><span class="sp" aria-hidden="true"></span><span>${esc(t("precheck.checking"))}</span></div>`;
  if (p.problem) return `<div class="estimate bad">${icon("alert")}<span>${esc(t(`error.${p.problem.code}.title`))}</span></div>`;
  const cost = money(p.estimateUsd);
  const lines = [];
  let free = false;
  if (p.activeJobId) lines.push(t("precheck.active"));
  else if (p.route === "existing") (free = true), lines.push(tLang("precheck.existing", { lang: h.lang }));
  else if (p.route === "cached") (free = true), lines.push(t("precheck.cached", { date: whenText(p.doneBefore?.at || Date.now()) }));
  else {
    lines.push(p.cappedHours ? t("precheck.capped", { cost, hours: p.cappedHours }) : p.notFoundAt ? t("precheck.notFound", { when: whenText(p.notFoundAt), cost }) : t(p.route === "translate" ? "precheck.translate" : "precheck.transcribe", { cost }));
    if (p.estimateUsd > 0) lines.push(atMostLine(p.estimateUsd, p.maxUsd));
    if (p.online) lines.push(t("precheck.onlineChance"));
  }
  const again =
    p.route === "cached" && !p.activeJobId && p.redoUsd !== undefined
      ? h.confirmAgain
        ? `<div class="confirm" role="alertdialog" aria-label="${esc(t("again.confirm", { cost: money(p.redoUsd) }))}"><p>${esc(`${t("again.confirm", { cost: money(p.redoUsd) })} ${atMostLine(p.redoUsd, p.redoMaxUsd)}`)}</p><div class="btnrow"><button class="btn btn-primary" data-act="again-yes">${esc(t("again.yes"))}</button><button class="btn btn-quiet" data-act="again-no">${esc(t("again.no"))}</button></div></div>`
        : `<button class="btn btn-quiet" data-act="again-ask">${icon("redo")}${esc(t("home.translateAgain", { cost: money(p.redoUsd) }))}</button>`
      : "";
  return `<div class="estimate ${free ? "free" : ""}">${icon(free ? "check" : "info")}<span>${lines.map((l) => esc(l)).join(" ")}</span></div>${again}`;
}

function makeButton() {
  const h = S.home;
  const p = h.pre && h.pre !== "checking" && !h.pre.problem ? h.pre : null;
  let label = t("home.make");
  let act = "make";
  if (p?.activeJobId) (label = t("home.openRunning")), (act = "open-active");
  else if (p?.route === "cached") (label = t("home.openIt")), (act = "make");
  else if (p?.notFoundAt) (label = t("home.goAhead", { cost: money(p.estimateUsd) })), (act = "make-paid");
  // a refusal that trying again cannot change (fix "none": live, protected, too long, a home-network address) leaves no button to press
  const refused = h.pre && h.pre !== "checking" && h.pre.problem?.fix === "none";
  return `<button class="btn btn-primary btn-big" data-act="${act}" ${h.busy || refused ? "disabled" : ""}>${esc(label)}</button>`;
}

function paintHome() {
  const h = S.home;
  const picked = h.file
    ? `<div class="picked">${icon("frame", "")}<div class="name">${esc(h.file.name)}<span class="where">${esc(h.file.path)}</span></div><button class="btn btn-quiet" data-act="clear-file">${icon("close")}${esc(t("home.remove"))}</button></div>`
    : `<div class="drop" id="drop">${icon("frame", "big")}<strong>${esc(t("home.dropTitle"))}</strong><span class="or">${esc(t("home.dropHint"))}</span><button class="btn" data-act="pick-file">${esc(t("home.chooseFile"))}</button></div>`;
  return `
    <div id="credit"></div>
    <h1 id="homehead">${esc(t("home.title"))}</h1>
    <p class="lead">${esc(t("app.tagline"))}</p>
    <div class="stack">
      ${picked}
      <div class="formrow2">
      <div class="field"><label for="url">${esc(t("home.linkLabel"))}</label><input class="input" id="url" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="${esc(t("home.pastePlaceholder"))}" value="${esc(h.url)}"></div>
      <div class="field"><label for="lang">${esc(t("home.languageLabel"))}</label><select class="select" id="lang">${languageOptions(h.lang)}</select></div>
      </div>
      <div id="pre" class="pre" aria-live="polite">${preHtml()}</div>
      <p class="formerr" id="homeerr" role="alert" ${h.error ? "" : "hidden"}>${esc(h.error)}</p>
      <div id="makebtn">${makeButton()}</div>
    </div>
    <section class="nowplaying" id="nowplaying" hidden></section>
    <section class="recent" id="recentsec"><h2>${esc(t("home.recent"))}</h2><div id="recent">${recentRows()}</div></section>`;
}

function repaintPre() {
  const pre = document.getElementById("pre");
  if (pre) pre.innerHTML = preHtml();
  const mb = document.getElementById("makebtn");
  if (mb) mb.innerHTML = makeButton();
}

let preTimer;
/** Ask what this request would do and cost, a moment after the file, the link or the language changed. */
function schedulePrecheck(delay = 0) {
  const h = S.home;
  clearTimeout(preTimer);
  h.confirmAgain = false;
  const body = h.file ? { path: h.file.path } : /^https?:\/\/\S+$/i.test(h.url.trim()) ? { url: h.url.trim() } : null;
  if (!body) {
    h.pre = null;
    h.preKey = "";
    return repaintPre();
  }
  const key = JSON.stringify([body, h.lang]);
  h.pre = "checking";
  h.preKey = key;
  repaintPre();
  preTimer = setTimeout(async () => {
    try {
      // the link field: the person typed or pasted it (only such a link is read directly)
      const r = await api("/api/precheck", "POST", { ...body, ...(body.url ? { typed: true } : {}), lang: h.lang });
      if (S.home.preKey === key) S.home.pre = r;
    } catch (e) {
      if (S.home.preKey === key) S.home.pre = e.json?.problem ? { problem: e.json.problem } : null;
    }
    if (S.home.preKey === key) repaintPre();
  }, delay);
}

async function renderHome() {
  S.home.lang ??= S.settings.subtitleLang;
  $app.innerHTML = shell({ name: "home" }, paintHome());
  startNowPlaying();
  if (S.home.file || S.home.url) schedulePrecheck(0);
  await refreshJobs();
  const box = document.getElementById("recent");
  if (box) box.innerHTML = recentRows();
  // the list follows what happens while this page is open (a film made from VLC or a right-click, a question that was
  // answered): looked at every few seconds, painted only when something changed
  let recentShown = box ? recentRows() : "";
  timers.push(
    setInterval(async () => {
      await refreshJobs().catch(() => undefined);
      const list = document.getElementById("recent");
      const rows = recentRows();
      if (list && rows !== recentShown) {
        recentShown = rows;
        list.innerHTML = rows;
      }
    }, 3000),
  );
  // running low on credit: said once, on the start screen only
  api("/api/key")
    .then((k) => {
      S.key = k;
      const el = document.getElementById("credit");
      if (el && k.connected && k.lowCredit)
        el.innerHTML = `<aside class="lowcredit" role="status">${icon("alert")}<span>${esc(t("home.lowCredit", { hours: hoursText(k.hoursLeft ?? 0) }))}</span><a class="btn" href="https://openrouter.ai/settings/credits" target="_blank" rel="noopener">${esc(t("home.addCredit"))}</a></aside>`;
    })
    .catch(() => undefined);
  // after an update: a calm note, once ("Updated to v0.2.5" and what changed); it counts as seen once a focused window
  // showed it (a window that is only loaded in the background, as in tests, does not use it up)
  const upd = await api("/api/updates").catch(() => null);
  if (upd?.justUpdated && route().name === "home" && document.getElementById("recentsec") && !document.getElementById("updnote")) {
    const j = upd.justUpdated;
    document.getElementById("recentsec").insertAdjacentHTML(
      "beforebegin",
      `<aside class="prompt" id="updnote" role="status"><strong>${esc(t("updates.updated", { version: j.to }))}</strong>${j.notes ? `<p>${esc(j.notes)}</p>` : ""}<div class="btnrow"><button class="btn btn-quiet" data-act="upd-close">${esc(t("updates.close"))}</button></div></aside>`,
    );
    const markSeen = () => void api("/api/updates/seen", "POST", {}).catch(() => undefined);
    if (document.hasFocus()) markSeen();
    else window.addEventListener("focus", markSeen, { once: true });
  }
  const ext = await api("/api/extension").catch(() => null);
  // the "get the extension" reminder only where the overlay does not exist (on Windows it is the way in every browser)
  if (ext?.remind && !overlaySupported() && document.getElementById("recentsec") && !document.getElementById("extprompt")) {
    document.getElementById("recentsec").insertAdjacentHTML(
      "beforebegin",
      `<aside class="prompt" id="extprompt"><strong>${esc(t("ext.promptTitle"))}</strong><p>${esc(t("ext.promptBody"))}</p><div class="btnrow"><a class="btn btn-primary" href="#/extension">${esc(t("setup.extension"))}</a><button class="btn btn-quiet" data-act="ext-later">${esc(t("ext.later"))}</button><button class="btn btn-quiet" data-act="ext-never">${esc(t("ext.never"))}</button></div></aside>`,
    );
  }
}

function setHomeError(text) {
  S.home.error = text;
  const el = document.getElementById("homeerr");
  if (el) {
    el.textContent = text;
    el.hidden = !text;
  }
}

function pickedFile(path) {
  S.home.file = { path, name: baseName(path) };
  S.home.error = "";
  $app.innerHTML = shell({ name: "home" }, paintHome());
  document.getElementById("recent").innerHTML = recentRows();
  schedulePrecheck(0);
}

async function chooseFile() {
  try {
    const { path } = await api("/api/pick-file", "POST");
    if (path) pickedFile(path);
  } catch {
    setHomeError(t("error.generic.title"));
  }
}

async function handleDrop(dt) {
  const file = dt.files && dt.files[0];
  if (file) {
    try {
      const { path } = await api("/api/resolve-file", "POST", { name: file.name, size: file.size });
      if (path) pickedFile(path);
      else setHomeError(t("home.dropNotFound"));
    } catch {
      setHomeError(t("home.dropNotFound"));
    }
    return;
  }
  const link = (dt.getData("text/uri-list") || dt.getData("text/plain") || "").trim();
  if (/^https?:\/\//i.test(link)) {
    S.home.url = link.split(/\s/)[0];
    const el = document.getElementById("url");
    if (el) el.value = S.home.url;
    schedulePrecheck(0);
  }
}

async function makeSubtitles(extra = {}) {
  const h = S.home;
  if (h.busy) return; // a second click while the first is being sent does nothing
  const body = h.file ? { path: h.file.path } : h.url.trim() ? { url: h.url.trim() } : null;
  if (!body && !extra.body) return setHomeError(t("home.needSource"));
  h.busy = true;
  repaintPre();
  try {
    const { job } = await api("/api/jobs", "POST", { ...(extra.body || body), ...(!extra.body && body?.url ? { typed: true } : {}), lang: extra.lang || h.lang, source: "window", ...(extra.force ? { force: true } : {}), ...(extra.confirmPaid ? { confirmPaid: true, ...(typeof extra.approvedUsd === "number" ? { approvedUsd: extra.approvedUsd } : {}) } : {}) });
    h.busy = false;
    h.file = null;
    h.url = "";
    h.error = "";
    h.pre = null;
    h.confirmAgain = false;
    location.hash = `#/job/${job.id}`;
  } catch (e) {
    h.busy = false;
    repaintPre();
    // never the raw message of the failed call: plain words, and the form stays as it was so the person can try again
    setHomeError(t("error.generic.body"));
  }
}

// ---------------------------------------------------------------- job

function stepMark(s) {
  if (s.state === "done") return icon("check");
  if (s.state === "skipped") return icon("dash");
  return "";
}

/** What the "read" step said when the text came from the sound; any other outcome there means subtitles were found. */
const FROM_SOUND = new Set(["detail.transcribe", "detail.listenChosen", "detail.transcriptReused", "detail.urlAudio", "detail.streamAudio", "detail.firstMinutes"]);
/** The sound of a link or a page is fetched first and listened to after: the step has a progress only from the listening on. */
const FETCHED_SOUND = new Set(["detail.urlAudio", "detail.streamAudio"]);
const fetchingSound = (s) => s.id === "read" && s.state === "active" && typeof s.progress !== "number" && FETCHED_SOUND.has(s.detail?.key);

function stepHtml(s) {
  // subtitles found (online, next to the film, inside it, on the page): the step says that, not "Reading the film"
  const found = s.id === "read" && s.state === "done" && s.detail && !FROM_SOUND.has(s.detail.key);
  const name = found ? msg(s.detail) : t(`step.${s.id}`);
  const detail = found ? "" : fetchingSound(s) ? t("overlay.step.sound") : s.state === "skipped" ? (s.detail ? msg(s.detail) : t("step.skipped")) : s.detail && s.state !== "pending" ? msg(s.detail) : "";
  let bar = "";
  if (s.state === "active" && (s.id === "read" || s.id === "translate")) {
    bar = typeof s.progress === "number" ? `<div class="bar"><i style="--p:${s.progress.toFixed(3)}"></i></div>` : `<div class="bar unknown"><i></i></div>`;
  }
  return `<li class="step ${esc(s.state)}"><span class="mark">${stepMark(s)}</span><span class="name">${esc(name)}</span>${detail ? `<p class="detail">${esc(detail)}</p>` : ""}${bar}</li>`;
}

/**
 * A paid step that waits for the person's yes (confirmPaid): a calm price card, never a red failure. "English subtitles
 * found. Translate them to Bulgarian for about EUR 0.01?" / "No subtitles exist for this film yet. Make them from the
 * sound for about EUR 0.30?" ("last time" only when an earlier request really found nothing).
 */
function askHtml(job) {
  const e = job.error;
  const a = e.ask || {};
  const priced = typeof e.estimateUsd === "number" && e.estimateUsd > 0;
  const cost = priced ? money(e.estimateUsd) : "";
  const target = langWord(job.lang);
  let text;
  if (!priced) text = t("error.confirmPaid.body");
  // the film was listened to already (and that is paid): only the translation is left
  else if (a.where === "heard") text = t("ask.rest", { cost });
  else if (a.kind === "translate") text = a.from ? tLang("ask.translate", { lang: a.from, target, cost }) : t("ask.translateUnknown", { target, cost });
  else if (a.cappedHours) text = t("ask.capped", { cost, hours: a.cappedHours });
  else text = a.before ? t("ask.listenAgain", { when: whenText(a.before), cost }) : t("ask.listen", { cost });
  if (priced) text = `${text} ${atMostLine(e.estimateUsd, e.maxUsd)}`;
  const yes = !priced ? t("fix.confirmPlain") : a.kind === "translate" || a.where === "heard" ? t("ask.yesTranslate") : t("ask.yesListen");
  return `<div class="confirm" role="alertdialog" aria-label="${esc(text)}"><p>${esc(text)}</p><div class="btnrow"><button class="btn btn-primary" data-act="fix-confirm">${esc(yes)}</button><button class="btn btn-quiet" data-act="ask-no">${esc(t("ways.no"))}</button></div></div>`;
}

function errorHtml(job) {
  const e = job.error;
  const code = e.code;
  if (code === "confirmPaid") return askHtml(job);
  // always plain words: the technical text of an unexpected failure is never shown, only copied on request ("Copy details")
  const body = t(`error.${code}.body`);
  const fixes = {
    connect: `<button class="btn btn-primary" data-act="fix-connect">${esc(t("fix.connect"))}</button>`,
    credit: `<a class="btn btn-primary" href="https://openrouter.ai/settings/credits" target="_blank" rel="noopener">${esc(t("fix.credit"))}</a>`,
    settings: `<a class="btn btn-primary" href="${code === "cap" ? "#/settings/cap" : "#/settings"}">${esc(t("fix.settings"))}</a>`,
    confirm: `<button class="btn btn-primary" data-act="fix-confirm">${esc(typeof e.estimateUsd === "number" ? t("fix.confirm", { cost: money(e.estimateUsd) }) : t("fix.confirmPlain"))}</button>`,
    retry: "",
  };
  // trying again cannot help a refused address or a stream that cannot be listened to (fix "none")
  const retry = e.fix === "confirm" || e.fix === "none" ? "" : `<button class="btn" data-act="retry">${esc(t("fix.retry"))}</button>`;
  // the translation model failed: another one is OFFERED with its price (a new yes), never tried on its own
  const fallback = e.fallback && e.fallback.estimateUsd > 0 ? `<button class="btn" data-act="fix-fallback">${esc(t("fix.fallback", { model: e.fallback.label || e.fallback.model, cost: money(e.fallback.estimateUsd) }))}</button>` : "";
  const copy = code === "generic" && e.detail ? `<button class="btn btn-quiet" data-act="copy-detail">${esc(t("fix.copyDetails"))}</button>` : "";
  return `<div class="problem" role="alert"><h2>${esc(t(`error.${code}.title`))}</h2><p>${esc(body)}</p><div class="btnrow">${fixes[e.fix] || ""}${fallback}${retry}${copy}</div></div>`;
}

/** "Using: Bulgarian · Subs.Sab.bz · made for your exact file ✓ · in sync", and the quiet link to the other versions. */
function usingHtml(job) {
  const out = job.output;
  const v = out.version;
  const parts = [];
  parts.push(langName(v?.lang || job.lang));
  if (v?.kind === "online") parts.push(plainSite(v.site || out.onlineSource?.name || ""));
  else if (v?.kind === "ai") parts.push(t("ver.src.ai"));
  else if (v?.kind === "previous") parts.push(t("ver.src.previous"));
  else if (v?.kind === "file") parts.push(t("ver.src.file"));
  else if (out.onlineSource) parts.push(plainSite(out.onlineSource.name));
  if (v?.kind === "online" && v.fit) parts.push(t(`ver.fit.${v.fit}`));
  if (v?.timing) parts.push(t(`ver.timing.${v.timing}`));
  const url = v?.pageUrl || out.onlineSource?.url;
  const link = url && /^https?:\/\//i.test(url) ? ` <a href="${esc(url)}" target="_blank" rel="noopener">${esc(t("job.sourceLink"))}</a>` : "";
  const n = typeof job.alternatives === "number" && job.alternatives > 0 ? t("ver.linkCount", { n: job.alternatives }) : t("ver.link");
  const more = job.input.kind === "file" ? `<button class="linklike" data-act="ver-open" aria-expanded="false">${esc(n)}</button>` : "";
  return `<p class="using"><span class="label">${esc(t("ver.using"))}</span> ${esc(parts.join(" · "))}${link}</p>${more ? `<p class="usingmore">${more}</p>` : ""}<div id="versionbox"></div>`;
}

function versionRow(v) {
  const site = v.kind === "ai" ? t("ver.src.ai") : v.kind === "previous" ? `${t("ver.src.previous")}${v.site ? " · " + plainSite(v.site) : ""}` : v.kind === "file" ? t("ver.src.file") : plainSite(v.site || "");
  // how well it fits, and (for the one in use) whether its timing was confirmed: an exact-file match keeps its label even when the timing is unconfirmed
  const hint = [v.kind === "online" && v.fit ? t(`ver.hint.${v.fit}`) : "", v.timing === "uncertain" ? t("ver.hint.uncertain") : ""].filter(Boolean).join(" · ");
  const preview = v.preview ? `<blockquote class="preview">${esc(v.preview)}</blockquote>` : `<p class="hint">${esc(t("ver.noPreview"))}</p>`;
  const action = v.current ? `<span class="inuse">${icon("check")}${esc(t("ver.inUse"))}</span>` : `<button class="btn" data-act="ver-use" data-id="${esc(v.id)}">${esc(t("ver.use"))}</button>`;
  const link = v.pageUrl && /^https?:\/\//i.test(v.pageUrl) ? ` <a href="${esc(v.pageUrl)}" target="_blank" rel="noopener">${esc(t("job.sourceLink"))}</a>` : "";
  return `<li class="ver${v.current ? " now" : ""}"><div class="verhead"><strong>${esc(langName(v.lang || S.currentJob?.lang || ""))}</strong><span class="site">${esc(site)}</span></div>${hint ? `<p class="fit">${esc(hint)}${link}</p>` : link ? `<p class="fit">${link}</p>` : ""}${preview}<div class="verfoot">${action}</div></li>`;
}

/** The two manual ways, even when human-made subtitles are in use: each shows its price before anything runs. */
function waysHtml(w) {
  if (!w || (!w.translate && !w.listen)) return "";
  const from = w.translate?.from;
  const buttons = [
    w.translate ? `<button class="btn way" data-act="way-ask" data-way="translate"><span>${esc(from ? tLang("ways.translate", { lang: from }) : t("ways.translateUnknown"))}</span><span class="wayprice">${esc(t("ways.price", { cost: money(w.translateUsd) }))}</span></button>` : "",
    w.listen ? `<button class="btn way" data-act="way-ask" data-way="listen"><span>${esc(t("ways.listen"))}</span><span class="wayprice">${esc(t("ways.price", { cost: money(w.listenUsd) }))}</span></button>` : "",
  ].join("");
  return `<section class="ways"><h2>${esc(t("ways.title"))}</h2><p class="hint">${esc(t("ways.note"))}</p><div class="waybtns">${buttons}</div><div id="waybox"></div></section>`;
}

/** The price question for a manual way; the job starts only on "Go ahead". */
function askWay(way) {
  const w = S.ways;
  const box = document.getElementById("waybox");
  if (!w || !box) return;
  const usd = way === "listen" ? w.listenUsd : w.translateUsd;
  const cost = money(usd);
  const from = w.translate?.from;
  const text = `${way === "listen" ? t("ways.confirmListen", { cost }) : from ? tLang("ways.confirmTranslate", { lang: from, cost }) : t("ways.confirmTranslateUnknown", { cost })} ${atMostLine(usd, way === "listen" ? w.listenMaxUsd : w.translateMaxUsd)}`;
  box.innerHTML = `<div class="confirm" role="alertdialog" aria-label="${esc(text)}"><p>${esc(text)}</p><div class="btnrow"><button class="btn btn-primary" data-act="way-yes" data-way="${esc(way)}">${esc(t("ways.yes"))}</button><button class="btn btn-quiet" data-act="way-no">${esc(t("ways.no"))}</button></div></div>`;
}

const BEST_VERSIONS = 5;

/** The versions that are listed: the best five (the one in use always among them), then a "Show all (N)" link. */
function paintVersionBox() {
  const box = document.getElementById("versionbox");
  const items = S.versionItems;
  if (!box || !items) return;
  let shown = items;
  if (!S.verAll && items.length > BEST_VERSIONS) {
    shown = items.slice(0, BEST_VERSIONS);
    const current = items.find((v) => v.current);
    if (current && !shown.includes(current)) shown = [...shown.slice(0, BEST_VERSIONS - 1), current];
  }
  const more = items.length > shown.length ? `<p class="usingmore"><button class="linklike" data-act="ver-all">${esc(t("ver.showAll", { n: items.length }))}</button></p>` : "";
  box.innerHTML = `<section class="versions"><h2>${esc(t("ver.title"))}</h2>${items.length <= 1 ? `<p class="hint">${esc(t("ver.none"))}</p>` : ""}<ul>${shown.map(versionRow).join("")}</ul>${more}${waysHtml(S.ways)}</section>`;
}

async function openVersions() {
  const box = document.getElementById("versionbox");
  const btn = document.querySelector('[data-act="ver-open"]');
  if (!box || !S.currentJob) return;
  if (box.innerHTML) {
    box.innerHTML = "";
    btn?.setAttribute("aria-expanded", "false");
    return;
  }
  btn?.setAttribute("aria-expanded", "true");
  box.innerHTML = `<div class="estimate"><span class="sp" aria-hidden="true"></span><span>${esc(t("ver.loading"))}</span></div>`;
  try {
    const [list, ways] = await Promise.all([api(`/api/jobs/${S.currentJob.id}/versions`), api(`/api/jobs/${S.currentJob.id}/ways`).catch(() => null)]);
    S.ways = ways;
    S.versionItems = list.items;
    S.verAll = false;
    paintVersionBox();
  } catch {
    box.innerHTML = `<p class="note err">${esc(t("ver.failed"))}</p>`;
  }
}

async function useVersion(id) {
  const job = S.currentJob;
  const box = document.getElementById("versionbox");
  if (!job || !box) return;
  box.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    await api(`/api/jobs/${job.id}/version`, "POST", { id });
    lastJobJson = "";
    await renderJob(job.id);
  } catch {
    box.querySelectorAll("button").forEach((b) => (b.disabled = false));
    showNote(t("ver.failed"), true);
  }
}

function jobBody(job) {
  const state = job.state;
  const asking = state === "error" && job.error?.code === "confirmPaid";
  const statusIcon = state === "done" ? icon("check") : state === "error" && !asking ? icon("alert") : "";
  const statusText = asking ? t("state.ask") : t(`state.${state === "queued" ? "queued" : state}`);
  const canStop = state === "running" || state === "queued";
  const elapsedEnd = job.finishedAt ?? Date.now();
  const elapsed = job.startedAt ? formatDuration(elapsedEnd - job.startedAt) : "0 " + t("unit.sec");
  const title = job.input.title || job.input.url || "";
  const out = job.output;
  const tvOn = S.tvPlaying.has(job.id);
  const play = job.canPlay
    ? `<button class="btn btn-primary" data-act="play-vlc">${icon("play")}${esc(t("job.playVlc"))}</button>
       <button class="btn" data-act="${tvOn ? "stop-tv" : "play-tv"}">${icon("tv")}${esc(t(tvOn ? "job.stopTv" : "job.playTv"))}</button>`
    : "";
  const done = state === "done";
  const srcHtml = out ? usingHtml(job) : "";
  const savedHtml = out ? `<p class="saved"><span class="label">${esc(t("job.savedTo"))}</span><span class="path">${esc(out.path)}</span></p>${srcHtml}` : "";
  // subtitles from a site whose timing could not be checked against the sound: early/late nudges
  const nowMs = job.shiftMs || 0;
  const nextBtn = out?.version?.kind === "online" && job.input.kind === "file" ? `<button class="btn btn-quiet" data-act="ver-next">${icon("redo")}${esc(t("ver.next"))}</button>` : "";
  const nudge =
    done && out && (job.timingUncertain || nowMs !== 0)
      ? `<section class="nudge"><h2>${esc(t("nudge.title"))}</h2><p class="hint">${esc(t("nudge.hint"))}</p><div class="btnrow"><button class="btn" data-act="nudge-earlier">${icon("back")}${esc(t("nudge.earlier"))}</button><span class="nudge-now" aria-live="polite">${esc(t("nudge.now", { seconds: (nowMs >= 0 ? "+" : "") + (nowMs / 1000).toFixed(1) }))}</span><button class="btn" data-act="nudge-later">${esc(t("nudge.later"))}${icon("next")}</button>${nextBtn}</div></section>`
      : "";
  // steps that were never needed and never ran (the online search before it exists) are not shown while waiting
  const shown = job.steps.filter((s) => !(s.id === "search" && (s.state === "pending" || (s.state === "skipped" && !s.detail))));
  const expected = typeof job.estimateUsd === "number" && !done && job.estimateUsd > 0 ? `<div><dt>${esc(t("job.estimate"))}</dt><dd>${esc(money(job.estimateUsd))}</dd></div>` : "";
  const stepsHtml = `<ol class="steps${done ? " compact" : ""}">${shown.map(stepHtml).join("")}</ol>
    <dl class="facts">
      <div><dt>${esc(t("job.elapsed"))}</dt><dd id="elapsed">${esc(elapsed)}</dd></div>
      <div><dt>${esc(t("job.cost"))}</dt><dd>${esc(jobCost(job))}</dd></div>
      ${expected}
      ${out ? `<div><dt>&nbsp;</dt><dd>${esc(t("job.lines", { n: out.cues }))}</dd></div>` : ""}
    </dl>`;
  // only work that cost money can be paid for again; free subtitles need no "again"
  const canAgain = !canStop && (job.input.kind === "file" || job.input.kind === "url") && state === "done" && ["translate", "transcribe", "cached"].includes(job.route);
  const actionsHtml = `<div class="note" id="jobnote" hidden></div>
    <div id="againbox"></div>
    <div class="btnrow actions">
      ${out ? `<button class="btn" data-act="open-folder">${icon("folder")}${esc(t("job.openFolder"))}</button>` : ""}
      ${play}
      ${out ? `<button class="btn" data-act="download">${icon("download")}${esc(t("job.download"))}</button>` : ""}
      ${canStop ? `<button class="btn btn-danger" data-act="cancel">${icon("stop")}${esc(t("job.cancel"))}</button>` : ""}
      ${canAgain ? `<button class="btn btn-quiet" data-act="again">${icon("redo")}${esc(t("job.again"))}</button>` : ""}
      ${!canStop ? `<button class="btn btn-quiet" data-act="remove">${esc(t("job.remove"))}</button>` : ""}
    </div>`;
  const head = `<h1>${esc(t("job.heading", { name: title }))}</h1>
    <div class="status ${esc(asking ? "ask" : state)}" role="status">${statusIcon}<span>${esc(statusText)}</span></div>
    ${job.error ? errorHtml(job) : ""}`;
  // waiting for a yes: the price card alone, nothing has started (no steps, no "expected" line repeating the price)
  if (asking) return `${head}<div style="height:1.2rem"></div>${actionsHtml}`;
  return done ? `${head}${savedHtml}${nudge}${actionsHtml}${stepsHtml}` : `${head}${stepsHtml}${savedHtml}${actionsHtml}`;
}

let lastJobJson = "";
async function renderJob(id) {
  lastJobJson = "";
  $app.innerHTML = shell({ name: "job" }, `<h1>&nbsp;</h1>`);
  const paint = async () => {
    let job;
    try {
      job = (await api(`/api/jobs/${id}`)).job;
    } catch {
      clearTimers();
      location.hash = "#/";
      return;
    }
    const json = JSON.stringify(job);
    if (json !== lastJobJson) {
      lastJobJson = json;
      S.currentJob = job;
      const note = document.getElementById("jobnote");
      const keep = note && !note.hidden ? { text: note.textContent, err: note.classList.contains("err") } : null;
      const againHtml = document.getElementById("againbox")?.innerHTML || "";
      $app.innerHTML = shell({ name: "job" }, jobBody(job));
      if (keep) showNote(keep.text, keep.err);
      if (againHtml) document.getElementById("againbox").innerHTML = againHtml;
      if (job.state !== "running" && job.state !== "queued") clearTimers();
    } else if (job.state === "running" || job.state === "queued") {
      const el = document.getElementById("elapsed");
      if (el && job.startedAt) el.textContent = formatDuration(Date.now() - job.startedAt);
    }
  };
  await paint();
  timers.push(setInterval(paint, 1000));
}

function showNote(text, err = false) {
  const el = document.getElementById("jobnote");
  if (!el) return;
  el.textContent = text;
  el.className = `note${err ? " err" : ""}`;
  el.hidden = !text;
}

// every resend names the job it repeats: the app keeps that job's origin (a page's link stays a page's), never the window's
const sourceOf = (job) => ({ ...(job.input.kind === "file" ? { path: job.input.path, ...(job.videoUri ? { uri: job.videoUri } : {}) } : { url: job.input.url }), resendOf: job.id });

/** Text to the clipboard from a click; falls back to a hidden textarea where the clipboard API is not allowed. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

async function jobAction(act) {
  const job = S.currentJob;
  if (!job) return;
  try {
    if (act === "open-folder") await api(`/api/jobs/${job.id}/open-folder`, "POST");
    else if (act === "play-vlc") await api(`/api/jobs/${job.id}/play-vlc`, "POST");
    else if (act === "cancel") await api(`/api/jobs/${job.id}/cancel`, "POST");
    else if (act === "remove") {
      await api(`/api/jobs/${job.id}`, "DELETE");
      location.hash = "#/";
    } else if (act === "retry") {
      // the same request again; a yes the person gave for its price still stands for that price (finished batches are not paid again)
      const yes = job.confirmPaid ? { confirmPaid: true, ...(typeof (job.approvedUsd ?? job.estimateUsd) === "number" ? { approvedUsd: job.approvedUsd ?? atMost(job.estimateUsd) } : {}) } : {};
      const { job: next } = await api("/api/jobs", "POST", { ...sourceOf(job), lang: job.lang, source: "window", ...yes, ...(job.model ? { model: job.model } : {}), ...(job.way ? { way: job.way } : {}) });
      location.hash = `#/job/${next.id}`;
    } else if (act === "ask-no") {
      // "Not now": nothing was done or paid for; the question goes away
      await api(`/api/jobs/${job.id}`, "DELETE").catch(() => undefined);
      location.hash = "#/";
    } else if (act === "fix-fallback") {
      // the offered model, at the price on the button: a new yes; what the first model finished is reused
      const f = job.error?.fallback;
      if (!f) return;
      const { job: next } = await api("/api/jobs", "POST", { ...sourceOf(job), lang: job.lang, source: "window", confirmPaid: true, approvedUsd: atMost(f.estimateUsd, f.maxUsd), model: f.model, ...(job.way ? { way: job.way } : {}) });
      location.hash = `#/job/${next.id}`;
    } else if (act === "copy-detail") {
      await copyText(`Subtitly ${S.version}
${job.error?.code ?? ""}
${job.error?.detail ?? ""}`);
      showNote(t("fix.copied"));
    } else if (act === "fix-confirm") {
      // the person saw the price on the card and agrees: the yes covers that price, never a dearer step
      const price = typeof job.error?.estimateUsd === "number" ? { approvedUsd: atMost(job.error.estimateUsd, job.error.maxUsd) } : {};
      const { job: next } = await api("/api/jobs", "POST", { ...sourceOf(job), lang: job.lang, source: "window", confirmPaid: true, ...price, ...(job.model ? { model: job.model } : {}), ...(job.way ? { way: job.way } : {}) });
      location.hash = `#/job/${next.id}`;
    } else if (act === "ver-open") {
      await openVersions();
    } else if (act === "way-ask") {
      askWay(S.lastWay);
    } else if (act === "way-no") {
      const box = document.getElementById("waybox");
      if (box) box.innerHTML = "";
    } else if (act === "way-yes") {
      // the person saw the price and agrees: the job of its own makes the AI version; the file in use is kept as an earlier one
      const w = S.ways;
      const shown = w ? (S.lastWay === "listen" ? atMost(w.listenUsd, w.listenMaxUsd) : atMost(w.translateUsd, w.translateMaxUsd)) : undefined;
      const { job: next } = await api("/api/jobs", "POST", { ...sourceOf(job), lang: job.lang, way: S.lastWay, confirmPaid: true, ...(typeof shown === "number" && shown > 0 ? { approvedUsd: shown } : {}), source: "window" });
      location.hash = `#/job/${next.id}`;
    } else if (act === "ver-use") {
      await useVersion(S.lastVerId);
    } else if (act === "ver-next") {
      try {
        await api(`/api/jobs/${job.id}/version/next`, "POST", {});
        lastJobJson = "";
        await renderJob(job.id);
      } catch {
        showNote(t("ver.noNext"), true);
      }
    } else if (act === "nudge-earlier" || act === "nudge-later") {
      await api(`/api/jobs/${job.id}/shift`, "POST", { ms: act === "nudge-later" ? 500 : -500 });
      lastJobJson = "";
      await renderJob(job.id);
    } else if (act === "again") {
      // translating again is paid again: the price is shown first
      const box = document.getElementById("againbox");
      // a version made by a manual way ("from the sound" / "translate the English subtitles") is made again the same way, at that way's price
      let usd;
      let max;
      if (job.way) {
        const w = await api(`/api/jobs/${job.id}/ways`).catch(() => null);
        usd = job.way === "listen" ? w?.listenUsd : w?.translateUsd;
        max = job.way === "listen" ? w?.listenMaxUsd : w?.translateMaxUsd;
      }
      if (usd === undefined) {
        const p = await api("/api/precheck", "POST", { ...sourceOf(job), lang: job.lang });
        usd = p.redoUsd ?? p.estimateUsd;
        max = p.redoUsd !== undefined ? p.redoMaxUsd : p.maxUsd;
      }
      const cost = money(usd ?? 0);
      // the yes is for the most it can cost
      S.againUsd = usd > 0 ? atMost(usd, max) : usd;
      const againText = `${t("again.confirm", { cost })} ${atMostLine(usd ?? 0, max)}`;
      if (box)
        box.innerHTML = `<div class="confirm" role="alertdialog" aria-label="${esc(againText)}"><p>${esc(againText)}</p><div class="btnrow"><button class="btn btn-primary" data-act="again-job-yes">${esc(t("again.yes"))}</button><button class="btn btn-quiet" data-act="again-job-no">${esc(t("again.no"))}</button></div></div>`;
    } else if (act === "again-job-no") {
      const box = document.getElementById("againbox");
      if (box) box.innerHTML = "";
    } else if (act === "again-job-yes") {
      // the person chose a manual way: the same way again (the price was shown and agreed), never swapped for the free search's file
      // the price was shown and agreed: the yes covers that price
      const yes = typeof S.againUsd === "number" && S.againUsd > 0 ? { confirmPaid: true, approvedUsd: S.againUsd } : job.way ? { confirmPaid: true } : {};
      const { job: next } = await api("/api/jobs", "POST", { ...sourceOf(job), lang: job.lang, force: true, source: "window", ...yes, ...(job.way ? { way: job.way } : {}) });
      location.hash = `#/job/${next.id}`;
    } else if (act === "download") {
      const res = await fetch(`/api/jobs/${job.id}/subtitles.srt`, { headers: S.token ? { "X-Subtitly-Token": S.token } : {} });
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${job.input.title || "subtitles"}.${job.lang}.srt`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } else if (act === "play-tv") {
      showNote(t("job.tvSending"));
      const r = await api(`/api/jobs/${job.id}/play-tv`, "POST", {});
      S.tvPlaying.add(job.id);
      lastJobJson = "";
      await renderJob(job.id);
      showNote(r.compatibility === "maybe" ? `${t("job.tvStarted")} ${t("job.tvMaybe")}` : t("job.tvStarted"));
    } else if (act === "stop-tv") {
      await api("/api/tv/stop", "POST", {});
      S.tvPlaying.delete(job.id);
      lastJobJson = "";
      await renderJob(job.id);
      showNote(t("job.tvStopped"));
    } else if (act === "fix-connect") {
      location.hash = "#/settings";
      setTimeout(() => startConnect(), 150);
    }
  } catch (e) {
    if (act === "play-vlc" && e.status === 404) showNote(t("job.vlcMissing"), true);
    else if (act === "play-tv" && e.message === "no-tv") showNote(t("job.tvNeedsIp"), true);
    else if (act === "play-tv") showNote(t("job.tvFailed"), true);
    else showNote(t("error.generic.title"), true);
  }
}

// ---------------------------------------------------------------- settings

function modelOptions(list, current, group) {
  return list
    .map((m) => {
      const cost = m.usdPer2hFilm === undefined ? t("settings.modelCostUnknown") : t("settings.modelCost", { cost: money(m.usdPer2hFilm) });
      const tag = m.recommended ? t("settings.recommended") : m.bestQuality ? t("settings.bestQuality") : "";
      return `<label class="opt"><input type="radio" name="${group}" value="${esc(m.id)}" ${m.id === current ? "checked" : ""}><span class="n">${esc(m.label)}${tag ? `<span class="tag">${esc(tag)}</span>` : ""}</span><span class="c">${esc(cost)}</span></label>`;
    })
    .join("");
}

/** Credit, the key's own limit, what that buys in hours of video at the chosen models. */
function accountFacts(k) {
  const rows = [];
  if (typeof k.creditLeftUsd === "number") rows.push([t("settings.creditLeft"), money(k.creditLeftUsd)]);
  if (typeof k.usageUsd === "number") rows.push([t("settings.spent"), money(k.usageUsd)]);
  if (typeof k.limitRemainingUsd === "number") rows.push([t("settings.limitLeft"), money(k.limitRemainingUsd)]);
  else if (k.limitUsd === null) rows.push([t("settings.noLimit"), ""]);
  const hours = typeof k.hoursLeft === "number" ? `<p class="hours">${icon("player")}<span>${esc(t("settings.hoursLeft", { hours: hoursText(k.hoursLeft) }))}</span></p>` : "";
  const dl = rows.length ? `<dl class="facts account-facts">${rows.map(([a, b]) => (b ? `<div><dt>${esc(a)}</dt><dd>${esc(b)}</dd></div>` : `<div><dt>${esc(a)}</dt><dd>&nbsp;</dd></div>`)).join("")}</dl>` : "";
  return dl + hours;
}

function accountHtml() {
  const k = S.key;
  if (!k) return `<p class="hint">${esc(t("settings.checking"))}</p>`;
  const pending = k.state === "pending";
  if (k.connected) {
    const parts = [];
    if (k.label) parts.push(esc(k.label));
    if (k.last4) parts.push(esc(t("settings.keyEnds", { last4: k.last4 })));
    if (k.isFreeTier) parts.push(esc(t("settings.noCredit")));
    return `<div class="account"><span class="pill ok"><span class="dot"></span>${esc(t("settings.connected"))}</span>${parts.map((p) => `<span class="hint">${p}</span>`).join("")}</div>
      ${accountFacts(k)}
      <div class="btnrow" style="margin-top:1rem"><a class="btn" href="https://openrouter.ai/settings/credits" target="_blank" rel="noopener">${icon("external")}${esc(t("fix.credit"))}</a><button class="btn btn-quiet" data-act="disconnect">${esc(t("settings.disconnect"))}</button></div>`;
  }
  return `<div class="account"><span class="pill off"><span class="dot"></span>${esc(t("settings.notConnected"))}</span></div>
    <div class="btnrow" style="margin-top:1rem"><button class="btn btn-primary" data-act="connect" ${pending ? "disabled" : ""}>${esc(t("settings.connect"))}</button></div>
    <p class="hint" id="connecthint">${esc(pending ? t("settings.waiting") : t("settings.connectHint"))}</p>
    <details class="paste"><summary>${esc(t("settings.pasteKey"))}</summary>
      <div class="keyrow"><input class="input" id="keyin" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(t("settings.keyPlaceholder"))}" aria-label="${esc(t("settings.keyLabel"))}"><button class="btn" data-act="save-key">${esc(t("settings.saveKey"))}</button></div>
      <p class="formerr" id="keyerr" role="alert" hidden></p>
    </details>`;
}

const SETUP_ITEMS = ["rightClick", "vlc", "startup"];

/** The two VLC preferences (their strings are settings.<key> and settings.<key>Hint). Same backup and undo as the VLC item itself. */
function vlcOption(key, on, cls = "", disabled = false) {
  return `<label class="sw ${cls}"><input type="checkbox" data-setting="${key}" ${on ? "checked" : ""} ${disabled ? "disabled" : ""}><span class="swt"><span class="swn">${esc(t(`settings.${key}`))}</span><span class="swh">${esc(t(`settings.${key}Hint`))}</span></span></label>`;
}

function setupSwitches() {
  const st = S.setup;
  if (!st || !st.supported) return "";
  const s = S.settings;
  const rows = SETUP_ITEMS.map(
    (item) =>
      `<label class="sw"><input type="checkbox" data-setup="${item}" ${st.items[item] ? "checked" : ""}><span class="swt"><span class="swn">${esc(t(`setup.${item}`))}</span><span class="swh">${esc(t(`setup.${item}Hint`, { key: S.vlcHotkey }))}</span></span></label>`,
  ).join("");
  // the VLC preferences only matter while VLC is switched on: greyed and locked when it is off (as in the setup)
  const vlcOn = !!st.items.vlc;
  const big = `<div class="vlcset" id="vlcset" ${vlcOn ? "" : "data-off"}>${vlcOption("vlcUseLang", s.vlcUseLang, "", !vlcOn)}${vlcOption("vlcOffer", s.vlcOffer, "", !vlcOn)}${vlcOption("vlcBigText", s.vlcBigText, "", !vlcOn)}</div>`;
  return `<section class="section"><h2>${esc(t("settings.setup"))}</h2><p class="hint" style="margin:0 0 0.8rem">${esc(t("settings.setupHint"))}</p>${rows}${big}<p class="note" id="setupnote" hidden></p><div class="btnrow" style="margin-top:1rem"><a class="btn btn-quiet" href="#/setup" data-act="run-setup">${icon("redo")}${esc(t("settings.runSetup"))}</a></div></section>`;
}

function agoText(ms) {
  const d = Math.max(0, Date.now() - ms);
  const min = Math.floor(d / 60000);
  if (min < 1) return t("time.justNow");
  if (min < 60) return t("time.minutesAgo", { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("time.hoursAgo", { n: h });
  return t("time.daysAgo", { n: Math.floor(h / 24) });
}

/** The optional extension in Settings: seen where and when, its folder. */
function extensionBody(e) {
  const status = e.installed ? (e.browser ? t("ext.seenIn", { browser: e.browser, when: agoText(e.lastSeen) }) : t("ext.seen", { when: agoText(e.lastSeen) })) : t("ext.notSeen");
  const again = e.ask === "never" ? `<button class="btn btn-quiet" data-act="ext-ask">${esc(t("ext.askAgain"))}</button>` : "";
  // the folder a Chromium browser loads it from (Subtitly keeps it up to date): to load it in another browser, or again
  const folder = e.folder ? `<div class="field extfolder"><label>${esc(t("ext.folderLabel"))}</label><code class="path" id="extpath">${esc(e.folder)}</code><span class="btnrow" style="margin-top:0.6rem"><button class="btn btn-quiet" data-act="ext-copy">${icon("copy")}${esc(t("ext.copyFolder"))}</button></span></div>` : "";
  return `<p class="hint extstatus">${esc(status)}</p>${folder}<div class="btnrow"><a class="btn" href="#/extension">${esc(e.installed ? t("ext.anotherBrowser") : t("ext.get"))}</a>${again}</div>`;
}

/**
 * Settings > Browser. Windows: the overlay leads (it works in every browser, nothing to install), with its switch and
 * rules and the tray's "Get subtitles for what's playing"; the extension for Chromium browsers is an optional extra,
 * folded away unless it is in use. Elsewhere there is no overlay and the extension is the browser way, as before.
 */
function browserSection() {
  const e = S.ext;
  if (!overlaySupported()) return e ? `<section class="section"><h2>${esc(t("ext.title"))}</h2>${extensionBody(e)}</section>` : "";
  const open = !!e?.installed;
  const more = e ? `<details class="brmore" ${open ? "open" : ""}><summary>${esc(t("browser.more"))}</summary><p class="hint brmorehint">${esc(t("browser.moreHint"))}</p>${extensionBody(e)}</details>` : "";
  return `<section class="section" id="brsec"><h2>${esc(t("settings.browser"))}</h2><p class="brlead">${esc(t("browser.lead"))}</p>${overlaySection()}<p class="hint brtray">${esc(t("browser.tray", { item: t("tray.overlayGet") }))}</p>${more}</section>`;
}

/** Subtitles over any player (no extension): Windows only, the app reads what Windows says is playing. */
const overlaySupported = () => /Windows/i.test(navigator.userAgent);

// ---------------------------------------------------------------- Home: "Playing now" (the overlay's panel)

/** What plays now and what the overlay does with it, with its buttons. The title is shown here, never stored. */
function nowPlayingHtml(o) {
  const head = `<h2>${esc(t("home.overlay.title"))}</h2>`;
  if (!o.mode) return `${head}<p class="np-line">${esc(t("home.overlay.off"))}</p><div class="btnrow np-buttons"><button class="btn" data-ov="mode-on">${esc(t("home.overlay.turnOn"))}</button></div>`;
  if (!o.playing) return `${head}<p class="np-line np-quiet">${esc(t("home.overlay.nothing"))}</p>`;
  const offset = typeof o.offsetMs === "number" && o.offsetMs !== 0 ? `${o.offsetMs > 0 ? "+" : "−"}${Math.abs(o.offsetMs / 1000).toFixed(1)} s` : "";
  const states = {
    new: t("home.overlay.new"),
    asking: t("home.overlay.asking"),
    searching: t("overlay.searching"),
    confirm: t("home.overlay.confirm", { title: o.matched || "" }),
    paid: t("home.overlay.paid"),
    // a paid job runs: the real step and how far, and the first minutes once they are over the video
    working: o.work ? `${t(`overlay.step.${o.work.step || "start"}`)} ${o.work.percent}%${o.work.minutes ? ` ${t(o.work.next ? "overlay.nextMinutes" : "overlay.firstMinutes", { minutes: o.work.minutes })}` : ""}` : `${t("offer.working")}…`,
    showing: t("home.overlay.showing", { n: o.lines ?? 0, source: o.source || "" }),
    hidden: t("home.overlay.hidden"),
    // after "No" or "Wrong subtitles?": some were found, none of the others fit. With it, the sound: its price, or why not
    none: [t(o.other ? "overlay.noneOther" : "overlay.none") + ".", soundLine(o.sound)].filter(Boolean).join(" "),
    // a paid job did not finish: why, and what helps
    failed: o.failure ? `${t(`error.${o.failure.code}.title`)}. ${t(`error.${o.failure.code}.body`)}` : t("offer.failed"),
    // the whole message: what works instead (the site's own CC, a browser whose address the app reads)
    platform: t("overlay.platform", { browser: o.playing.app }),
    // not asked by itself because of a rule (Settings), or the card was closed
    declined: declinedText(o),
  };
  const b = (act, label, cls = "btn") => `<button class="${cls}" data-ov="${act}">${esc(label)}</button>`;
  const buttons = [];
  if (o.state === "showing") {
    // Earlier / Later move the subtitles by half a second; between them, how far they are moved now
    const nudge = (act, label, title) => `<button class="btn btn-quiet" data-ov="${act}" title="${esc(title)}">${esc(label)}</button>`;
    buttons.push(b("hide", t("tray.overlayHide")), `<span class="np-nudge">${nudge("earlier", t("home.overlay.earlier"), `${t("overlay.earlier")} (−0.5 s)`)}<span class="np-offset">${esc(offset || "0.0 s")}</span>${nudge("later", t("home.overlay.later"), `${t("overlay.later")} (+0.5 s)`)}</span>`, b("wrong", t("home.overlay.wrong"), "btn btn-quiet"));
  } else if (o.state === "hidden") {
    buttons.push(b("show", t("tray.overlayShow"), "btn btn-primary"), b("wrong", t("home.overlay.wrong"), "btn btn-quiet"));
  } else if (o.state === "platform") {
    // nothing to click here: the message says what works instead
  } else if (o.state === "working") {
    buttons.push(b("stop", t("job.cancel"), "btn btn-quiet"));
  } else if (o.state === "none" || o.state === "failed") {
    // "from the sound" one click away, its price on the button; else what unblocks it; and the search once more
    const snd = o.sound;
    const fix = o.failure?.fix;
    if (fix === "settings" || (snd?.state === "blocked" && snd.block === "cap")) buttons.push(b("settings", t("fix.settings"), "btn btn-primary"));
    else if (fix === "connect" || snd?.state === "blocked") buttons.push(b("settings", t("fix.connect"), "btn btn-primary"));
    else if (snd?.state === "ready") buttons.push(b("sound", t(o.state === "failed" ? "overlay.tryAgainPrice" : "overlay.soundMake", { price: snd.price }), "btn btn-primary"));
    else if (snd?.state === "measure") buttons.push(b("measure", t("overlay.soundSeePrice"), "btn btn-primary"));
    buttons.push(b("get", t("home.overlay.searchAgain"), "btn btn-quiet"));
    if (o.canAsk) buttons.push(b("card", t("home.overlay.ask"), "btn btn-quiet"));
  } else if (o.canAsk && o.state !== "declined") {
    buttons.push(b("card", t("home.overlay.ask"), "btn btn-primary"));
  } else if (o.state !== "searching" && o.state !== "working" && o.state !== "asking" && o.state !== "confirm" && o.state !== "paid") {
    buttons.push(b("get", t("home.overlay.get"), "btn btn-primary"));
  }
  const warn = o.state === "showing" && o.uncertain ? `<p class="np-warn">${esc(t("overlay.uncertainHint"))}</p>` : "";
  return `${head}<p class="np-line"><span class="np-app">${esc(o.playing.app)}</span><span class="np-title" title="${esc(o.playing.title)}">${esc(o.playing.title)}</span></p>
    <p class="np-state" role="status">${esc(states[o.state] ?? "")}</p>${warn}
    ${buttons.length ? `<div class="btnrow np-buttons">${buttons.join("")}</div>` : ""}`;
}

/** "From the sound" in one sentence: what it costs at most, what stops it, or why it cannot be had (the button has the price). */
function soundLine(snd) {
  if (!snd) return "";
  if (snd.state === "ready") return [snd.site ? t("overlay.soundSite", { site: snd.site }) : "", t("price.atMost", { max: snd.max })].filter(Boolean).join(" ");
  if (snd.state === "blocked") return snd.block === "cap" ? t("overlay.soundCap", { price: snd.price, cap: snd.cap ?? "", left: snd.left ?? "" }) : t("overlay.soundNoKey");
  if (snd.state === "measure") return t("overlay.soundSeePriceWhy");
  const why = { noAddress: "overlay.soundNoAddress", noLength: "overlay.soundNoLength", live: "overlay.soundLive", tooLong: "overlay.soundTooLong" }[snd.why];
  return why ? t(why) : "";
}

/** Why the card did not come by itself for what plays now (Get subtitles still works). */
function declinedText(o) {
  if (o.reason === "short") return t("home.overlay.notShort", { n: o.minMinutes ?? 20 });
  if (o.reason === "unknown") return t("home.overlay.notUnknown");
  if (o.reason === "live") return t("home.overlay.notLive");
  if (o.reason === "site") return t("home.overlay.notSite", { site: o.site || "" });
  if (o.reason === "muted") return t("home.overlay.notMuted", { name: o.site || o.playing?.app || "" });
  if (o.reason === "music") return t("home.overlay.notMusic");
  return t("home.overlay.declined");
}

let npLast = "";
async function refreshNowPlaying() {
  const box = document.getElementById("nowplaying");
  if (!box) return;
  const o = await api("/api/overlay").catch(() => null);
  if (!o || !o.supported) {
    box.hidden = true;
    return;
  }
  const html = nowPlayingHtml(o);
  if (html === npLast && box.innerHTML) return;
  npLast = html;
  box.innerHTML = html;
  box.hidden = false;
}

function startNowPlaying() {
  if (!overlaySupported()) return;
  npLast = "";
  void refreshNowPlaying();
  timers.push(setInterval(() => void refreshNowPlaying(), 1000));
}

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-ov]");
  if (!el) return;
  el.disabled = true;
  await api("/api/overlay/action", "POST", { action: el.dataset.ov }).catch(() => null);
  if (el.dataset.ov === "mode-on" || el.dataset.ov === "mode-off") S.settings = await api("/api/settings").catch(() => S.settings);
  npLast = "";
  await refreshNowPlaying();
});
function overlaySection() {
  if (!overlaySupported()) return "";
  const s = S.settings;
  // "Offer for videos longer than [20] minutes": the number field sits where the sentence has {minutes}
  const [before, after = ""] = t("settings.overlayMin").split("{minutes}");
  const muted = s.overlayMuted || [];
  const mutedRow = muted.length
    ? `<div class="ovmuted"><span class="ovmuted-label">${esc(t("settings.overlayMuted"))}</span><span class="chips">${muted.map((n) => `<span class="chip">${esc(n)}<button type="button" data-act="ov-unmute" data-name="${esc(n)}" title="${esc(t("settings.overlayMutedRemove", { name: n }))}" aria-label="${esc(t("settings.overlayMutedRemove", { name: n }))}">×</button></span>`).join("")}</span>${muted.length > 1 ? `<button type="button" class="btn btn-quiet" data-act="ov-unmute-all">${esc(t("settings.overlayMutedClear"))}</button>` : ""}</div>`
    : "";
  return `<div class="ovsec" id="ovsec"><label class="sw"><input type="checkbox" data-setting="overlay" ${s.overlay ? "checked" : ""}><span class="swt"><span class="swn">${esc(t("settings.overlay"))}</span><span class="swh">${esc(t("settings.overlayHint"))}</span></span></label>
    <div class="ovrules">
      <div class="ovmin"><label for="ovmin">${esc(before.trim())}</label><input class="input" id="ovmin" type="number" inputmode="numeric" min="0" max="600" step="5" value="${esc(s.overlayMinMinutes ?? 20)}"><span>${esc(after.trim())}</span></div>
      <p class="hint">${esc(t("settings.overlayMinHint"))}</p>
      <label class="sw"><input type="checkbox" data-setting="overlayVideoSites" ${s.overlayVideoSites ? "checked" : ""}><span class="swt"><span class="swn">${esc(t("settings.overlaySites"))}</span><span class="swh">${esc(t("settings.overlaySitesHint"))}</span></span></label>
      ${mutedRow}
    </div></div>`;
}

/** Settings > the overlay's "Not offered for" list: one name back, or all of them. */
async function overlayUnmute(name) {
  const now = await api("/api/settings").catch(() => S.settings);
  const list = (now.overlayMuted || []).filter((n) => name !== undefined && n !== name);
  await saveSetting({ overlayMuted: name === undefined ? [] : list }).catch(() => undefined);
  const box = document.getElementById("ovsec");
  if (box) box.outerHTML = overlaySection();
}

/** The one line under "Updates": the version and what the updater is doing, in plain words. */
function updateLine(u) {
  const v = t("updates.version", { version: u.current });
  if (!u.supported) return `${v} · ${t("updates.unsupported")}`;
  const n = u.version || "";
  if (u.waitingForJob) return t("updates.waiting", { version: n });
  if (u.state === "checking") return `${v} · ${t("updates.checking")}`;
  if (u.state === "available") return t("updates.available", { version: n });
  if (u.state === "downloading") return t("updates.downloading", { version: n, percent: Math.round(u.percent || 0) });
  if (u.state === "ready") return t(u.auto ? "updates.ready" : "updates.readyManual", { version: n });
  if (u.state === "error") return `${v} · ${t(u.error === "offline" ? "updates.offline" : "updates.failed")}`;
  if (u.state === "none") return `${v} · ${t("updates.none")}`;
  return v;
}

function updatesSection() {
  const u = S.upd;
  if (!u) return "";
  const busy = u.state === "checking" || u.state === "downloading";
  const auto = `<label class="sw"><input type="checkbox" data-setting="autoUpdate" ${S.settings.autoUpdate !== false ? "checked" : ""} ${u.supported ? "" : "disabled"}><span class="swt"><span class="swn">${esc(t("updates.auto"))}</span><span class="swh">${esc(t("updates.autoHint"))}</span></span></label>`;
  const restart = u.supported && u.state === "ready" && !u.waitingForJob ? `<button class="btn btn-primary" data-act="upd-install">${esc(t("updates.restart"))}</button>` : "";
  const check = u.supported ? `<button class="btn" data-act="upd-check" ${busy ? "disabled" : ""}>${esc(t("updates.check"))}</button>` : "";
  const tool = u.ytdlp?.version ? `<p class="hint" style="margin-top:0.9rem">${esc(t("updates.ytdlp", { version: u.ytdlp.version }))}</p>` : "";
  return `<section class="section" id="updates"><h2>${esc(t("updates.title"))}</h2><p class="hint" style="margin:0 0 0.9rem" id="updline" role="status">${esc(updateLine(u))}</p>${auto}${restart || check ? `<div class="btnrow" style="margin-top:1rem">${restart}${check}</div>` : ""}${tool}</section>`;
}

/** Keep the Updates section current while a check or a download runs. */
async function refreshUpdates(force = false) {
  if (route().name !== "settings") return;
  const before = S.upd ? JSON.stringify(S.upd) : "";
  if (!force && S.upd && !["checking", "available", "downloading"].includes(S.upd.state) && !S.upd.waitingForJob) return;
  S.upd = await api("/api/updates").catch(() => S.upd);
  const box = document.getElementById("updates");
  if (box && S.upd && JSON.stringify(S.upd) !== before) box.outerHTML = updatesSection();
}

function spendingFields() {
  const s = S.settings;
  const spent = S.key?.connected && typeof S.key.monthSpentEur === "number" ? `<p class="hint">${esc(t("settings.capSpent", { cost: fmtEur(S.key.monthSpentEur) }))}</p>` : "";
  return `<div class="formrow limits" id="cap">
      <div class="field"><label for="capin">${esc(t("settings.capLabel"))}</label><div class="unitfield"><input class="input" id="capin" type="number" inputmode="decimal" min="0" step="1" placeholder="0" value="${s.monthlyCapEur ? esc(s.monthlyCapEur) : ""}"><span>${esc(t("settings.capUnit"))}</span></div><p class="hint">${esc(t("settings.capHint"))}</p>${spent}</div>
      <div class="field"><label for="lowin">${esc(t("settings.lowCreditLabel"))}</label><div class="unitfield"><input class="input" id="lowin" type="number" inputmode="decimal" min="0" step="1" value="${esc(s.lowCreditHours)}"><span>${esc(t("settings.lowCreditUnit"))}</span></div><p class="hint">${esc(t("settings.lowCreditHint"))}</p></div>
    </div>
    <div class="autotr" id="autotr" style="margin-top:1.2rem"><label class="sw"><input type="checkbox" data-setting="autoTranslateFound" ${s.autoTranslateFound ? "checked" : ""}><span class="swt"><span class="swn">${esc(t("settings.autoTranslate"))}</span><span class="swh">${esc(t("settings.autoTranslateHint"))}</span></span></label>
      <div class="field"><label for="autotrmax">${esc(t("settings.autoTranslateMax"))}</label><div class="unitfield"><input class="input" id="autotrmax" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" value="${esc(new Intl.NumberFormat(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false }).format(s.autoTranslateMaxEur ?? 0.1))}"><span>${esc(t("settings.autoTranslateUnit"))}</span></div></div></div>`;
}

/** "Subtitly v0.1.12 · 17 Oct 22:40", plus the extension's version once the browser extension has been seen. */
function buildText() {
  const when = (iso) => {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return "";
    try {
      const parts = (month) => Object.fromEntries(new Intl.DateTimeFormat(locale() === "en" ? "en-GB" : locale(), { day: "numeric", month, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
      let p = parts("short");
      // some languages (Bulgarian) give the short month as a number ("21 11"): use the month's name there
      if (/^\d+$/.test(String(p.month))) p = parts("long");
      return ` · ${p.day} ${String(p.month).replace(/\.$/, "")} ${p.hour}:${p.minute}`;
    } catch {
      return "";
    }
  };
  const ext = S.ext?.installed && S.ext.version ? ` · ${t("ext.title")} v${S.ext.version}` : "";
  return `${BRAND} v${S.version}${when(S.builtAt)}${ext}`;
}

function paintSettings() {
  const s = S.settings;
  const m = S.models;
  const sizes = [
    [1, "settings.tvSize1"],
    [1.5, "settings.tvSize15"],
    [2, "settings.tvSize2"],
    [2.5, "settings.tvSize25"],
  ];
  return `
    <h1>${esc(t("settings.title"))}<span class="savedtick" id="tick">${esc(t("settings.saved"))}</span></h1>
    <section class="section">
      <label for="uilang"><h2>${esc(t("settings.language"))}</h2></label>
      <select class="select" id="uilang">${uiLanguageList()
        .map(({ c, n }) => `<option value="${esc(c)}" lang="${esc(c)}" ${c === s.uiLang ? "selected" : ""}>${esc(n)}</option>`)
        .join("")}</select>
    </section>
    <section class="section">
      <label for="sublang"><h2>${esc(t("settings.subtitleLanguage"))}</h2></label>
      <select class="select" id="sublang">${languageOptions(s.subtitleLang)}</select>
      <p class="hint">${esc(t("settings.subtitleLanguageHint"))}</p>
    </section>
    <section class="section">
      <h2>${esc(t("settings.openrouter"))}</h2>
      <div id="account">${accountHtml()}</div>
      <div id="spending" style="margin-top:1.4rem">${spendingFields()}</div>
    </section>
    <section class="section">
      <fieldset class="options" style="margin:0"><legend><h2>${esc(t("settings.translationModel"))}</h2></legend>${m ? modelOptions(m.translation, s.translationModel, "translationModel") : ""}</fieldset>
      <fieldset class="options" style="margin-top:1.6rem"><legend><h2>${esc(t("settings.transcriptionModel"))}</h2></legend>${m ? modelOptions(m.transcription, s.transcriptionModel, "transcriptionModel") : ""}</fieldset>
      <p class="hint" style="margin-top:0.9rem">${esc(t("settings.modelsHint"))}</p>
    </section>
    ${setupSwitches()}
    ${browserSection()}
    <section class="section">
      <h2>${esc(t("settings.tv"))}</h2>
      <div class="formrow">
        <div class="field"><label for="tvip">${esc(t("settings.tvIp"))}</label><input class="input" id="tvip" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="192.168.1.10" value="${esc(s.tvIp)}"><p class="hint">${esc(t("settings.tvIpHint"))}</p></div>
        <div class="field"><label for="tvsize">${esc(t("settings.tvSize"))}</label><select class="select" id="tvsize">${sizes.map(([v, k]) => `<option value="${v}" ${v === s.tvFontScale ? "selected" : ""}>${esc(t(k))}</option>`).join("")}</select></div>
      </div>
    </section>
    ${updatesSection()}
    <section class="section">
      <details class="advanced"><summary>${esc(t("settings.advanced"))}</summary>
        <label class="sw"><input type="checkbox" data-setting="reviewPass" ${s.reviewPass ? "checked" : ""}><span class="swt"><span class="swn">${esc(t("settings.review"))}</span><span class="swh">${esc(t("settings.reviewHint"))}</span></span></label>
      </details>
    </section>
    <div class="quit"><button class="btn btn-quiet" data-act="quit">${esc(t("settings.quit"))}</button><p class="hint">${esc(t("settings.trayHint"))} ${esc(t("settings.quitHint"))}</p></div>
    <p class="hint buildver" id="buildver">${esc(buildText())}</p>`;
}

async function renderSettings(sub) {
  // fresh: the app changes some settings itself (the overlay card's "Don't offer for ...")
  S.settings = await api("/api/settings").catch(() => S.settings);
  S.models ??= await api("/api/models").catch(() => null);
  S.setup = await api("/api/setup").catch(() => null);
  S.ext = S.setup?.extension ?? null;
  S.upd = await api("/api/updates").catch(() => null);
  $app.innerHTML = shell({ name: "settings" }, paintSettings());
  timers.push(setInterval(() => void refreshUpdates(), 1500));
  if (sub === "cap") document.getElementById("cap")?.scrollIntoView({ block: "center" });
  await refreshKey();
  timers.push(setInterval(pollConnect, 1500));
}

async function refreshKey() {
  try {
    S.key = await api("/api/key?fresh=1");
  } catch {
    S.key = { connected: false, state: "idle" };
  }
  const box = document.getElementById("account");
  if (box) box.innerHTML = accountHtml();
  const sp = document.getElementById("spending");
  if (sp && !sp.contains(document.activeElement)) sp.innerHTML = spendingFields();
}

async function pollConnect() {
  if (!S.key || S.key.state !== "pending") return;
  await refreshKey();
}

async function startConnect() {
  try {
    const r = await api("/api/key/connect", "POST");
    S.key = { ...(S.key || { connected: false }), state: r.state };
    const box = document.getElementById("account");
    if (box) box.innerHTML = accountHtml();
  } catch {
    const hint = document.getElementById("connecthint");
    if (hint) hint.textContent = t("settings.connectFailed");
  }
}

let tickTimer;
function tick() {
  const el = document.getElementById("tick");
  if (!el) return;
  el.classList.add("show");
  clearTimeout(tickTimer);
  tickTimer = setTimeout(() => el.classList.remove("show"), 1600);
}

async function saveSetting(patch) {
  const before = S.settings.uiLang;
  const { warnings, ...next } = await api("/api/settings", "PUT", patch);
  S.settings = next;
  if (S.settings.uiLang !== before) {
    S.strings = await api(`/api/strings/${S.settings.uiLang}`);
    S.home.lang = S.settings.subtitleLang;
    await render();
  }
  tick();
  return warnings || [];
}

async function saveKey() {
  const input = document.getElementById("keyin");
  const err = document.getElementById("keyerr");
  const key = input?.value.trim();
  if (!key) return;
  try {
    S.key = await api("/api/key", "PUT", { key });
    document.getElementById("account").innerHTML = accountHtml();
  } catch (e) {
    err.textContent = e.status === 502 ? t("settings.keyUnreachable") : t("settings.keyBad");
    err.hidden = false;
  }
}

const vlcWarning = (w) => (w.includes("vlc-running") ? t("setup.vlcRunning") : w.includes("vlc-not-found") ? t("setup.vlcNotFound") : "");

async function toggleSetup(item, on) {
  const note = document.getElementById("setupnote");
  try {
    const r = await api(`/api/setup/${item}`, "POST", { on });
    S.setup = r;
    S.ext = r.extension;
    if (item === "vlc") {
      const box = document.getElementById("vlcset");
      const vlcOn = !!r.items?.vlc;
      if (box) {
        box.toggleAttribute("data-off", !vlcOn);
        for (const i of box.querySelectorAll("input")) i.disabled = !vlcOn;
      }
    }
    const text = vlcWarning(r.warnings || []);
    if (note) {
      note.textContent = text;
      note.hidden = !text;
    }
    tick();
  } catch {
    if (note) {
      note.textContent = t("setup.failed");
      note.hidden = false;
    }
  }
}

// ---------------------------------------------------------------- first-run wizard

const WIZ = ["welcome", "language", "connect", "use", "browser", "tour", "done"];
/** Steps the wizard leaves out: "Where do you want Subtitly?" where nothing on it can be set up (not Windows). */
const wizSkips = (id) => id === "use" && !S.setup?.supported;
/** The steps the person actually goes through: the counter and the dots count these, so they never jump. */
const wizVisible = () => WIZ.filter((id) => !wizSkips(id));

/** Drawn pictures for the wizard: strokes follow the palette, so they work in light and dark. */
const ART = {
  welcome: `<svg viewBox="0 0 320 140" aria-hidden="true">
    <rect class="f-s s-i" x="28" y="24" width="100" height="72" rx="11"/>
    <circle class="f-l" cx="58" cy="46" r="7"/><path class="f-l" d="M42 76l22-18 16 12 14-9 18 15z"/>
    <rect class="f-l" x="44" y="80" width="68" height="6" rx="3"/>
    <path class="s-a" d="M146 60h32M168 50l10 10-10 10" fill="none"/>
    <rect class="f-s s-a" x="192" y="24" width="100" height="72" rx="11"/>
    <circle class="f-l" cx="222" cy="46" r="7"/><path class="f-l" d="M206 76l22-18 16 12 14-9 18 15z"/>
    <rect class="f-a" x="208" y="78" width="68" height="6" rx="3"/><rect class="f-a" x="222" y="87" width="40" height="5" rx="2.5"/>
    <path class="s-i" d="M46 118h60M214 118h60" fill="none" opacity=".35"/>
  </svg>`,
  language: `<svg viewBox="0 0 320 140" aria-hidden="true">
    <circle class="f-s s-a" cx="160" cy="70" r="46"/>
    <path class="s-a thin" d="M114 70h92M160 24c22 22 22 70 0 92M160 24c-22 22-22 70 0 92M122 44c24 10 52 10 76 0M122 96c24-10 52-10 76 0" fill="none"/>
    <path class="f-s s-i" d="M36 26h74a10 10 0 0 1 10 10v22a10 10 0 0 1-10 10H70l-16 12v-12H36a10 10 0 0 1-10-10V36a10 10 0 0 1 10-10z"/>
    <rect class="f-l" x="40" y="38" width="62" height="6" rx="3"/><rect class="f-l" x="40" y="50" width="38" height="6" rx="3"/>
    <path class="f-s s-a" d="M284 70h-74a10 10 0 0 0-10 10v22a10 10 0 0 0 10 10h40l16 12v-12h18a10 10 0 0 0 10-10V80a10 10 0 0 0-10-10z" transform="translate(-10 -6)"/>
    <rect class="f-a" x="216" y="86" width="62" height="6" rx="3"/><rect class="f-a" x="216" y="98" width="38" height="6" rx="3"/>
  </svg>`,
  connect: `<svg viewBox="0 0 320 140" aria-hidden="true">
    <rect class="f-a" x="26" y="38" width="64" height="64" rx="15"/>
    <rect x="37" y="50" width="42" height="28" rx="7" fill="none" stroke="var(--accent-ink)" stroke-width="4"/><path d="M45 90h26M46 62h24M46 70h14" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round" fill="none"/>
    <path class="s-a" d="M98 70h40M182 70h40" fill="none" stroke-dasharray="2 9"/>
    <circle class="f-s s-a" cx="160" cy="70" r="20"/><path class="s-a" d="M150 70l7 7 14-15" fill="none"/>
    <path class="f-s s-i" d="M246 100h42a18 18 0 0 0 2-35.900A26 26 0 0 0 240 56a21 21 0 0 0 6 44z"/>
    <circle class="f-l" cx="264" cy="80" r="5"/><path class="s-i thin" d="M264 85v10" fill="none"/>
  </svg>`,
  done: `<svg viewBox="0 0 320 140" aria-hidden="true">
    <circle class="f-soft s-a" cx="160" cy="70" r="46"/>
    <path class="s-a bold" d="M138 72l15 15 31-34" fill="none"/>
    <path class="s-i thin" d="M62 70h46M212 70h46M84 44l22 12M236 44l-22 12M84 96l22-12M236 96l-22-12" fill="none" opacity=".4"/>
  </svg>`,
};

/** Hours of video 5 euros buys with the default models (listening plus translating). */
function hoursFor5Eur() {
  const m = S.models;
  if (!m) return 30;
  const pick = (list, id) => list.find((x) => x.id === id) || list.find((x) => x.recommended) || list[0];
  const per2h = (pick(m.translation, S.settings.translationModel)?.usdPer2hFilm ?? 0) + (pick(m.transcription, S.settings.transcriptionModel)?.usdPer2hFilm ?? 0);
  const perHour = per2h / 2;
  return perHour > 0 ? Math.max(1, Math.round(5 / S.eurPerUsd / perHour)) : 30;
}

function wizDots() {
  const steps = wizVisible();
  const at = steps.indexOf(WIZ[S.wiz.step]);
  return `<ol class="wiz-dots" aria-hidden="true">${steps.map((_s, i) => `<li class="${i === at ? "now" : i < at ? "past" : ""}"></li>`).join("")}</ol>`;
}

function wizBody(id) {
  const w = S.wiz;
  if (id === "welcome")
    return `<div class="wiz-art">${ART.welcome}</div>
      <h1>${esc(t("wiz.welcome.title"))}</h1>
      <p class="lead">${esc(t("wiz.welcome.body"))}</p>
      <ul class="ticks">${["b1", "b2", "b3"].map((k) => `<li>${icon("check")}<span>${esc(t(`wiz.welcome.${k}`))}</span></li>`).join("")}</ul>`;
  if (id === "language")
    return `<div class="wiz-art">${ART.language}</div>
      <h1>${esc(t("wiz.language.title"))}</h1>
      <p class="lead">${esc(t("wiz.language.body"))}</p>
      <div class="stack">
        <div class="field"><label for="sublang">${esc(t("settings.subtitleLanguage"))}</label><select class="select" id="sublang">${languageOptions(S.settings.subtitleLang)}</select><p class="hint">${esc(t("settings.subtitleLanguageHint"))}</p></div>
      </div>`;
  if (id === "connect") {
    const k = S.key || { connected: false };
    const pending = k.state === "pending";
    const steps = ["s2", "s3", "s4"].map((s) => `<li>${esc(t(`wiz.connect.${s}`, { hours: hoursFor5Eur() }))}</li>`).join("");
    const status = k.connected
      ? `<div class="connected" role="status">${icon("check")}<span>${esc(k.isFreeTier || k.creditLeftUsd === 0 ? t("wiz.connect.noCredit") : typeof k.hoursLeft === "number" ? t("wiz.connect.done", { hours: hoursText(k.hoursLeft) }) : t("wiz.connect.doneNoNumbers"))}</span></div>`
      : `<div class="btnrow"><button class="btn btn-primary" data-act="wiz-connect" ${pending ? "disabled" : ""}>${icon("key")}${esc(t("wiz.connect.button"))}</button><button class="btn btn-quiet" data-act="wiz-paste">${esc(t("settings.pasteKey"))}</button></div>
         <p class="hint" id="connecthint">${esc(pending ? t("wiz.connect.waiting") : t("wiz.connect.later"))}</p>
         ${w.showPaste ? `<div class="keyrow"><input class="input" id="keyin" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(t("settings.keyPlaceholder"))}" aria-label="${esc(t("settings.keyLabel"))}"><button class="btn" data-act="save-key">${esc(t("settings.saveKey"))}</button></div><p class="formerr" id="keyerr" role="alert" hidden></p>` : ""}`;
    // a smaller picture on this step, so the monthly limit under the steps is in view at the window's normal size
    return `<div class="wiz-art short">${ART.connect}</div>
      <h1>${esc(t("wiz.connect.title"))}</h1>
      <p class="lead">${esc(t("wiz.connect.body"))}</p>
      <div id="wizkey">${status}</div>
      <ol class="numbered">${steps}</ol>
      <div class="wizcap"><label for="capin">${esc(t("settings.capLabel"))}</label><div class="unitfield"><input class="input" id="capin" type="number" inputmode="decimal" min="0" step="1" placeholder="0" value="${S.settings.monthlyCapEur ? esc(S.settings.monthlyCapEur) : ""}"><span>${esc(t("settings.capUnit"))}</span></div><p class="hint">${esc(t("wiz.connect.capHint"))}</p></div>`;
  }
  if (id === "use") {
    const st = S.setup;
    const rows = [];
    const row = (key, ic, title, hint, on) => `<label class="sw big"><span class="swicon">${icon(ic)}</span><span class="swt"><span class="swn">${esc(title)}</span><span class="swh">${esc(hint)}</span></span><input type="checkbox" data-choice="${key}" ${on ? "checked" : ""}></label>`;
    if (st?.supported) {
      rows.push(row("rightClick", "menu", t("setup.rightClick"), t("setup.rightClickHint"), w.choice.rightClick || st.items.rightClick));
      const vlcOn = w.choice.vlc || st.items.vlc;
      rows.push(row("vlc", "player", t("setup.vlc"), st.vlcFound === false && !st.items.vlc ? t("setup.vlcMissing") : t("setup.vlcHint", { key: S.vlcHotkey }), vlcOn));
      rows.push(`<div class="vlcopts" id="vlcopts" ${vlcOn ? "" : "data-off"}>${vlcOption("vlcUseLang", S.settings.vlcUseLang, "sub", !vlcOn)}${vlcOption("vlcOffer", S.settings.vlcOffer, "sub", !vlcOn)}${vlcOption("vlcBigText", S.settings.vlcBigText, "sub", !vlcOn)}</div>`);
      rows.push(row("startup", "power", t("setup.startup"), t("setup.startupHint"), w.choice.startup || st.items.startup));
    }
    return `<h1>${esc(t("wiz.use.title"))}</h1>
      <p class="lead">${esc(t("wiz.use.body"))}</p>
      <div class="swlist">${rows.join("")}</div>`;
  }
  if (id === "tour") {
    const items = [["drop", "drop"]];
    if (S.setup?.supported && w.choice.rightClick) items.push(["rightClick", "menu"]);
    if (S.setup?.supported && w.choice.vlc) items.push(["vlc", "player"]);
    if (overlaySupported() && S.settings.overlay) items.push(["overlay", "frame"]);
    if (extConnectedNow()) items.push(["extension", "puzzle"]);
    items.push(["tray", "tray"]);
    // said once, during the setup: the app looks for its own updates on GitHub (and how to turn that off)
    items.push(["updates", "redo"]);
    const vlcNote = vlcWarning(w.warnings);
    return `<h1>${esc(t("wiz.tour.title"))}</h1>
      <ul class="tour">${items.map(([k, ic]) => `<li><span class="tour-ic">${icon(ic)}</span><span>${esc(t(`wiz.tour.${k}`, { key: S.vlcHotkey }))}</span></li>`).join("")}</ul>
      ${vlcNote ? `<p class="note" role="status">${esc(vlcNote)}</p>` : ""}`;
  }
  if (id === "browser") return browserStepHtml();
  return `<div class="wiz-art">${ART.done}</div>
    <h1>${esc(t("wiz.done.title"))}</h1>
    <p class="lead">${esc(t("wiz.done.body"))}</p>`;
}

function paintWizard() {
  const w = S.wiz;
  const id = WIZ[w.step];
  const last = w.step === WIZ.length - 1;
  const first = w.step === 0;
  // one way forward: "Skip for now" while OpenRouter is not connected, "Next" after that
  const skipping = id === "connect" && !(S.key && S.key.connected);
  const next = last
    ? `<button class="btn btn-primary btn-big wiz-main" data-act="wiz-done">${esc(t("wiz.done.make"))}</button>`
    : `<button class="btn ${skipping ? "" : "btn-primary "}wiz-main" data-act="wiz-next" ${w.working ? "disabled" : ""}>${esc(w.working ? t("wiz.working") : skipping ? t("wiz.skip") : t("wiz.next"))}${w.working ? "" : icon("next")}</button>`;
  const skip = "";
  document.title = BRAND;
  document.documentElement.lang = locale();
  return `<div class="wiz">
    <header class="wiz-top"><a class="brand" aria-label="${esc(BRAND)}">${brandMark}<span>${esc(BRAND)}</span></a><span class="wiz-right"><span class="wiz-count">${esc(t("wiz.step", { n: wizVisible().indexOf(id) + 1, total: wizVisible().length }))}</span>${langMenuHtml()}</span></header>
    ${wizDots()}
    <main class="wiz-body" data-step="${id}">${wizBody(id)}</main>
    <footer class="wiz-foot">${first ? "<span></span>" : `<button class="btn btn-quiet" data-act="wiz-back">${icon("back")}${esc(t("wiz.back"))}</button>`}<span class="wiz-foot-r">${skip}${next}</span></footer>
  </div>`;
}

async function renderSetup() {
  const [st, key, models] = await Promise.all([api("/api/setup").catch(() => null), api("/api/key").catch(() => ({ connected: false })), S.models ? Promise.resolve(S.models) : api("/api/models").catch(() => null)]);
  S.setup = st;
  S.key = key;
  S.models = models;
  S.ext = st?.extension ?? null;
  if (!S.wiz.started) {
    S.wiz.started = true;
    S.wiz.step = 0;
    // no VLC on this computer: its item starts off (the hint says how to switch it on later)
    if (st?.supported && st.vlcFound === false && !st.items?.vlc) S.wiz.choice.vlc = false;
    // the overlay starts on in a first setup (it is the way in every browser); a setup run again shows what is set
    S.wiz.choice.overlay = st?.done ? !!S.settings?.overlay : true;
  }
  paintWizardNow();
  // while the sign-in window is open, notice when it finishes
  timers.push(setInterval(pollWizardKey, 1500));
  // while the browser step is open, notice when the extension connects
  timers.push(setInterval(() => WIZ[S.wiz.step] === "browser" && void pollBrowserGuide(), 2000));
}

function paintWizardNow() {
  $app.innerHTML = paintWizard();
  window.scrollTo(0, 0);
  // a screen reader announces the new step; sighted users see no focus ring on the heading
  const h = document.querySelector(".wiz-body h1");
  if (h) (h.tabIndex = -1), h.focus({ preventScroll: true });
}

async function pollWizardKey() {
  if (WIZ[S.wiz.step] !== "connect" || S.key?.connected) return;
  const was = S.key?.state;
  try {
    const k = await api("/api/key");
    S.key = k;
  } catch {
    return;
  }
  if (S.key.connected || S.key.state !== was) paintWizardNow();
}

async function wizNext() {
  const w = S.wiz;
  if (w.working) return;
  const id = WIZ[w.step];
  if (id === "use") {
    // switch on what was chosen, then go on
    w.working = true;
    paintWizardNow();
    const warnings = [];
    if (S.setup?.supported) {
      for (const item of SETUP_ITEMS) {
        const wanted = !!w.choice[item];
        if (wanted === !!S.setup.items[item]) continue;
        try {
          const r = await api(`/api/setup/${item}`, "POST", { on: wanted });
          S.setup = r;
          warnings.push(...(r.warnings || []));
        } catch {
          /* the person can retry in Settings */
        }
      }
    }
    w.warnings = warnings;
    w.working = false;
  }
  if (id === "browser" && overlaySupported() && !!w.choice.overlay !== !!S.settings.overlay) {
    // the overlay switch of the browser step, saved like the switch in Settings (the tour then mentions it)
    await saveSetting({ overlay: !!w.choice.overlay }).catch(() => undefined);
    S.settings = await api("/api/settings").catch(() => S.settings);
  }
  if (w.step < WIZ.length - 1) w.step += 1;
  while (w.step < WIZ.length - 1 && wizSkips(WIZ[w.step])) w.step += 1;
  if (WIZ[w.step] === "browser") await openBrowserGuide();
  paintWizardNow();
}

async function wizDone() {
  await api("/api/setup/done", "POST", {}).catch(() => undefined);
  S.settings = await api("/api/settings").catch(() => S.settings);
  S.wiz.started = false;
  S.wiz.step = 0;
  // the video that was waiting behind the setup, else Home
  location.hash = S.afterSetup || "#/";
  S.afterSetup = undefined;
}

// ---------------------------------------------------------------- get the extension

// The wizard's browser step and the #/extension page: the browsers this PC has (the default first), and for each one
// On Windows the step leads with the overlay (subtitles over the video in every browser, nothing to install) and keeps
// the extension for Chromium browsers as an optional extra under it, folded away. There is no Firefox add-on. The
// extension's guide: four short steps with pictures of that browser's own extensions page, "Copy folder path" and "Open
// the extensions page"; it notices when the extension connects (its first ping) and says so.

const BR = { list: null, pick: "", since: 0, note: "", more: false };
/** Pictures of each browser's own extensions page (img/ext/<id>-<step>.webp), made headless in a throwaway profile. */
const BR_SHOTS = Object.fromEntries(["chrome", "edge", "brave", "opera", "operagx", "vivaldi"].map((id) => [id, ["devmode", "load", "done"]]));
/** Where the Developer mode switch is on the extensions page. */
const BR_DEV_LEFT = new Set(["edge"]);

async function openBrowserGuide() {
  BR.since = Date.now();
  BR.note = "";
  const [list, ext] = await Promise.all([api("/api/extension/browsers").catch(() => ({ browsers: [] })), api("/api/extension").catch(() => S.ext)]);
  BR.list = (list?.browsers || []).filter((b) => b.family === "chromium");
  S.ext = ext || S.ext;
  // the extra opens by itself when the extension is already in use (a setup run again)
  if (extConnectedNow()) BR.more = true;
  if (!BR.pick || (BR.pick !== "other" && !BR.list.some((b) => b.id === BR.pick))) BR.pick = BR.list[0]?.id || "other";
}

/** The extension pinged since this screen opened (or is already known to be installed). */
function extConnectedNow() {
  const e = S.ext;
  return !!(e && e.installed && e.lastSeen);
}

function brStatusHtml() {
  const e = S.ext || {};
  if (!extConnectedNow()) return `<p class="brstatus wait" role="status"><span class="spin"></span><span>${esc(t("ext.guide.waiting"))}</span></p>`;
  const name = e.browser || "";
  const fresh = e.lastSeen >= BR.since - 10_000;
  const text = fresh ? t("ext.guide.connected", { browser: name || BRAND }) : name ? t("ext.seenIn", { browser: name, when: agoText(e.lastSeen) }) : t("ext.seen", { when: agoText(e.lastSeen) });
  return `<p class="brstatus done" role="status">${icon("check")}<span>${esc(text)}</span></p>`;
}

function brShot(b, step) {
  if (!BR_SHOTS[b.id]?.includes(step)) return "";
  return `<figure class="brshot"><img src="img/ext/${esc(b.id)}-${esc(step)}.webp" alt="${esc(t("ext.guide.shotAlt", { browser: b.name }))}" loading="lazy"></figure>`;
}

function chromiumPanel(b) {
  const e = S.ext || {};
  const url = b.extensionsUrl || "chrome://extensions";
  const open = b.exe
    ? `<button class="btn" data-act="br-open" data-browser="${esc(b.id)}">${icon("puzzle")}${esc(t("ext.guide.openButton"))}</button>${BR.note === b.id ? `<p class="formerr" role="alert">${esc(t("ext.guide.openFailed", { browser: b.name, url }))}</p>` : ""}`
    : "";
  const steps = [
    `<strong>${esc(t("ext.guide.copyTitle"))}</strong><p class="hint">${esc(t("ext.guide.copyHint"))}</p><code class="path" id="extpath">${esc(e.folder || "")}</code><span class="btnrow"><button class="btn" data-act="ext-copy">${icon("copy")}${esc(t("ext.copyFolder"))}</button><button class="btn btn-quiet" data-act="ext-folder">${icon("folder")}${esc(t("ext.openFolder"))}</button></span>`,
    `<strong>${esc(t("ext.guide.openTitle", { browser: b.name }))}</strong>${open ? `<span class="btnrow">${open}</span>` : ""}<p class="hint">${esc(t("ext.guide.openHint", { url }))}</p>`,
    `<strong>${esc(t("ext.guide.devTitle"))}</strong><p class="hint">${esc(t(BR_DEV_LEFT.has(b.id) ? "ext.guide.devLeft" : "ext.guide.devRight"))}</p>${brShot(b, "devmode")}`,
    `<strong>${esc(t("ext.guide.loadTitle"))}</strong><p class="hint">${esc(t("ext.guide.loadHint"))}</p>${brShot(b, "load")}`,
  ];
  const other = b.id === "other" ? `<p class="hint">${esc(t("ext.guide.otherHint"))}</p>` : "";
  return `${other}<ol class="brsteps">${steps.map((x, i) => `<li><span class="brn" aria-hidden="true">${i + 1}</span><div>${x}</div></li>`).join("")}</ol><p class="hint">${esc(t("ext.guide.notice", { browser: b.id === "other" ? t("ext.guide.other") : b.name }))}</p>`;
}

/** The setup's browser step: the overlay first, the tray's way for any video, then the extension as an optional extra. */
function browserStepHtml() {
  if (!overlaySupported()) return `<div id="brguide" data-full="1">${browserGuideHtml(true)}</div>`;
  return `<h1>${esc(t("wiz.browser.title"))}</h1>
    <p class="lead">${esc(t("browser.lead"))}</p>
    <div class="swlist"><label class="sw big"><span class="swicon">${icon("frame")}</span><span class="swt"><span class="swn">${esc(t("settings.overlay"))}</span><span class="swh">${esc(t("settings.overlayHint"))}</span></span><input type="checkbox" data-choice="overlay" ${S.wiz.choice.overlay ? "checked" : ""}></label></div>
    <p class="hint brtray">${esc(t("browser.tray", { item: t("tray.overlayGet") }))}</p>
    <details class="brmore" id="brmore" ${BR.more ? "open" : ""}><summary>${esc(t("browser.more"))}</summary><p class="hint brmorehint">${esc(t("browser.moreHint"))}</p><div id="brguide">${browserGuideHtml(false)}</div></details>`;
}

/** The extension's guide for the Chromium browsers of this PC; `full` with its own heading (the #/extension page). */
function browserGuideHtml(full = true) {
  const list = (BR.list || []).filter((b) => b.family === "chromium");
  const tabs = [...list.map((b) => ({ id: b.id, name: b.name, def: b.isDefault })), { id: "other", name: t("ext.guide.other"), def: false }];
  const pick = tabs.some((x) => x.id === BR.pick) ? BR.pick : tabs[0].id;
  const b = list.find((x) => x.id === pick) || { id: "other", name: t("ext.guide.other"), family: "chromium", extensionsUrl: "chrome://extensions" };
  const tabHtml = `<div class="brtabs" role="tablist" aria-label="${esc(t("ext.guide.title"))}">${tabs
    .map((x) => `<button type="button" role="tab" class="brtab" aria-selected="${x.id === pick}" data-act="br-pick" data-browser="${esc(x.id)}"><span>${esc(x.name)}</span>${x.def ? `<span class="brdef">${esc(t("ext.guide.default"))}</span>` : ""}</button>`)
    .join("")}</div>`;
  const head = full ? `<h1>${esc(t("ext.guide.title"))}</h1>
    <p class="lead">${esc(t("ext.guide.lead"))}</p>` : "";
  return `${head}
    ${brStatusHtml()}
    ${tabHtml}
    <div class="brpanel" role="tabpanel">${chromiumPanel(b)}</div>`;
}

/** Repaint only the guide (the wizard step or the page), keeping the scroll place. */
function paintBrowserGuide() {
  const box = document.getElementById("brguide");
  if (box) box.innerHTML = browserGuideHtml(box.dataset.full === "1");
}

async function pollBrowserGuide() {
  const before = JSON.stringify([S.ext?.installed, S.ext?.lastSeen, S.ext?.browser]);
  S.ext = await api("/api/extension").catch(() => S.ext);
  if (JSON.stringify([S.ext?.installed, S.ext?.lastSeen, S.ext?.browser]) === before) return;
  const st = document.querySelector("#brguide .brstatus");
  if (st) st.outerHTML = brStatusHtml();
}

async function renderExtension() {
  await openBrowserGuide();
  $app.innerHTML = shell({ name: "extension" }, `<div id="brguide" data-full="1">${browserGuideHtml(true)}</div><div class="btnrow" style="margin-top:1.6rem"><a class="btn btn-primary" href="#/">${esc(t("ext.close"))}</a></div>`);
  timers.push(setInterval(() => void pollBrowserGuide(), 2000));
}

// ---------------------------------------------------------------- events

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  if (act === "lang-toggle") {
    S.langOpen = !S.langOpen;
    return repaintLangMenu(S.langOpen ? "selected" : "button");
  }
  if (act === "lang-pick") {
    const code = el.dataset.code;
    S.langOpen = false;
    if (code === S.settings.uiLang) return repaintLangMenu("button");
    await saveSetting({ uiLang: code }); // re-renders the page in the new language
    return document.querySelector(".langbtn")?.focus();
  }
  if (act === "ver-all") {
    S.verAll = true;
    return paintVersionBox();
  }
  if (act === "pick-file") return chooseFile();
  if (act === "clear-file") {
    S.home.file = null;
    S.home.pre = null;
    return renderHome();
  }
  if (act === "ver-use") S.lastVerId = el.dataset.id;
  if (act === "way-ask" || act === "way-yes") S.lastWay = el.dataset.way;
  // the line above the button showed the price of the paid step: pressing the button is the yes for that price (never more)
  const shownPrice = () => {
    const p = S.home.pre;
    return p && p !== "checking" && !p.problem && !p.activeJobId && (p.route === "translate" || p.route === "transcribe") && p.estimateUsd > 0 ? atMost(p.estimateUsd, p.maxUsd) : undefined;
  };
  if (act === "make") return makeSubtitles(shownPrice() !== undefined ? { confirmPaid: true, approvedUsd: shownPrice() } : {});
  if (act === "make-paid") return makeSubtitles({ confirmPaid: true, ...(shownPrice() !== undefined ? { approvedUsd: shownPrice() } : {}) });
  if (act === "open-active") {
    if (S.home.pre?.activeJobId) location.hash = `#/job/${S.home.pre.activeJobId}`;
    return;
  }
  if (act === "again-ask") {
    S.home.confirmAgain = true;
    return repaintPre();
  }
  if (act === "again-no") {
    S.home.confirmAgain = false;
    return repaintPre();
  }
  if (act === "again-yes") return makeSubtitles({ force: true, ...(typeof S.home.pre?.redoUsd === "number" ? { confirmPaid: true, approvedUsd: atMost(S.home.pre.redoUsd, S.home.pre.redoMaxUsd) } : {}) });
  if (act === "connect") return startConnect();
  if (act === "save-key") {
    await saveKey();
    if (route().name === "setup") {
      await pollWizardKey();
      S.key = await api("/api/key").catch(() => S.key);
      paintWizardNow();
    }
    return;
  }
  if (act === "disconnect") {
    S.key = await api("/api/key", "DELETE");
    document.getElementById("account").innerHTML = accountHtml();
    return;
  }
  if (act === "wiz-connect") {
    try {
      const r = await api("/api/key/connect", "POST");
      S.key = { ...(S.key || { connected: false }), state: r.state };
    } catch {
      /* the hint below says it did not finish */
    }
    return paintWizardNow();
  }
  if (act === "wiz-paste") {
    S.wiz.showPaste = true;
    paintWizardNow();
    return document.getElementById("keyin")?.focus();
  }
  if (act === "wiz-next") return wizNext();
  if (act === "wiz-back") {
    S.wiz.step = Math.max(0, S.wiz.step - 1);
    while (S.wiz.step > 0 && wizSkips(WIZ[S.wiz.step])) S.wiz.step -= 1;
    if (WIZ[S.wiz.step] === "browser") await openBrowserGuide();
    return paintWizardNow();
  }
  if (act === "br-pick") {
    BR.pick = el.dataset.browser || "";
    BR.note = "";
    return paintBrowserGuide();
  }
  if (act === "ov-unmute") return overlayUnmute(el.dataset.name ?? "");
  if (act === "ov-unmute-all") return overlayUnmute(undefined);
  if (act === "br-open") {
    const id = el.dataset.browser || "";
    const r = await api("/api/extension/open-page", "POST", { browser: id }).catch(() => null);
    BR.note = r?.ok ? "" : id;
    return paintBrowserGuide();
  }
  if (act === "wiz-done") return wizDone();
  if (act === "wiz-finish-ext") {
    ev.preventDefault();
    await api("/api/setup/done", "POST", {}).catch(() => undefined);
    S.settings = await api("/api/settings").catch(() => S.settings);
    S.wiz.started = false;
    location.hash = "#/extension";
    return;
  }
  if (act === "run-setup") {
    S.wiz.started = false;
    S.wiz.step = 0;
    return;
  }
  if (act === "ext-copy") {
    await navigator.clipboard?.writeText(document.getElementById("extpath")?.textContent || "").catch(() => undefined);
    el.textContent = t("ext.copied");
    return;
  }
  if (act === "ext-copy-ff") {
    await navigator.clipboard?.writeText(document.getElementById("extpathff")?.textContent || "").catch(() => undefined);
    el.textContent = t("ext.copied");
    return;
  }
  if (act === "ext-folder") return void api("/api/extension/open-folder", "POST").catch(() => undefined);
  if (act === "ext-later" || act === "ext-never" || act === "ext-ask") {
    await api("/api/extension/choice", "POST", { choice: act === "ext-later" ? "later" : act === "ext-never" ? "never" : "ask" }).catch(() => undefined);
    document.getElementById("extprompt")?.remove();
    if (route().name === "settings") await renderSettings();
    return;
  }
  if (act === "upd-check" || act === "upd-install") {
    el.disabled = true;
    S.upd = await api(act === "upd-check" ? "/api/updates/check" : "/api/updates/install", "POST", {}).catch(() => S.upd);
    const box = document.getElementById("updates");
    if (box) box.outerHTML = updatesSection();
    return;
  }
  if (act === "upd-close") return document.getElementById("updnote")?.remove();
  if (act === "quit") {
    await api("/api/quit", "POST").catch(() => undefined);
    $app.innerHTML = shell({ name: "settings" }, `<h1>${esc(t("settings.quitDone"))}</h1>`);
    return;
  }
  return jobAction(act);
});

document.addEventListener(
  "toggle",
  (ev) => {
    if (ev.target?.id === "brmore") BR.more = ev.target.open;
  },
  true,
);

document.addEventListener("change", async (ev) => {
  const el = ev.target;
  if (el.dataset?.setup) void toggleSetup(el.dataset.setup, el.checked);
  else if (el.dataset?.choice) {
    S.wiz.choice[el.dataset.choice] = el.checked;
    if (el.dataset.choice === "vlc") {
      const box = document.getElementById("vlcopts");
      if (box) {
        box.toggleAttribute("data-off", !el.checked);
        for (const i of box.querySelectorAll("input")) i.disabled = !el.checked;
      }
    }
  }
  else if (el.dataset?.setting) {
    const w = await saveSetting({ [el.dataset.setting]: el.checked }).catch(() => []);
    const note = document.getElementById("setupnote");
    const text = el.dataset.setting === "vlcBigText" ? vlcWarning(w) : "";
    if (note) {
      note.textContent = text;
      note.hidden = !text;
    }
  } else if (el.id === "lang") {
    S.home.lang = el.value;
    schedulePrecheck(0);
  } else if (el.id === "uilang") {
    await saveSetting({ uiLang: el.value });
  } else if (el.id === "sublang") {
    void saveSetting({ subtitleLang: el.value }).then(() => {
      S.home.lang = S.settings.subtitleLang;
    });
  } else if (el.name === "translationModel" || el.name === "transcriptionModel") {
    void saveSetting({ [el.name]: el.value }).then(refreshKey);
  } else if (el.id === "tvip") void saveSetting({ tvIp: el.value });
  else if (el.id === "tvsize") void saveSetting({ tvFontScale: Number(el.value) });
  else if (el.id === "capin") void saveSetting({ monthlyCapEur: el.value === "" ? 0 : Number(el.value) });
  else if (el.id === "ovmin") {
    // a whole number of minutes (0: every video with a length); anything else keeps the saved value
    const v = Math.round(Number(el.value));
    if (el.value.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 600) void saveSetting({ overlayMinMinutes: v });
    else el.value = String(S.settings.overlayMinMinutes ?? 20);
  }
  else if (el.id === "autotrmax") {
    // typed either way ("0.25" or "0,25"); anything that is not a number keeps the saved value
    const v = Number(el.value.trim().replace(/\s/g, "").replace(",", "."));
    if (el.value.trim() === "" || (Number.isFinite(v) && v >= 0)) void saveSetting({ autoTranslateMaxEur: el.value.trim() === "" ? 0 : v });
  }
  else if (el.id === "lowin") void saveSetting({ lowCreditHours: el.value === "" ? 0 : Number(el.value) }).then(refreshKey);
});

document.addEventListener("input", (ev) => {
  if (ev.target.id === "url") {
    S.home.url = ev.target.value;
    schedulePrecheck(600);
  }
});

// the language menu closes on a click elsewhere and on Escape; the arrow keys walk through it
document.addEventListener("click", (ev) => {
  if (S.langOpen && !ev.target.closest("#langmenu")) {
    S.langOpen = false;
    repaintLangMenu();
  }
});

document.addEventListener("keydown", (ev) => {
  if (S.langOpen && ev.key === "Escape") {
    S.langOpen = false;
    return repaintLangMenu("button");
  }
  if (S.langOpen && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) {
    const opts = [...document.querySelectorAll(".langopt")];
    const i = opts.indexOf(document.activeElement);
    ev.preventDefault();
    opts[(i + (ev.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length]?.focus();
    return;
  }
  if (ev.key === "Enter" && ev.target.id === "url") void makeSubtitles();
  if (ev.key === "Enter" && ev.target.id === "keyin") document.querySelector('[data-act="save-key"]')?.click();
});

// Dropping a file anywhere must never navigate the window to that file.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
document.addEventListener("dragover", (ev) => document.getElementById("drop")?.classList.add("over"));
document.addEventListener("dragleave", (ev) => {
  if (!ev.relatedTarget) document.getElementById("drop")?.classList.remove("over");
});
document.addEventListener("drop", (ev) => {
  document.getElementById("drop")?.classList.remove("over");
  if (route().name === "home") void handleDrop(ev.dataTransfer);
});

history.scrollRestoration = "manual";

/** Settings and history come with the token (not inline in the page); without it (a page opened outside the app) nothing loads. */
async function start() {
  try {
    S.settings = await api("/api/settings");
    S.jobs = (await api("/api/jobs")).jobs || [];
  } catch {
    $app.innerHTML = `<main class="frame"><p class="hint">${esc(t("app.ownWindowOnly"))}</p></main>`;
    return;
  }
  S.ready = true;
  render();
}
void start();
