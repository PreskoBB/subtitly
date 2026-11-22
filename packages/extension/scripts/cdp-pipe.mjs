// A tiny Chrome DevTools Protocol client over --remote-debugging-pipe, for scripts that drive a real Chromium browser
// (Chrome, Edge, Brave, Opera, Vivaldi, Chromium) HEADLESS in a throwaway profile: no window, no sound, never the person's
// own profile. The pipe is what Chrome requires for Extensions.loadUnpacked (with --enable-unsafe-extension-debugging),
// the same code path as "Load unpacked" on the extensions page: the extension is stored in the profile by its folder.
import { spawn } from "node:child_process";

/**
 * Start a browser. Returns { send(method, params, sessionId), on(event, fn), close(), proc }.
 * @param {string} exe the browser program
 * @param {string} profile a throwaway profile folder (never the person's own)
 * @param {string[]} extra more switches
 */
export async function launch(exe, profile, extra = []) {
  const args = [
    "--headless=new",
    `--user-data-dir=${profile}`,
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--hide-scrollbars",
    ...extra,
    "about:blank",
  ];
  const proc = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  proc.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  const out = proc.stdio[3];
  const inp = proc.stdio[4];
  let id = 0;
  const waiting = new Map();
  const listeners = new Map();
  let buf = "";
  inp.on("data", (d) => {
    buf += d.toString("utf8");
    for (let i = buf.indexOf("\0"); i >= 0; i = buf.indexOf("\0")) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        if (msg.error) w.reject(new Error(`${w.method}: ${msg.error.message}`));
        else w.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    }
  });
  const exited = new Promise((r) => proc.once("exit", r));
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, { resolve, reject, method });
      out.write(`${JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      setTimeout(() => waiting.has(n) && (waiting.delete(n), reject(new Error(`${method}: no answer in 60 s. ${stderr.slice(-400)}`))), 60_000);
    });
  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
  };
  // the browser answers once it is up
  const version = await send("Browser.getVersion");
  const close = async () => {
    try {
      await Promise.race([send("Browser.close"), new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      /* already gone */
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
    if (proc.exitCode === null) proc.kill();
  };
  return { send, on, close, proc, version, stderr: () => stderr };
}

/** Open a page and attach to it. Returns { sessionId, targetId, eval(expr), shot(path) }. */
export async function openPage(b, url, { width = 1100, height = 720 } = {}) {
  const { targetId } = await b.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await b.send("Target.attachToTarget", { targetId, flatten: true });
  // Vivaldi's fresh about:blank answers nothing until it is navigated: these may wait; none of them is needed to go on
  const soft = (method, params) => Promise.race([b.send(method, params, sessionId).catch(() => undefined), new Promise((r) => setTimeout(() => r("late"), 4000))]);
  const metrics = { width, height, deviceScaleFactor: 1, mobile: false };
  const early = await Promise.all([soft("Page.enable", {}), soft("Runtime.enable", {}), soft("Emulation.setDeviceMetricsOverride", metrics)]);
  await b.send("Page.navigate", { url }, sessionId);
  if (early.includes("late")) await soft("Emulation.setDeviceMetricsOverride", metrics);
  await new Promise((r) => setTimeout(r, 2500));
  const evaluate = async (expression) => {
    const r = await b.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
    return r.result.value;
  };
  const shot = async (clip) => {
    const r = await b.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) }, sessionId);
    return Buffer.from(r.data, "base64");
  };
  return { sessionId, targetId, eval: evaluate, shot, close: () => b.send("Target.closeTarget", { targetId }).catch(() => undefined) };
}

/**
 * A page script that finds, through every shadow root, the first element matching `test(el)` (WebUI pages such as
 * chrome://extensions are built from nested web components). Returns the script's source, for Runtime.evaluate.
 */
export const DEEP_FIND = `
  (test) => {
    const roots = [document];
    for (let i = 0; i < roots.length && i < 5000; i++) {
      for (const el of roots[i].querySelectorAll("*")) {
        if (test(el)) return el;
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return null;
  }`;

/** The "Developer mode" switch of a browser's extensions page (Chrome, Edge, Brave, Opera, Vivaldi). */
export const DEV_SWITCH = `(${DEEP_FIND})((el) => {
  const label = (el.getAttribute("aria-label") || "") + " " + (el.id || "");
  const role = el.getAttribute("role") || "";
  // Chrome: cr-toggle; Edge: fluent-switch; Opera and others: a checkbox or role=switch
  const sw = el.localName === "cr-toggle" || /switch|toggle/.test(el.localName) || role === "switch" || (el.localName === "input" && el.type === "checkbox");
  if (!sw || el.getBoundingClientRect().width === 0) return false; // the one on screen (Opera GX keeps a hidden one too)
  if (/developer|devmode|dev-mode/i.test(label)) return true;
  const lab = el.id && el.getRootNode().querySelector && el.getRootNode().querySelector('label[for="' + el.id + '"]');
  if (lab && /developer/i.test(lab.textContent || "")) return true;
  // a switch with the words next to it (Opera GX: <span id="devModeLabel">Developer mode</span><cr-toggle>)
  const box = el.parentElement;
  return !!(box && box.children.length <= 4 && /developer mode/i.test(box.textContent || ""));
})`;

/** The "Load unpacked" button (shown once Developer mode is on). */
export const LOAD_BUTTON = `(${DEEP_FIND})((el) => (/button/.test(el.localName) || el.getAttribute("role") === "button") && /load unpacked|loadUnpacked/i.test((el.textContent || "") + " " + (el.id || "") + " " + (el.getAttribute("aria-label") || "")) && el.getBoundingClientRect().width > 0)`;

/**
 * Is Developer mode on? Turn it on: a click on the switch, as a person does; where the click does not take (Brave's page
 * draws its own switch over the old one), the call the switch itself makes (chrome.developerPrivate, the extensions page's
 * own API). The answer is what the browser's profile says, not how the switch looks.
 */
export async function developerModeOn(page) {
  return page.eval(`(async () => {
    const api = globalThis.chrome && chrome.developerPrivate;
    const conf = () => (api ? new Promise((r) => api.getProfileConfiguration((c) => r(!!(c && c.inDeveloperMode)))) : Promise.resolve(undefined));
    const sw = ${DEV_SWITCH};
    const looksOn = () => !!sw && (sw.checked === true || sw.getAttribute("aria-pressed") === "true" || sw.getAttribute("aria-checked") === "true" || sw.hasAttribute("checked"));
    const isOn = async () => { const c = await conf(); return c === undefined ? looksOn() : c; };
    if (await isOn()) return "on";
    if (sw) {
      sw.click();
      await new Promise((r) => setTimeout(r, 800));
      if (await isOn()) return "on";
    }
    if (api) {
      await new Promise((r) => api.updateProfileConfiguration({ inDeveloperMode: true }, () => r()));
      await new Promise((r) => setTimeout(r, 800));
      if (await isOn()) return sw ? "on (the switch's own call)" : "on (no switch found; the page's own call)";
    }
    return sw ? "still off" : "no switch";
  })()`);
}

/** Every target the browser has (pages, service workers of extensions...). */
export async function targets(b) {
  return (await b.send("Target.getTargets")).targetInfos;
}

/**
 * Evaluate in one of an extension's own pages (it has the extension's APIs; it opens only when the extension is installed
 * and on). The background service worker must be running for messages, so its target is waited for first.
 */
export async function inExtension(b, extId, expression, pagePath = "options.html") {
  for (let i = 0; i < 40; i++) {
    if ((await targets(b)).some((x) => x.url.startsWith(`chrome-extension://${extId}/`) && (x.type === "service_worker" || x.type === "background_page"))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const page = await openPage(b, `chrome-extension://${extId}/${pagePath}`);
  try {
    return await page.eval(expression);
  } finally {
    await page.close();
  }
}
