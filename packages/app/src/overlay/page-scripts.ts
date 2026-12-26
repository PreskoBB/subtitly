/**
 * The few lines the page reader runs INSIDE the page it opened (page-reader.ts), as text. They run in the page's own
 * world: put there before the page's first script by the window's preload (page-preload.ts, which exposes nothing and
 * holds no channel to the app), and once more by the app itself (webFrameMain.executeJavaScript) in case a frame was
 * missed. The page has no way to call the app: the app only ever asks ("what did you see?") and treats every answer as
 * untrusted data.
 */

/**
 * First of all, in every frame, before any script of the page runs: nothing a hidden page does may put a window of the
 * operating system on the person's screen. A print dialog and the file pickers are the ones a page can ask for from
 * script (messages, confirmations and prompts are switched off for the window itself; permissions, popups and
 * downloads are refused by the app): here they do nothing. A click on a file field does nothing either.
 */
export const GUARDS = `(() => {
  if (window.__subtitlyGuards) return;
  const fix = (obj, name, value) => { try { Object.defineProperty(obj, name, { value, writable: false, configurable: false }); } catch {} };
  fix(window, "__subtitlyGuards", true);
  fix(window, "print", function print() {});
  const refuse = () => Promise.reject(new DOMException("The request is not allowed here.", "NotAllowedError"));
  for (const name of ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"]) if (name in window) fix(window, name, refuse);
  try {
    const proto = HTMLInputElement.prototype;
    const click = proto.click;
    fix(proto, "click", function () { if (this.type === "file") return undefined; return click.apply(this, arguments); });
    if (typeof proto.showPicker === "function") fix(proto, "showPicker", function () { throw new DOMException("The request is not allowed here.", "NotAllowedError"); });
  } catch {}
  try {
    const fileField = (t) => {
      const el = t && t.closest ? t.closest('input[type="file"], label') : null;
      return !!el && (el.type === "file" || (el.control && el.control.type === "file"));
    };
    document.addEventListener("click", (e) => { if (fileField(e.target)) e.preventDefault(); }, true);
  } catch {}
})();`;

/**
 * Installed in every frame right after the extension's page hook (extension/src/hook.js): keeps what the hook announces
 * (window.postMessage, exactly as the extension's content script hears it) until the app asks for it, together with a
 * look at the page's media elements (how long, playing or not, protected or not) and whether a password field is there.
 */
export const DRAIN_INSTALL = `(() => {
  if (window.__subtitlyDrain) return;
  const buf = [];
  try {
    window.addEventListener("message", (e) => {
      try {
        const d = e.data;
        if (e.source !== window || !d || d.source !== "subtitly-hook" || buf.length >= 500) return;
        buf.push({ kind: String(d.kind || "").slice(0, 12), url: typeof d.url === "string" ? d.url.slice(0, 8192) : "", role: d.role === "master" || d.role === "media" ? d.role : "", type: typeof d.type === "string" ? d.type.slice(0, 80) : "", weak: !!d.weak });
      } catch {}
    }, true);
  } catch {}
  const drain = () => {
    const msgs = buf.splice(0, buf.length);
    const videos = [];
    try {
      for (const v of Array.from(document.querySelectorAll("video, audio")).slice(0, 24)) {
        const cur = v.currentSrc || v.src || "";
        videos.push({ d: Number.isFinite(v.duration) ? v.duration : 0, t: Number(v.currentTime) || 0, paused: !!v.paused, src: /^https?:/i.test(cur) ? cur.slice(0, 8192) : "", drm: !!v.mediaKeys });
      }
    } catch {}
    let pw = false;
    try { pw = !!document.querySelector('input[type="password"]'); } catch {}
    return { msgs, videos, pw };
  };
  try { Object.defineProperty(window, "__subtitlyDrain", { value: drain }); } catch {}
})();`;

export const DRAIN = `window.__subtitlyDrain ? window.__subtitlyDrain() : null`;

/** Start what is there to start: every media element of the frame, muted (many players wait for a play() call). */
export const PLAY_ALL = `(() => {
  let n = 0;
  try {
    for (const v of document.querySelectorAll("video, audio")) {
      try { v.muted = true; const p = v.play(); if (p && p.catch) p.catch(() => {}); n += 1; } catch {}
    }
  } catch {}
  return n;
})()`;

/**
 * A click where a person would click to start the video, in one frame: on what calls itself a play control (every
 * second round), else in the middle of the biggest video, else of what calls itself a player, else in the middle of the
 * frame. The events are made by script, so the page gets NO user activation from them: a browser refuses file
 * choosers, popups and full screen without one, whatever the page's scripts try (a real mouse click would hand the
 * page that right). Players start on such events all the same; the window lets a video play without a gesture.
 * Never on a file field. Answers 1 when it clicked.
 */
export const CLICK = `((round) => {
  try {
    const big = (el) => { const r = el.getBoundingClientRect(); return r.width >= 24 && r.height >= 24 && r.bottom > 0 && r.right > 0 ? r : null; };
    const fileField = (t) => {
      const el = t && t.closest ? t.closest('input[type="file"], label') : null;
      return !!el && (el.type === "file" || (el.control && el.control.type === "file"));
    };
    let el = null;
    if (round % 2 === 1) {
      // what calls itself a play control: "play", "play-button", "big-play" as a word of its class, id or label
      const word = /(^|[^a-z])(big-?)?play(-?(button|btn|icon|overlay))?([^a-z]|$)/i;
      for (const c of document.querySelectorAll("button, [role=button], [class], [aria-label]")) {
        const name = String(c.className && c.className.baseVal !== undefined ? c.className.baseVal : c.className || "") + " " + (c.id || "") + " " + (c.getAttribute("aria-label") || "") + " " + (c.getAttribute("title") || "");
        if (word.test(name) && big(c)) { el = c; break; }
      }
    }
    if (!el) {
      let best = null;
      const consider = (c, bonus) => { const r = c.getBoundingClientRect(); if (r.width < 120 || r.height < 68) return; const a = r.width * r.height * bonus; if (!best || a > best.a) best = { a, c }; };
      for (const c of document.querySelectorAll("video")) consider(c, 3);
      for (const c of document.querySelectorAll('[class*="player" i], [id*="player" i]')) consider(c, 1);
      el = best ? best.c : null;
    }
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center" });
    const vw = window.innerWidth, vh = window.innerHeight;
    let x = vw / 2, y = vh / 2;
    if (el) {
      const r = el.getBoundingClientRect();
      const left = Math.max(r.left, 0), right = Math.min(r.right, vw), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, vh);
      if (right > left && bottom > top) { x = (left + right) / 2; y = (top + bottom) / 2; }
    }
    const target = document.elementFromPoint(x, y) || el || document.body;
    if (!target || fileField(target)) return 0;
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: 1 };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      const E = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      target.dispatchEvent(new E(type, init));
    }
    return 1;
  } catch {
    return 0;
  }
})`;
