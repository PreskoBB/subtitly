// Subtitly extension settings: language of the extension, default subtitle language, subtitle size, the extension's
// own OpenRouter connection (used only when the desktop app is not running), and the app's port.
import { BRAND, LANGUAGES, buildLabel, languageName, t as tr, uiLanguageList, versionNote } from "./strings.js";
import { BUILD } from "./buildinfo.js";

// Firefox's own namespace returns promises everywhere; Chrome, Edge and Opera only have chrome.*
const chrome = globalThis.browser ?? globalThis.chrome;

const root = document.getElementById("root");
/** Replace the content of an element with markup whose text parts were escaped (esc) before: parsed, never executed. */
const setHtml = (el, html) => el.replaceChildren(...new DOMParser().parseFromString(html, "text/html").body.childNodes);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const send = (msg) => chrome.runtime.sendMessage(msg);
let data = null;
let note = "";

const L = () => data?.settings?.uiLang || "en";
const t = (k, p) => tr(L(), k, p);

async function load() {
  data = await send({ type: "getSettings" });
  paint();
}

function paint() {
  const s = data.settings;
  const connected = s.orKey === "set";
  const lang = s.lang || data.app?.subtitleLang || (navigator.language || "en").toLowerCase().split(/[-_]/)[0];
  const langs = LANGUAGES.map((c) => ({ c, n: languageName(c, s.uiLang) })).sort((a, b) => a.n.localeCompare(b.n, s.uiLang));
  document.documentElement.lang = s.uiLang;
  document.title = BRAND;
  setHtml(root, `
    <h1>${esc(t("options.title"))}<span class="saved" id="saved">${esc(t("options.saved"))}</span></h1>
    <section class="section"><label for="uilang"><h2>${esc(t("options.language"))}</h2></label>
      <select class="select" id="uilang">${uiLanguageList().map((l) => `<option value="${esc(l.code)}" lang="${esc(l.code)}" ${l.code === s.uiLang ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select></section>
    <section class="section"><label for="lang"><h2>${esc(t("options.subtitleLanguage"))}</h2></label>
      <select class="select" id="lang">${langs.map((l) => `<option value="${esc(l.c)}" ${l.c === lang ? "selected" : ""}>${esc(l.n)}</option>`).join("")}</select></section>
    <section class="section"><label for="size"><h2>${esc(t("options.size"))}</h2></label>
      <input type="range" id="size" min="0.7" max="2.2" step="0.1" value="${esc(s.scale)}" style="width:100%;accent-color:var(--accent)"></section>
    <section class="section"><h2>${esc(t("options.account"))}</h2>
      <p class="hint" style="margin:0 0 .7rem">${esc(t("options.accountHint"))}</p>
      <p><strong>${esc(connected ? t("options.connected") : t("options.notConnected"))}</strong></p>
      ${
        connected
          ? `<button class="btn" data-act="remove">${esc(t("options.remove"))}</button>`
          : `<button class="btn btn-primary" data-act="connect">${esc(t("options.connect"))}</button>
             <p class="hint" style="margin-top:1rem">${esc(t("options.pasteKey"))}</p>
             <div class="keyrow"><input class="input" id="key" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(t("options.keyPlaceholder"))}"><button class="btn" data-act="save">${esc(t("options.save"))}</button></div>
             <p class="hint" id="keyerr" style="color:var(--err)">${esc(note)}</p>`
      }</section>
    <section class="section"><h2>${esc(t("options.app"))}</h2>
      <label class="l">${esc(t("options.appPort"))}<input class="input" id="port" inputmode="numeric" value="${esc(s.appPort)}" style="max-width:10rem"></label>
      <p class="hint">${esc(t("options.appHint"))}</p></section>
    <p class="hint buildver" id="buildver">${esc(`${BRAND} ${buildLabel(s.uiLang, BUILD)}`)}</p>${versionNote(s.uiLang, BUILD.version, data.app?.version) && data.app?.up ? `<p class="hint vernote" role="status">${esc(versionNote(s.uiLang, BUILD.version, data.app?.version))}</p>` : ""}`);
}

function flash() {
  const el = document.getElementById("saved");
  el?.classList.add("show");
  setTimeout(() => el?.classList.remove("show"), 1500);
}

async function save(patch) {
  await send({ type: "setSettings", patch });
  await load();
  flash();
}

document.addEventListener("change", (ev) => {
  const el = ev.target;
  if (el.id === "uilang") void save({ uiLang: el.value });
  else if (el.id === "lang") void save({ lang: el.value });
  else if (el.id === "size") void save({ scale: Number(el.value) });
  else if (el.id === "port") void save({ appPort: Math.max(1, Math.min(65535, Number(el.value) || 47123)) });
});

document.addEventListener("click", async (ev) => {
  const act = ev.target.closest("[data-act]")?.dataset.act;
  if (act === "remove") return void save({ orKey: "" });
  if (act === "connect") {
    note = "";
    try {
      await send({ type: "connect" });
    } catch {
      /* cancelled */
    }
    return load();
  }
  if (act === "save") {
    const key = document.getElementById("key")?.value.trim();
    if (!key) return;
    const r = await send({ type: "checkKey", key });
    if (!r.ok) {
      note = t("options.keyBad");
      return paint();
    }
    note = "";
    return void save({ orKey: key });
  }
});

void load();
