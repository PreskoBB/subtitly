// The "Need subtitles?" bubble. It asks once; a click starts the subtitles, the card then shows the progress and "Done",
// and fades by itself. It never takes the focus (the window is shown without activation) and makes no sound.
const boot = JSON.parse(document.getElementById("boot").textContent);
const TOKEN = (/(?:^#|&)t=([0-9a-f]{64})/.exec(location.hash) || [])[1] || "";
if (TOKEN) history.replaceState(null, "", location.pathname + location.search);
const t = (k) => boot.strings[k] ?? k;
const el = document.getElementById("bubble");
document.documentElement.lang = boot.lang || "en";

const ASK_MS = 8000; // an unanswered offer fades after this
const DONE_MS = 3200;
const FAIL_MS = 6000;

const mark = `<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="var(--accent)"/><rect x="9" y="13" width="46" height="31" rx="7" fill="none" stroke="var(--accent-ink)" stroke-width="4"/><path d="M17 51h30M19 28h26M19 36h15" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round"/></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, method = "GET") {
  // the bubble window gets the token from the app (a request header); a test harness may pass it as #t=... in the address
  const res = await fetch(path, { method, headers: TOKEN ? { "X-Subtitly-Token": TOKEN } : {}, ...(method === "POST" ? { body: "{}" } : {}) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

let view = { state: "asking", percent: 0, needsOk: false };
let leaving = false;
let askTimer;
let hover = false;

function paint() {
  const s = view.state;
  let text = t("offer.ask");
  let extra = "";
  if (s === "working") {
    text = `${t("offer.working")} ${view.percent}%`;
    extra = `<span class="bar"><i style="--p:${(Math.max(view.percent, 4) / 100).toFixed(2)}"></i></span>`;
  } else if (s === "done") text = `✓ ${t("offer.done")}`;
  else if (s === "failed") text = view.needsOk ? t("offer.needsOk") : t("offer.failed");
  const body = `<span class="text">${esc(text)}</span>${extra}`;
  const main = s === "asking" ? `<button class="main" type="button" data-act="accept" aria-label="${esc(text)}">${body}</button>` : `<div class="main" role="status">${body}</div>`;
  el.className = `bubble ${s} in${leaving ? " out" : ""}`;
  el.innerHTML = `${mark}${main}<button class="close" type="button" data-act="close" aria-label="${esc(t("offer.close"))}">×</button>`;
}

function leave() {
  if (leaving) return;
  leaving = true;
  el.classList.add("out");
  setTimeout(() => window.close(), 450);
}

async function dismiss() {
  await api(`/api/offer/${boot.id}/dismiss`, "POST").catch(() => undefined);
  leave();
}

el.addEventListener("click", async (ev) => {
  const act = ev.target.closest("[data-act]")?.dataset.act;
  if (act === "close") return dismiss();
  if (act === "accept" && view.state === "asking") {
    clearTimeout(askTimer);
    try {
      view = await api(`/api/offer/${boot.id}/accept`, "POST");
    } catch {
      view = { state: "failed", percent: 0, needsOk: false };
    }
    paint();
  }
});
el.addEventListener("mouseenter", () => (hover = true));
el.addEventListener("mouseleave", () => {
  hover = false;
  armAsk();
});

function armAsk() {
  clearTimeout(askTimer);
  if (view.state !== "asking") return;
  askTimer = setTimeout(() => (hover ? armAsk() : dismiss()), ASK_MS);
}

let endAt = 0;
async function poll() {
  if (leaving) return;
  try {
    const v = await api(`/api/offer/${boot.id}`);
    if (v.state === "gone") return leave();
    if (v.state !== view.state || v.percent !== view.percent) {
      view = v;
      paint();
      if (v.state === "done") endAt = Date.now() + DONE_MS;
      if (v.state === "failed") endAt = Date.now() + FAIL_MS;
    }
  } catch {
    /* the app is busy for a moment */
  }
  if (endAt && Date.now() > endAt) return dismiss();
  setTimeout(poll, 600);
}

paint();
armAsk();
poll();
