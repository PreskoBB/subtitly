// "Need subtitles?" for what a browser or app plays (the overlay over any player). The app shows this card without
// taking the focus and drives it with window.subtitly.set({state, ...}); a click goes back to the app through the
// address hash ("#<n>:<cmd>"). Nothing is made before the click; a match found by title alone is shown only after the
// person says it is what they watch; a paid way shows its price and waits for "Make". A question stays until it is
// answered, the video changes or about a minute passes (the app's Home page and tray bring it back).
(() => {
  const el = document.getElementById("bubble");
  let st = { state: "asking", percent: 0, strings: {}, lang: "en", price: "", max: "", route: "", fromLang: "", source: "", matched: "", browser: "", alternatives: [], other: false, mute: "", lingerMs: 60000 };
  let seq = 0;
  let leaving = false;
  let hover = false;
  let timer;

  const t = (k, p) => {
    let s = st.strings[k] ?? k;
    if (p) s = s.replace(/\{(\w+)\}/g, (m, n) => (n in p ? String(p[n]) : m));
    return s;
  };
  const send = (cmd) => {
    seq += 1;
    location.hash = `${seq}:${cmd}`;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const mark = `<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="var(--accent)"/><rect x="9" y="13" width="46" height="31" rx="7" fill="none" stroke="var(--accent-ink)" stroke-width="4"/><path d="M17 51h30M19 28h26M19 36h15" stroke="var(--accent-ink)" stroke-width="4" stroke-linecap="round"/></svg>`;

  // how long a state stays before the card goes by itself (0: until the app changes it)
  const linger = (s) => ({ found: 3500, failed: 6000, nothing: 7000, searching: 0, working: 0 })[s] ?? st.lingerMs;

  const button = (cmd, label, primary = false) => `<button class="act${primary ? " primary" : ""}" type="button" data-cmd="${esc(cmd)}">${esc(label)}</button>`;

  function paint() {
    const s = st.state;
    let main = "";
    if (s === "asking") {
      const ask = `<button class="main" type="button" data-cmd="accept"><span class="text">${esc(t("offer.ask"))}</span>${st.source ? `<span class="sub">${esc(st.source)}</span>` : ""}</button>`;
      // a quiet third answer under the question: "Don't offer for YouTube" (the video site) or "... for Firefox" (the app)
      main = st.mute ? `<div class="askcol">${ask}<button class="mute" type="button" data-cmd="mute">${esc(t("overlay.mute", { name: st.mute }))}</button></div>` : ask;
    } else if (s === "searching") {
      main = `<div class="main" role="status"><span class="text">${esc(t("overlay.searching"))}</span><span class="bar"><i data-p="0.3"></i></span></div>`;
    } else if (s === "working") {
      main = `<div class="main" role="status"><span class="text">${esc(t("offer.working"))} ${st.percent}%</span><span class="bar"><i data-p="${(Math.max(st.percent, 4) / 100).toFixed(2)}"></i></span></div>`;
    } else if (s === "found") {
      main = `<div class="main" role="status"><span class="text">✓ ${esc(t("overlay.on"))}</span>${st.source ? `<span class="sub">${esc(st.source)}</span>` : ""}</div>`;
    } else if (s === "confirm") {
      // the MATCHED title, so a wrong film is obvious at a glance
      main = `<div class="main"><span class="text wrap3">${esc(t("overlay.confirm", { title: st.matched }))}</span><span class="acts">${button("yes", t("overlay.yesShow"), true)}${button("no", t("overlay.no"))}</span></div>`;
    } else if (s === "paid") {
      // "about X" in the question, "at most Y" after it (the yes is for Y)
      const ask = `${st.route === "translate" ? (st.matched ? t("overlay.paidTranslateMatched", { title: st.matched, lang: st.fromLang, price: st.price }) : t("overlay.paidTranslate", { lang: st.fromLang, price: st.price })) : t("overlay.paidListen", { price: st.price })}${st.max ? ` ${t("price.atMost", { max: st.max })}` : ""}`;
      main = `<div class="main"><span class="text wrap3">${esc(ask)}</span><span class="acts">${button("make", t("overlay.make"), true)}</span></div>`;
    } else if (s === "none") {
      main = `<div class="main"><span class="text${st.other ? " wrap3" : ""}">${esc(t(st.other ? "overlay.noneOther" : "overlay.none"))}</span><span class="acts">${button("elsewhere", t("overlay.elsewhere"))}${button("file", t("overlay.useFile"))}</span></div>`;
    } else if (s === "pick") {
      const rows = (st.alternatives || []).map((a, i) => `<button class="alt" type="button" data-cmd="pick:${i}"><span class="altname">${esc(a.name)}</span><span class="sub">${esc([a.site, a.lang].filter(Boolean).join(" · "))}</span></button>`).join("");
      main = `<div class="main"><span class="text wrap3">${esc(t("overlay.wrongAsk"))}</span><span class="alts">${rows}</span><span class="acts">${button("elsewhere", t("overlay.elsewhere"))}${button("file", t("overlay.useFile"))}</span></div>`;
    } else if (s === "platform") {
      main = `<div class="main" role="status"><span class="text wrap3">${esc(t("overlay.platform", { browser: st.browser }))}</span></div>`;
    } else if (s === "nothing") {
      main = `<div class="main" role="status"><span class="text wrap3">${esc(t("overlay.nothing"))}</span></div>`;
    } else {
      main = `<div class="main" role="status"><span class="text">${esc(t("offer.failed"))}</span></div>`;
    }
    el.className = `bubble ${s} in${leaving ? " out" : ""}`;
    el.innerHTML = `${mark}${main}<button class="close" type="button" data-cmd="close" aria-label="${esc(t("offer.close"))}">×</button>`;
    // the page allows no inline style: the bar length is set through the DOM
    for (const i of el.querySelectorAll(".bar i")) i.style.setProperty("--p", i.dataset.p ?? "0.3");
  }

  function arm() {
    clearTimeout(timer);
    const ms = linger(st.state);
    if (!ms) return;
    timer = setTimeout(() => (hover ? arm() : send("timeout")), ms);
  }

  el.addEventListener("click", (e) => {
    const b = e.target.closest("[data-cmd]");
    if (b) send(b.dataset.cmd);
  });
  el.addEventListener("mouseenter", () => (hover = true));
  el.addEventListener("mouseleave", () => {
    hover = false;
    arm();
  });

  window.subtitly = {
    set(patch) {
      const before = st.state;
      if (patch.leave) {
        leaving = true;
        clearTimeout(timer);
        el.classList.add("out");
        return;
      }
      // the same card window is used again: a card that went away comes back fully visible
      leaving = false;
      st = { ...st, ...patch };
      document.documentElement.lang = st.lang || "en";
      paint();
      if (st.state !== before || patch.rearm) arm();
    },
    state: () => st.state,
    visible: () => !leaving && el.classList.contains("in"),
  };
  paint();
  send("ready");
})();
