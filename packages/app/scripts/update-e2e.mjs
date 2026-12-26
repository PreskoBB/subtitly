// End-to-end update test on a real install: version N is installed, a local server plays GitHub Releases and offers
// N+1 (latest.yml, the installer, its blockmap; GitHub's layout: one folder per version), and the INSTALLED app updates
// itself through electron-updater:
//   A. install on quit: N downloads N+1 in the background (differential when the blockmaps allow it), the person quits,
//      the update installs silently, the next start runs N+1 on the same data and shows "Updated to vN+1" once;
//   B. "Restart to update": N again, the person clicks it, the app stops, installs and comes back on N+1 by itself.
// Also: the installed app keeps yt-dlp current (an older yt-dlp is put in place of the shipped one; the app fetches the
// newest from the real yt-dlp releases, checks it and uses it).
// Runs on a disposable Windows machine only (GitHub Actions): it changes the current user's real state.
//   node scripts/update-e2e.mjs <folder with N> <folder with N+1>      (each: Subtitly-Setup.exe, .blockmap, latest.yml)
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { api, check, finish, freePort, ping, requireDisposableMachine, run, sleep, start, uninstallEntries, waitFor } from "./ci-lib.mjs";

requireDisposableMachine("update-e2e");
const here = dirname(fileURLToPath(import.meta.url));
const [baseDir, nextDir] = process.argv.slice(2).map((p) => resolve(p));
if (!baseDir || !nextDir) throw new Error("usage: node scripts/update-e2e.mjs <folder with N> <folder with N+1>");
const versionOf = (dir) => /^version:\s*(\S+)/m.exec(readFileSync(join(dir, "latest.yml"), "utf8"))?.[1];
const N = versionOf(baseDir);
const N1 = versionOf(nextDir);
console.log(`update test: ${N} -> ${N1}`);
const shots = join(here, "..", "screenshots");
mkdirSync(shots, { recursive: true });

const LOCAL = process.env.LOCALAPPDATA;
const installDir = join(LOCAL, "Programs", "Subtitly");
const exe = join(installDir, "Subtitly.exe");
const home = join(process.env.APPDATA, "Subtitly");
const cacheDir = join(LOCAL, "subtitly-updater");

// ---- the feeds are signed like a release (tools/sign-release.mjs), with a throwaway key made here: the app gets its public
// half through SUBTITLY_UPDATE_PUBKEY, which it accepts only together with its own feed (SUBTITLY_UPDATE_URL)
const { privateKey } = generateKeyPairSync("ed25519");
const testPub = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
for (const dir of [baseDir, nextDir]) writeFileSync(join(dir, "latest.yml.sig"), `${sign(null, readFileSync(join(dir, "latest.yml")), privateKey).toString("base64")}
`);
/** The next version's signature is held back at first: the app must not take an update whose feed is not signed. */
let nextSigned = false;

// ---- a stand-in for GitHub Releases: /v<version>/<file>, with byte ranges (electron-updater's differential download)
const served = [];
const server = createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const m = /^\/v([^/]+)\/([^/]+)$/.exec(url);
  const dir = m && (m[1] === N ? baseDir : m[1] === N1 ? nextDir : undefined);
  const file = dir && join(dir, m[2]);
  if (!file || !existsSync(file) || (dir === nextDir && m[2].endsWith(".sig") && !nextSigned)) {
    served.push({ url, status: 404, bytes: 0 });
    res.writeHead(404).end();
    return;
  }
  const size = statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (range) {
    const a = Number(range[1]);
    const b = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    served.push({ url, status: 206, bytes: b - a + 1 });
    res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/${size}`, "Content-Length": b - a + 1, "Accept-Ranges": "bytes" });
    createReadStream(file, { start: a, end: b }).pipe(res);
    return;
  }
  served.push({ url, status: 200, bytes: size });
  res.writeHead(200, { "Content-Length": size, "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream" });
  createReadStream(file).pipe(res);
});
const feedPort = await freePort();
await new Promise((r) => server.listen(feedPort, "127.0.0.1", r));
const feed = `http://127.0.0.1:${feedPort}/v${N1}/`;

const appEnv = (port) => ({
  ...process.env,
  SUBTITLY_TEST: "1",
  SUBTITLY_DISPOSABLE_MACHINE: "1", // the ordinary data folder: an update must keep what is in it
  SUBTITLY_PORT: String(port),
  SUBTITLY_NO_ONLINE_SEARCH: "1",
  SUBTITLY_TEST_NO_KEY: "1",
  SUBTITLY_UPDATE_URL: feed,
  SUBTITLY_UPDATE_PUBKEY: testPub,
  SUBTITLY_UPDATE_FIRST_CHECK_MS: "2000",
});
const productVersion = async () => (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item '${exe}').VersionInfo.ProductVersion`])).out.trim();
const installerBusy = async () => /Subtitly-Setup|installer\.exe/i.test((await run("tasklist.exe", ["/FO", "CSV", "/NH"])).out);

async function freshInstall(dir, label) {
  const r = await run(join(dir, "Subtitly-Setup.exe"), ["/S"]);
  check(r.code === 0, `${label}: the installer of ${versionOf(dir)} exits 0`);
  const e = await waitFor(`${label}: the install entry`, async () => (await uninstallEntries()).find((x) => x.DisplayVersion === versionOf(dir)), 60_000);
  check(!!e && existsSync(exe), `${label}: ${versionOf(dir)} is installed in ${installDir}`);
}

async function startApp(port, label, args = []) {
  const p = start(exe, args, appEnv(port), label);
  await waitFor(`${label}: the app's server`, () => ping(port), 90_000);
  return p;
}

async function waitReady(call, label) {
  return waitFor(
    `${label}: the update to be downloaded`,
    async () => {
      const u = await call("/api/updates");
      if (u.state === "error") throw new Error(`updater error: ${u.error}`);
      return u.state === "ready" ? u : undefined;
    },
    240_000,
    1000,
  );
}

if ((await uninstallEntries()).length) throw new Error("Subtitly is already installed for this user: the update test needs a machine without it");
rmSync(home, { recursive: true, force: true });
rmSync(cacheDir, { recursive: true, force: true });

try {
  // ================= A. install on quit
  await freshInstall(baseDir, "A");
  const appUpdateYml = readFileSync(join(installDir, "resources", "app-update.yml"), "utf8");
  check(/provider:\s*github/.test(appUpdateYml) && /owner:\s*PreskoBB/.test(appUpdateYml) && /repo:\s*subtitly/.test(appUpdateYml), "the installed app's update feed is GitHub Releases of PreskoBB/subtitly");
  check(!/publisherName/.test(appUpdateYml), "app-update.yml names no publisher: the unsigned update is not rejected by a signature check");
  check(existsSync(join(cacheDir, "installer.exe")), "the installer left its copy for differential updates in %LOCALAPPDATA%\\subtitly-updater");
  let port = await freePort();
  let app = await startApp(port, "A");
  let call = api(port, home);
  await call("/api/settings", "PUT", { subtitleLang: "pt", tvFontScale: 1.5 });
  await call("/api/setup/done", "POST", {});
  const u0 = await call("/api/updates");
  check(u0.supported === true && u0.current === N && u0.auto === true, `Settings > Updates: supported, version ${u0.current}, update automatically on`);
  // first without the signature: the app sees the new version, does not take it, says one line in the log, nothing alarming
  await waitFor("A: the first check", () => /not taken yet/.test(readFileSync(join(home, "helper.log"), "utf8")), 60_000, 1000);
  const unsigned = await call("/api/updates");
  check(unsigned.state === "none" && !unsigned.error, `an update whose feed is not signed is not taken (state ${unsigned.state})`);
  check(!served.some((x) => x.url === `/v${N1}/Subtitly-Setup.exe` && x.bytes > 0), "nothing of the unsigned version's installer was downloaded");
  nextSigned = true;
  await call("/api/updates/check", "POST", {});
  const ready = await waitReady(call, "A");
  check(ready.version === N1, `the app found and downloaded ${ready.version} in the background`);
  const log = readFileSync(join(home, "helper.log"), "utf8");
  const exeBytes = served.filter((s) => s.url === `/v${N1}/Subtitly-Setup.exe`).reduce((a, s) => a + s.bytes, 0);
  const full = statSync(join(nextDir, "Subtitly-Setup.exe")).size;
  const differential = /Download block maps/.test(log) && !/Cannot download differentially/.test(log);
  console.log(`downloaded ${(exeBytes / 1e6).toFixed(1)} MB of the ${(full / 1e6).toFixed(1)} MB installer (${differential ? "differential" : "full"}; requests: ${served.filter((s) => s.url.endsWith(".exe")).length})`);
  check(exeBytes > 0, "the installer of the new version was fetched from the feed");
  if (differential) check(exeBytes < full, "the differential download fetched only part of the installer");
  check(!/not signed by the application owner|ERR_UPDATER_INVALID_SIGNATURE/.test(log), "no signature check refused the unsigned update");
  await call("/api/quit", "POST", {});
  await waitFor("A: the app to quit", () => app.exitCode !== null, 30_000);
  // the installer runs on its own now (silent, no restart of the app)
  await waitFor("A: the update to install", async () => (await uninstallEntries()).find((x) => x.DisplayVersion === N1) && !(await installerBusy()), 180_000, 1000);
  check((await uninstallEntries()).length === 1, "one Subtitly entry in Apps & features");
  check((await productVersion()).startsWith(N1), `the installed program is ${N1} after the quit`);
  port = await freePort();
  app = await startApp(port, "A2");
  call = api(port, home);
  const p1 = await ping(port);
  check(p1?.version === N1, `the next start runs ${p1?.version}`);
  const s1 = await call("/api/settings");
  check(s1.subtitleLang === "pt" && s1.tvFontScale === 1.5 && s1.setupDone === true, "the person's settings are kept through the update");
  const u1 = await call("/api/updates");
  check(u1.justUpdated?.from === N && u1.justUpdated?.to === N1 && typeof u1.justUpdated?.notes === "string", `the one-time note says "Updated to version ${N1}" (from ${u1.justUpdated?.from}) with the changelog line "${u1.justUpdated?.notes}"`);
  // the window shows it once (the very page the app's window shows, in headless Edge)
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ channel: "msedge", headless: true });
    // the page loads its settings and history with the token, which the app adds for its own window: here, the same header
    const ctx = await browser.newContext({ viewport: { width: 1040, height: 900 }, extraHTTPHeaders: { "X-Subtitly-Token": readFileSync(join(home, "token"), "utf8").trim() } });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const note = await page.waitForSelector("#updnote", { timeout: 20_000 });
    check(/Updated to version/.test(await note.innerText()), "the window shows the note");
    await page.screenshot({ path: join(shots, "update-note.png") });
    await page.reload();
    await page.waitForSelector(".frame", { timeout: 20_000 });
    await sleep(1500);
    check((await page.locator("#updnote").count()) === 0, "it is shown once: not again after a reload");
    await page.goto(`http://127.0.0.1:${port}/#/settings`);
    await page.waitForSelector("#updates", { timeout: 20_000 });
    await sleep(500);
    await page.screenshot({ path: join(shots, "settings-updates.png"), fullPage: true });
    check(/Update automatically/.test(await page.locator("#updates").innerText()), "Settings has the Updates section");
    await browser.close();
  } catch (e) {
    check(false, `the window could not be checked in headless Edge (${e.message})`);
  }
  await call("/api/quit", "POST", {});
  await waitFor("A2: the app to quit", () => app.exitCode !== null, 30_000);
  await sleep(1500);

  // ================= B. "Restart to update" (N installed again over N+1, then the same update)
  await freshInstall(baseDir, "B");
  port = await freePort();
  app = await startApp(port, "B");
  call = api(port, home);
  const readyB = await waitReady(call, "B");
  check(readyB.version === N1, `B: ${N1} is ready again`);
  const t0 = Date.now();
  await call("/api/updates/install", "POST", {});
  await waitFor("B: the old app to stop", () => app.exitCode !== null, 60_000);
  // the installer starts the app again with --updated (with the same environment when it inherits it, else the defaults)
  const back = await waitFor(
    "B: the app to come back",
    async () => {
      for (const p of [port, 47123]) {
        const r = await ping(p);
        if (r?.version === N1) return { port: p, ...r };
      }
      return undefined;
    },
    240_000,
    1000,
  );
  console.log(`B: back on ${back.version} after ${((Date.now() - t0) / 1000).toFixed(1)} s (port ${back.port})`);
  check(back.version === N1, `"Restart to update" brought the app back on ${N1} by itself`);
  check((await uninstallEntries()).filter((x) => x.DisplayVersion === N1).length === 1, "one entry, the new version");
  call = api(back.port, home);
  check((await call("/api/settings")).subtitleLang === "pt", "B: the settings are kept");
  check(!existsSync(join(home, "update-restart.json")), "the restart note was read and removed by the app that came back");
  await call("/api/quit", "POST", {});
  await sleep(3000);

  // ================= C. yt-dlp keeps itself current in the installed app (real yt-dlp releases on GitHub)
  const gh = { "User-Agent": "subtitly-ci", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const releases = await (await fetch("https://api.github.com/repos/yt-dlp/yt-dlp/releases?per_page=3", { headers: gh })).json();
  const older = releases[1]?.tag_name;
  const newest = releases[0]?.tag_name;
  if (older && newest) {
    const shipped = join(installDir, "resources", "bin", "yt-dlp.exe");
    const { fetchYtdlp } = await import("./fetch-ytdlp.mjs");
    const tmp = join(process.env.RUNNER_TEMP ?? process.env.TEMP, "ytdlp-older");
    rmSync(tmp, { recursive: true, force: true });
    await fetchYtdlp({ platform: "win32", version: older, dir: tmp, log: () => undefined });
    writeFileSync(shipped, readFileSync(join(tmp, "yt-dlp.exe")));
    port = await freePort();
    const p = start(exe, [], { ...appEnv(port), SUBTITLY_UPDATE_URL: "", SUBTITLY_YTDLP_RELEASES: "https://github.com/yt-dlp/yt-dlp/releases", SUBTITLY_YTDLP_FIRST_CHECK_MS: "2000" }, "C");
    await waitFor("C: the app", () => ping(port), 90_000);
    call = api(port, home);
    const y = await waitFor("C: yt-dlp to update", async () => ((await call("/api/updates")).ytdlp?.updated ? (await call("/api/updates")).ytdlp : undefined), 240_000, 2000);
    check(y.version === newest, `the app replaced the older shipped yt-dlp ${older} with ${y.version} (newest ${newest})`);
    const copy = join(LOCAL, "Subtitly", "yt-dlp", newest, "yt-dlp.exe");
    const v = await run(copy, ["--version"]);
    check(existsSync(copy) && v.out.trim() === newest, `the fetched copy is in %LOCALAPPDATA%\\Subtitly\\yt-dlp and runs (${v.out.trim()})`);
    check(/yt-dlp: now using/.test(readFileSync(join(home, "helper.log"), "utf8")), "the log says it was checked against the release's SHA2-256SUMS");
    await call("/api/quit", "POST", {});
    await waitFor("C: the app to quit", () => p.exitCode !== null, 30_000).catch(() => p.kill());
    rmSync(tmp, { recursive: true, force: true });
  } else {
    check(false, "could not read the yt-dlp releases list");
  }
} finally {
  server.close();
  // uninstall what is left
  const e = (await uninstallEntries())[0];
  if (e) {
    await run(join(installDir, "Uninstall Subtitly.exe"), ["/currentuser", "/S", `_?=${installDir}`]);
    rmSync(installDir, { recursive: true, force: true });
  }
}
finish("UPDATE");
