// Pictures of each Chromium browser's OWN extensions page for the Subtitly app's browser step (helper/ui/img/ext/):
//   <id>-devmode.webp  the page as it opens, the Developer mode switch ringed
//   <id>-load.webp     Developer mode on, the "Load unpacked" button ringed
//   <id>-done.webp     Subtitly loaded (from a stable folder, as the app keeps it), its card ringed
// Made in the real browser, HEADLESS, in a throwaway profile (never the person's own), in English.
//   node packages/extension/scripts/extension-page-shots.mjs <id>=<exe> [<id>=<exe> ...]
//   ids: chrome edge brave opera operagx vivaldi chromium
import { execFileSync } from "node:child_process";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEEP_FIND, DEV_SWITCH, LOAD_BUTTON, developerModeOn, launch, openPage } from "./cdp-pipe.mjs";
import { stripRealPort } from "./safe-copy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const OUT = join(repo, "packages", "helper", "ui", "img", "ext");
const WORK = process.env.SUBTITLY_SHOTS_WORK || join(repo, ".tmp", "ext-shots");
const PAGE = { chrome: "chrome://extensions", edge: "edge://extensions", brave: "brave://extensions", opera: "opera://extensions", operagx: "opera://extensions", vivaldi: "vivaldi://extensions", chromium: "chrome://extensions" };
const RING = "3px solid #0a8f86";

const HIDE_LOCAL = `(() => { const roots = [document]; for (let i = 0; i < roots.length && i < 3000; i++) for (const el of roots[i].querySelectorAll("*")) { if (el.shadowRoot) roots.push(el.shadowRoot); if (el.children.length < 4 && /managed by your organi[sz]ation/i.test(el.textContent || "")) el.style.visibility = "hidden"; } return true; })()`;
const ring = (finder) => `(() => { const el = ${finder}; if (!el) return false; const t = el.closest?.('cr-toggle, label, .toggle, [role="switch"]') || el; t.style.outline = "${RING}"; t.style.outlineOffset = "5px"; t.style.borderRadius = "10px"; t.scrollIntoView({ block: "center" }); return true; })()`;
// Subtitly's card: from the smallest element that says "Subtitly" (in some browsers the name sits in a shadow root of its
// own, Edge), up through parents and shadow hosts to the first box the size of a card
const CARD = `(() => { const roots = [document]; let name = null; let area = Infinity; for (let i = 0; i < roots.length && i < 5000; i++) for (const el of roots[i].querySelectorAll("*")) { if (el.shadowRoot) roots.push(el.shadowRoot); const t = (el.shadowRoot ? el.shadowRoot.textContent : "") + el.textContent; if (!/Subtitly/.test(t)) continue; const r = el.getBoundingClientRect(); if (r.width > 0 && r.width * r.height < area) { area = r.width * r.height; name = el; } } for (let el = name; el; el = el.parentElement || (el.getRootNode() && el.getRootNode().host) || null) { const r = el.getBoundingClientRect(); if (r.width >= 280 && r.height >= 90 && r.height <= 420) return el; } return null; })()`;

async function save(name, pngBuf) {
  await mkdir(OUT, { recursive: true });
  const tmp = join(WORK, `${name}.png`);
  await writeFile(tmp, pngBuf);
  // WebP at 880 px wide: a sharp picture of the page at a fraction of the size of a PNG
  execFileSync("ffmpeg", ["-hide_banner", "-v", "error", "-i", tmp, "-vf", "scale=960:-2:flags=lanczos", "-c:v", "libwebp", "-quality", "82", "-y", join(OUT, `${name}.webp`)], { windowsHide: true });
}

/** The browser's extensions page at 1400 x 820; where the browser cannot draw an emulated page that size (Vivaldi tiles it), its own window is used. */
async function open(b, id) {
  const page = await openPage(b, PAGE[id] || "chrome://extensions", { width: 1400, height: 820 });
  if ((await page.eval("innerWidth")) !== 1400) {
    await b.send("Emulation.clearDeviceMetricsOverride", {}, page.sessionId);
    await new Promise((x) => setTimeout(x, 800));
  }
  return page;
}

await mkdir(WORK, { recursive: true });
const stable = join(WORK, "browser-extension");
await rm(stable, { recursive: true, force: true });
await cp(join(repo, "packages", "extension", "dist"), stable, { recursive: true });
const report = {};
for (const arg of process.argv.slice(2)) {
  const [id, exe] = arg.split(/=(.+)/);
  const profile = join(WORK, `profile-${id}`);
  await rm(profile, { recursive: true, force: true });
  // the window as big as the picture (Vivaldi draws a smaller window tiled over a bigger emulated page otherwise)
  const b = await launch(exe, profile, ["--lang=en-US", "--accept-lang=en-US", "--window-size=1400,820"]);
  const r = (report[id] = { product: b.version.product });
  try {
    let page = await open(b, id);
    r.devSwitch = await page.eval(ring(DEV_SWITCH));
    await page.eval(HIDE_LOCAL).catch(() => undefined);
    await new Promise((x) => setTimeout(x, 600));
    await save(`${id}-devmode`, await page.shot());
    r.developerMode = await developerModeOn(page);
    await page.close();
    page = await open(b, id);
    r.loadButton = await page.eval(ring(LOAD_BUTTON));
    await page.eval(HIDE_LOCAL).catch(() => undefined);
    await new Promise((x) => setTimeout(x, 600));
    await save(`${id}-load`, await page.shot());
    await page.close();
    // (the folder is this script's own copy; the app's port is taken out of it, so it cannot reach the person's own app)
    stripRealPort(stable);
    r.loaded = (await b.send("Extensions.loadUnpacked", { path: stable })).id;
    page = await open(b, id);
    await new Promise((x) => setTimeout(x, 1200));
    r.card = await page.eval(ring(CARD));
    await page.eval(HIDE_LOCAL).catch(() => undefined);
    await new Promise((x) => setTimeout(x, 600));
    await save(`${id}-done`, await page.shot());
    await page.close();
  } catch (e) {
    r.error = String(e?.message || e);
  } finally {
    await b.close();
  }
  console.log(id, JSON.stringify(r));
}
await writeFile(join(WORK, "report.json"), JSON.stringify(report, null, 2));
