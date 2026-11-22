// Subtitles over any player. The app (packages/app/src/overlay) puts the cues, the clock of the playing video and the
// person's settings in here with window.subtitly.set(); this page shows the right lines at the right moment and draws
// the small handle (earlier / later, text size, hide), which behaves like a video player's own controls: it shows when
// the mouse moves over the video and goes about 2.5 s after the mouse stops or leaves, but stays while the pointer is on
// it; it also shows by itself for a moment when subtitles start (with a line saying what it is for). After Hide, the
// "Subtitles hidden · Show" pill. The page talks back by changing its address hash ("#<n>:<cmd>"),
// which the app reads: no Node, no IPC bridge, nothing else the page can reach.
(() => {
  const cuesEl = document.getElementById("cues");
  const handle = document.getElementById("handle");
  const note = document.getElementById("note");
  const hint = document.getElementById("hint");
  const pill = document.getElementById("pill");
  const root = document.documentElement;
  let flashUntil = 0;
  let flashTimer;
  let overPill = false;

  let st = { cues: [], offsetMs: 0, clock: { posMs: 0, at: 0, rate: 1, playing: false }, visible: false, fontPx: 34, gapPx: 64, strings: {}, note: "" };
  let shownKey = "";
  let seq = 0;
  let overHandle = false;
  let idleTimer;
  /** the handle goes this long after the mouse stopped moving over the video (or left it) */
  const IDLE_MS = 2500;

  const t = (k) => st.strings[k] ?? k;
  const send = (cmd) => {
    seq += 1;
    location.hash = `${seq}:${cmd}`;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  // the few tags subtitle files use for emphasis survive, nothing else does
  const markup = (text) =>
    esc(text)
      .replace(/&lt;(\/?)(i|b|u|em)&gt;/gi, "<$1$2>")
      .replace(/\{\\[^}]*\}/g, "");

  /** The cues that run at pos (sorted by start; a long one may overlap a short one). */
  function cuesAt(list, pos) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].start <= pos) lo = mid + 1;
      else hi = mid;
    }
    const out = [];
    for (let i = lo - 1; i >= 0 && i >= lo - 8; i--) if (list[i].end > pos) out.unshift(list[i]);
    return out.slice(-3);
  }

  function position() {
    const c = st.clock;
    if (!c.playing) return c.posMs;
    return c.posMs + Math.max(0, Date.now() - c.at) * (c.rate || 1);
  }

  function tick() {
    if (!st.visible) {
      if (shownKey !== "") {
        cuesEl.innerHTML = "";
        shownKey = "";
      }
      return;
    }
    const now = cuesAt(st.cues, position() - st.offsetMs);
    const key = now.map((c) => `${c.start}:${c.end}`).join("|");
    if (key === shownKey) return;
    shownKey = key;
    cuesEl.innerHTML = now.map((c) => `<div class="cue">${c.text.split("\n").map((l) => `<span>${markup(l)}</span>`).join("<br>")}</div>`).join("");
  }

  function fmtOffset(ms) {
    // a stepper: "−  +1.5 s  +" (0.5 s a click; positive = the subtitles come later)
    const s = Math.abs(ms / 1000).toFixed(1);
    return ms === 0 ? `${s} s` : `${ms > 0 ? "+" : "−"}${s} s`;
  }

  function paintHandle() {
    handle.innerHTML = [
      `<button type="button" data-cmd="earlier" title="${esc(t("overlay.earlier"))}" aria-label="${esc(t("overlay.earlier"))}">−</button>`,
      `<span class="offset" aria-live="polite">${esc(fmtOffset(st.offsetMs))}</span>`,
      `<button type="button" data-cmd="later" title="${esc(t("overlay.later"))}" aria-label="${esc(t("overlay.later"))}">+</button>`,
      `<span class="sep"></span>`,
      `<button type="button" data-cmd="smaller" title="${esc(t("overlay.smaller"))}" aria-label="${esc(t("overlay.smaller"))}">A−</button>`,
      `<button type="button" data-cmd="bigger" title="${esc(t("overlay.bigger"))}" aria-label="${esc(t("overlay.bigger"))}">A+</button>`,
      `<span class="sep"></span>`,
      `<button type="button" data-cmd="hide" title="${esc(t("overlay.hide"))}" aria-label="${esc(t("overlay.hide"))}">${esc(t("overlay.hideShort"))}</button>`,
    ].join("");
  }

  function showHandle(on) {
    // while it flashes by itself (subtitles just started) it stays, whatever the pointer does
    if (!on && Date.now() < flashUntil) return;
    if (on && st.visible) {
      if (handle.hidden) {
        paintHandle();
        handle.hidden = false;
        requestAnimationFrame(() => handle.classList.add("on"));
      }
    } else if (!handle.hidden && !overHandle) {
      handle.classList.remove("on");
      handle.hidden = true;
    }
  }

  /**
   * The mouse moved over the video: the handle shows, and goes IDLE_MS after the last move (not while the pointer is on
   * it). Moves over this window arrive here (it lets clicks through, not moves); moves anywhere else over the video come
   * from the app ({ moved }), which watches the pointer over the player's window.
   */
  function moved() {
    if (!st.visible) return;
    showHandle(true);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!overHandle) showHandle(false);
    }, IDLE_MS);
  }
  document.addEventListener("mousemove", moved);
  // only while the pointer is on the handle does the window take clicks
  handle.addEventListener("mouseenter", () => {
    overHandle = true;
    clearTimeout(idleTimer);
    send("hover:1");
  });
  handle.addEventListener("mouseleave", () => {
    overHandle = false;
    send("hover:0");
    moved();
  });
  handle.addEventListener("click", (e) => {
    const b = e.target.closest("[data-cmd]");
    if (!b) return;
    send(b.dataset.cmd);
  });

  /** The handle shows by itself for ms, with a line under it (what it is for, or that the timing may be off). */
  function flash(ms, text, warn) {
    flashUntil = Date.now() + ms;
    hint.textContent = text || "";
    hint.classList.toggle("warn", !!warn);
    hint.hidden = !text;
    showHandle(true);
    requestAnimationFrame(() => hint.classList.add("on"));
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashUntil = 0;
      hint.classList.remove("on");
      hint.hidden = true;
      // as after a mouse move: it goes a moment later unless the pointer is on it
      moved();
    }, ms);
  }

  function paintPill() {
    pill.innerHTML = `<span>${esc(t("overlay.hiddenPill"))}</span><button type="button" data-cmd="show">${esc(t("overlay.show"))}</button>`;
  }
  pill.addEventListener("mouseenter", () => {
    overPill = true;
    send("hover:1");
  });
  pill.addEventListener("mouseleave", () => {
    overPill = false;
    send("hover:0");
  });
  pill.addEventListener("click", (e) => {
    const b = e.target.closest("[data-cmd]");
    if (b) send(b.dataset.cmd);
  });

  window.subtitly = {
    /** The app hands over what changed. */
    set(patch) {
      const cuesChanged = patch.cues && patch.cues !== st.cues;
      const flashNow = patch.flash;
      delete patch.flash;
      const movedNow = "moved" in patch;
      delete patch.moved;
      st = { ...st, ...patch };
      if (cuesChanged) shownKey = "-";
      root.style.setProperty("--size", `${st.fontPx}px`);
      root.style.setProperty("--gap", `${st.gapPx}px`);
      note.textContent = st.note || "";
      note.hidden = !st.note || !st.visible;
      if (!handle.hidden) paintHandle();
      if (!st.visible) {
        overHandle = false;
        flashUntil = 0;
        // the line under the handle goes with it (Hide clicked while it still showed by itself)
        clearTimeout(flashTimer);
        clearTimeout(idleTimer);
        hint.classList.remove("on");
        hint.hidden = true;
        showHandle(false);
      }
      if ("pill" in patch) {
        if (st.pill) paintPill();
        pill.hidden = !st.pill;
        if (!st.pill && overPill) {
          overPill = false;
          send("hover:0");
        }
      }
      if (flashNow && st.visible) flash(flashNow.ms, flashNow.hint, !!flashNow.warn);
      else if (movedNow) moved();
      tick();
    },
    /** For the tests: what is on screen now. */
    shown: () => [...cuesEl.querySelectorAll(".cue")].map((c) => c.textContent),
    ui: () => ({ handle: !handle.hidden, hint: hint.hidden ? "" : hint.textContent, pill: pill.hidden ? "" : pill.textContent }),
    position,
  };

  setInterval(tick, 40);
  send("ready");
})();
