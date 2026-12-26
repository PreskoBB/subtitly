// "Need subtitles?" for what a browser or app plays (the overlay over any player). The app shows this card without
// taking the focus and drives it with window.subtitly.set({state, ...}); a click goes back to the app through the
// address hash ("#<n>:<cmd>"). Nothing is made before the click; a match found by title alone is shown only after the
// person says it is what they watch; a paid way shows its price and waits for the click on it. Wherever the person
// could end up without subtitles (nothing found, the list of other files, a failure) the card offers to make them FROM
// THE SOUND with its price on the button, or says in one sentence why that cannot be had. While a paid job runs the card
// says which step and how far, with Stop; when it fails, why and what helps. A question stays until it is answered, the
// video changes or about a minute passes (the app's Home page and tray bring it back).
(() => {
  const el = document.getElementById("bubble");
  let st = { state: "asking", percent: 0, step: "start", minutes: 0, strings: {}, lang: "en", price: "", max: "", route: "", fromLang: "", source: "", matched: "", browser: "", alternatives: [], other: false, mute: "", lingerMs: 60000, sound: null, note: "", code: "", fix: "", cap: "", left: "", early: false };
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
  const linger = (s) => ({ found: 3500, nothing: 7000, searching: 0, working: 0 })[s] ?? st.lingerMs;

  const button = (cmd, label, primary = false) => `<button class="act${primary ? " primary" : ""}" type="button" data-cmd="${esc(cmd)}">${esc(label)}</button>`;
  const elsewhere = () => `${button("file", t("overlay.useFile"))}${button("elsewhere", t("overlay.elsewhere"))}`;

  /**
   * "From the sound" on a card without subtitles: the price on the button (that click is the yes for it), or the one
   * sentence that says why it cannot start (the monthly limit, no OpenRouter key) or cannot be had at all.
   */
  // (the address is the tab in front, as a guess: the card says whose page it would open before the click)
  const siteLine = (s) => (s && s.site ? `${t("overlay.soundSite", { site: s.site })} ` : "");
  function soundPart() {
    const s = st.sound;
    if (!s) return { act: "", line: "" };
    if (s.state === "ready") return { act: button("sound", t("overlay.soundMake", { price: s.price }), true), line: siteLine(s) + t(st.early ? "overlay.soundEarly" : "price.atMost", { max: s.max }) };
    if (s.state === "blocked" && s.block === "cap") return { act: button("settings", t("fix.settings"), true), line: t("overlay.soundCap", { price: s.price, cap: s.cap ?? "", left: s.left ?? "" }) };
    if (s.state === "blocked") return { act: button("settings", t("fix.connect"), true), line: t("overlay.soundNoKey") };
    // the player does not say how long the video is: one free look at the page, then the price
    if (s.state === "measure") return { act: button("measure", t("overlay.soundSeePrice"), true), line: t("overlay.soundSeePriceWhy") };
    const why = { noAddress: "overlay.soundNoAddress", noLength: "overlay.soundNoLength", live: "overlay.soundLive", tooLong: "overlay.soundTooLong" }[s.why];
    return { act: s.why === "noAddress" ? button("again", t("fix.retry"), true) : "", line: why ? t(why) : "" };
  }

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
      // the real step, how far the whole job is, and the first minutes once they are over the video
      const first = st.minutes > 0 ? t(st.next ? "overlay.nextMinutes" : "overlay.firstMinutes", { minutes: st.minutes }) : "";
      main = `<div class="main" role="status"><span class="text wrap2">${esc(t(`overlay.step.${st.step || "start"}`))}</span><span class="bar"><i data-p="${(Math.max(st.percent, 4) / 100).toFixed(2)}"></i></span><span class="foot"><span class="sub wrap">${esc(first)}</span>${button("stop", t("job.cancel"))}</span></div>`;
    } else if (s === "found") {
      main = `<div class="main" role="status"><span class="text">✓ ${esc(t("overlay.on"))}</span>${st.source ? `<span class="sub">${esc(st.source)}</span>` : ""}</div>`;
    } else if (s === "confirm") {
      // the MATCHED title, so a wrong film is obvious at a glance
      main = `<div class="main"><span class="text wrap3">${esc(t("overlay.confirm", { title: st.matched }))}</span><span class="acts">${button("yes", t("overlay.yesShow"), true)}${button("no", t("overlay.no"))}</span></div>`;
    } else if (s === "paid") {
      // "about X" in the question, "at most Y" after it (the yes is for Y)
      const ask = `${st.rest ? t("overlay.paidRest", { price: st.price }) : st.route === "translate" ? (st.matched ? t("overlay.paidTranslateMatched", { title: st.matched, lang: st.fromLang, price: st.price }) : t("overlay.paidTranslate", { lang: st.fromLang, price: st.price })) : t("overlay.paidListen", { price: st.price })}${st.max ? ` ${t("price.atMost", { max: st.max })}` : ""}`;
      // a match by title can be the wrong film: "Wrong title" leads to the other ways (other files, the sound)
      main = `<div class="main"><span class="text wrap3">${esc(ask)}</span><span class="acts">${button("make", t("overlay.make"), true)}${st.route === "translate" && !st.rest ? button("no", t("overlay.wrongTitle")) : ""}</span></div>`;
    } else if (s === "none") {
      // the sound: its button and, close under it, the most it can cost; else the one sentence that says why not and,
      // on a row of its own, what unblocks it. The other ways (a file, a search) always come last.
      const snd = soundPart();
      const ready = !!st.sound && st.sound.state === "ready";
      const offer = ready ? `<span class="offer">${snd.act}<span class="sub wrap">${esc(snd.line)}</span></span>` : `${snd.line ? `<span class="sub wrap">${esc(snd.line)}</span>` : ""}${snd.act ? `<span class="acts">${snd.act}</span>` : ""}`;
      main = `<div class="main"><span class="text">${esc(t(st.other ? "overlay.noneOther" : "overlay.none"))}</span>${st.note ? `<span class="sub wrap">${esc(st.note)}</span>` : ""}${offer}<span class="acts">${elsewhere()}</span></div>`;
    } else if (s === "pick") {
      const rows = (st.alternatives || []).map((a, i) => `<button class="alt" type="button" data-cmd="pick:${i}"><span class="altname">${esc(a.name)}</span><span class="sub">${esc([a.site, a.lang].filter(Boolean).join(" · "))}</span></button>`).join("");
      // the sound as one more way in the list: its price is part of the row
      const snd = st.sound;
      const soundRow = snd && snd.state === "ready" ? `<button class="alt sound" type="button" data-cmd="sound"><span class="altname">${esc(t("overlay.soundMake", { price: snd.price }))}</span><span class="sub">${esc(siteLine(snd) + t("price.atMost", { max: snd.max }))}</span></button>` : "";
      const part = soundRow ? { act: "", line: "" } : soundPart();
      main = `<div class="main"><span class="text wrap3">${esc(t("overlay.wrongAsk"))}</span><span class="alts">${rows}${soundRow}</span>${part.line ? `<span class="sub wrap">${esc(part.line)}</span>` : ""}${part.act ? `<span class="acts">${part.act}</span>` : ""}<span class="acts">${elsewhere()}</span></div>`;
    } else if (s === "failed" && st.code) {
      // why, in the plain words of the error, and what helps next
      const title = t(`error.${st.code}.title`);
      // (front: the address was the tab in front, as a guess, and the video was not there: one plain next step instead)
      const body = st.front ? t("overlay.soundNoAddress") : [t(`error.${st.code}.body`), st.code === "cap" && st.cap ? t("overlay.capLeft", { cap: st.cap, left: st.left }) : "", siteLine(st.sound).trim()].filter(Boolean).join(" ");
      const snd = st.sound;
      const again = snd && snd.state === "ready" ? button("sound", t("overlay.tryAgainPrice", { price: snd.price }), true) : button("again", t("fix.retry"), true);
      // (front: "Try again" reads the address anew, once the video's tab is in front)
      const acts = st.front ? button("again", t("fix.retry"), true) : st.fix === "settings" ? button("settings", t("fix.settings"), true) : st.fix === "connect" ? button("settings", t("fix.connect"), true) : st.fix === "retry" || st.fix === "credit" ? again : "";
      main = `<div class="main" role="status"><span class="text wrap2">${esc(title)}</span><span class="sub wrap">${esc(body)}</span>${acts ? `<span class="acts">${acts}</span>` : ""}<span class="acts">${elsewhere()}</span></div>`;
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
    /**
     * How tall the card has to be for what it says now (its content at its natural height, in any language): the app
     * sizes the window by it, so no line is ever cut and no card is taller than its text.
     */
    height() {
      const m = el.querySelector(".askcol") || el.querySelector(".main");
      if (!m) return 0;
      const cs = getComputedStyle(m);
      const kids = [...m.children];
      const inner = kids.reduce((n, c) => n + c.getBoundingClientRect().height, 0) + (parseFloat(cs.rowGap) || 0) * Math.max(0, kids.length - 1);
      // the card's own frame: the window's margin around it (for the shadow) and some air above and below the text
      return Math.ceil(inner + 2 * 10 + 2 * 16);
    },
    visible: () => !leaving && el.classList.contains("in"),
  };
  paint();
  send("ready");
})();
