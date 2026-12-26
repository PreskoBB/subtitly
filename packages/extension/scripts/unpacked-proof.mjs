// Proof, in a REAL Chromium browser (Chrome, Edge, Brave, Opera, Vivaldi, Chromium), HEADLESS in a throwaway profile, that
// the unpacked extension the Subtitly app keeps in its stable folder follows that folder across app updates:
//   1. the app's first start makes the folder (helper syncExtensionFolder, the real code);
//   2. the browser loads the extension from that folder: with --load-extension where the browser still takes it
//      (Edge, Brave, Opera, Vivaldi, Chromium / Chrome for Testing), else as "Load unpacked" does through CDP Extensions.loadUnpacked (branded
//      Chrome 137+ ignores --load-extension); its id is the fixed id of the manifest key, and the profile stores it by
//      the folder's PATH (Secure Preferences / Preferences: path + location 4 = unpacked);
//   3. an app update WHILE the browser runs refreshes the folder: the running extension notices the newer files and
//      reloads itself from the same path (the newer version answers);
//   4. an app update while the browser is CLOSED, then a start: the newer files are what the browser loads from the path
//      (only where the browser loads a folder at start by our flag; a CDP load lasts one run of the browser by design).
// Usage: node packages/extension/scripts/unpacked-proof.mjs <browser exe> <work folder> <label> [flag|cdp]
// Nothing is shown on screen, nothing plays, nothing is spent. The work folder is deleted at the end unless KEEP=1.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { developerModeOn, inExtension, launch, openPage, targets } from "./cdp-pipe.mjs";
import { safeExtensionCopy } from "./safe-copy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const [exe, work, label = "browser", how = "flag"] = process.argv.slice(2);
if (!exe || !work) {
  console.error("usage: node unpacked-proof.mjs <browser exe> <work folder> <label> [flag|cdp]");
  process.exit(2);
}
const { syncExtensionFolder, readStamp } = await import(pathToFileURL(join(repo, "packages", "helper", "dist", "extension-folder.js")).href);
const ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";
const EXT_PAGE = { chrome: "chrome://extensions", edge: "edge://extensions", brave: "brave://extensions", opera: "opera://extensions", operagx: "opera://extensions", vivaldi: "vivaldi://extensions" };
// (a copy that cannot reach the Subtitly app the person runs on this PC: safe-copy.mjs)
const dist = safeExtensionCopy(join(repo, "packages", "extension", "dist"));
const log = [];
const say = (s) => {
  log.push(s);
  console.log(s);
};

await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });
const profile = join(work, "profile");
const stable = join(work, "data", "browser-extension");
const flags = how === "flag" ? [`--disable-extensions-except=${stable}`, `--load-extension=${stable}`] : [];

/** A copy of the built extension that says it is another version (what the next app update brings). */
async function buildAs(version) {
  const dir = join(work, `app-${version}`);
  await rm(dir, { recursive: true, force: true });
  await cp(dist, dir, { recursive: true });
  const m = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  m.version = version;
  await writeFile(join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  const info = join(dir, "buildinfo.js");
  await writeFile(info, (await readFile(info, "utf8")).replace(/"version":"[^"]+"/, `"version":"${version}"`));
  return dir;
}
/** What the profile says about the extension (where from, on or off and why). */
async function profileEntry() {
  const out = [];
  for (const f of ["Secure Preferences", "Preferences"]) {
    const p = join(profile, "Default", f);
    if (!existsSync(p)) continue;
    const j = JSON.parse(await readFile(p, "utf8"));
    const e = j.extensions?.settings?.[ID];
    if (e) out.push({ file: f, path: e.path, location: e.location, disable_reasons: e.disable_reasons ?? null });
  }
  return out;
}
/** Start the browser; a browser that just closed may still hold its profile for a moment: try again. */
async function start(args) {
  for (let i = 0; ; i++) {
    try {
      return await launch(exe, profile, args);
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}
const version = (b) => inExtension(b, ID, "chrome.runtime.getManifest().version").catch(() => "");

const result = { browser: label, how, steps: {} };
try {
  const first = await syncExtensionFolder(await buildAs("0.2.1"), stable);
  say(`1. app 0.2.1 first start: folder ${first.action} (${first.version})`);

  let b = await start(flags);
  say(`   started ${b.version.product} (${how === "flag" ? "--load-extension" : "CDP Extensions.loadUnpacked"})`);
  const extPage = await openPage(b, EXT_PAGE[label] || "chrome://extensions", { width: 1400, height: 800 });
  result.steps.developerMode = await developerModeOn(extPage).catch((e) => `?? ${e.message}`);
  await extPage.close();
  const id = how === "flag" ? ID : (await b.send("Extensions.loadUnpacked", { path: stable })).id;
  const v1 = await version(b);
  result.steps.load = { id, fixedId: id === ID, version: v1 };
  say(`2. loaded: id ${id}${id === ID ? " (the fixed id)" : ""}, running ${v1}`);
  result.steps.profile = await profileEntry();
  say(`   profile: ${JSON.stringify(result.steps.profile)}`);

  const second = await syncExtensionFolder(await buildAs("0.2.2"), stable);
  say(`3. app 0.2.2 start while the browser runs: folder ${second.action}; stamp ${readStamp(stable)?.version}`);
  // what the five-minute alarm and opening the popup do: ask the extension now (the two-minute guard only stops loops)
  const page = await openPage(b, `chrome-extension://${ID}/options.html`);
  await page.eval("chrome.storage.local.set({ lastReloadAt: 0 }).then(() => chrome.runtime.sendMessage({ type: 'checkFiles' })).then((r) => JSON.stringify(r), (e) => 'reloading')").catch(() => "the page went away with the old extension");
  let v2 = "";
  for (let i = 0; i < 30 && v2 !== "0.2.2"; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    v2 = await version(b);
  }
  const note = await inExtension(b, ID, "chrome.storage.local.get(['reloadedFrom', 'reloadedTo'])").catch(() => ({}));
  result.steps.live = { version: v2, note, picked: v2 === "0.2.2" };
  say(`   the running extension reloaded itself: version ${v2}, note ${JSON.stringify(note)}`);
  await b.close();
  // what the profile kept once the browser wrote it down on closing
  result.steps.profile = [...result.steps.profile, ...(await profileEntry())];
  say(`   profile after closing: ${JSON.stringify(await profileEntry())}`);

  if (how === "flag") {
    const third = await syncExtensionFolder(await buildAs("0.2.3"), stable);
    say(`4. app 0.2.3 start while the browser is closed: folder ${third.action}`);
    b = await start(flags);
    const v3 = await version(b);
    result.steps.restart = { version: v3, picked: v3 === "0.2.3" };
    say(`   the browser started again: version ${v3}`);
    await b.close();
  }
  // flag: loaded from the folder at every start (the restart step); cdp: stored by its path as an unpacked one (location 4)
  result.pass = !!(result.steps.load.fixedId && result.steps.live.picked && (how === "flag" ? result.steps.restart?.picked : result.steps.profile.some((p) => p.path === stable && p.location === 4)));
  say(result.pass ? "PASS" : "FAIL");
} catch (e) {
  result.error = String(e?.stack || e);
  say(`ERROR ${result.error}`);
} finally {
  await writeFile(join(dirname(work), `unpacked-proof-${label}.json`), JSON.stringify({ ...result, log }, null, 2));
  if (process.env.KEEP !== "1") await rm(work, { recursive: true, force: true }).catch(() => undefined);
}
void targets;
process.exit(result.pass ? 0 : 1);
