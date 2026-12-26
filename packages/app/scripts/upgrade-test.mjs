// Upgrade test: an older Subtitly (0.1.x, installed into %LOCALAPPDATA%\Programs\@subtitlyapp) that a person really used
// (right-click entry, start with Windows, VLC scripts, settings, a key, a finished job) is upgraded by running the new
// installer. Then: one entry in Apps & features, the new folder %LOCALAPPDATA%\Programs\Subtitly, the old folder and
// the old updater cache gone, every entry that starts the app pointing at the new program, settings, key and history
// untouched, and the new app starts on them. Last, a real uninstall removes the program and its entries and keeps the
// person's data. Runs on a disposable Windows machine only (GitHub Actions): it changes the current user's real state.
//   node scripts/upgrade-test.mjs <old Subtitly-Setup.exe> [<new Subtitly-Setup.exe>]
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  api,
  check,
  entriesPointingAtApp,
  fileSize,
  finish,
  freePort,
  ping,
  processesUnder,
  requireDisposableMachine,
  run,
  shortcutTarget,
  sleep,
  start,
  startMenuLink,
  treeHashes,
  uninstallEntries,
  waitFor,
  VIDEO_EXTENSIONS,
} from "./ci-lib.mjs";

requireDisposableMachine("upgrade-test");
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..", "..");
const oldInstaller = resolve(process.argv[2] ?? "");
const newInstaller = resolve(process.argv[3] ?? join(repo, "dist-release", "Subtitly-Setup.exe"));
if (!existsSync(oldInstaller) || !existsSync(newInstaller)) throw new Error("usage: node scripts/upgrade-test.mjs <old Subtitly-Setup.exe> [<new Subtitly-Setup.exe>]");
const newVersion = JSON.parse(readFileSync(join(repo, "packages", "app", "package.json"), "utf8")).version;

const LOCAL = process.env.LOCALAPPDATA;
const programs = join(LOCAL, "Programs");
const newDir = join(programs, "Subtitly");
// 0.1.x installed into ...\Programs\@subtitlyapp; later versions are already in ...\Programs\Subtitly (read below)
let oldDir = join(programs, "@subtitlyapp");
const home = join(process.env.APPDATA, "Subtitly");
const vlcDir = join(process.env.APPDATA, "vlc");
const scratch = join(process.env.RUNNER_TEMP ?? process.env.TEMP, "subtitly-upgrade");
const env = (port) => ({ ...process.env, SUBTITLY_TEST: "1", SUBTITLY_DISPOSABLE_MACHINE: "1", SUBTITLY_PORT: String(port), SUBTITLY_NO_ONLINE_SEARCH: "1", SUBTITLY_TEST_NO_KEY: "1" });

if ((await uninstallEntries()).length) throw new Error("Subtitly is already installed for this user: the upgrade test needs a machine without it");
rmSync(home, { recursive: true, force: true });
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });

// ---- 1. the old version, installed the way a person did (one click, default folder)
console.log(`old installer ${oldInstaller} (${(fileSize(oldInstaller) / 1e6).toFixed(1)} MB)`);
let r = await run(oldInstaller, ["/S"]);
check(r.code === 0, "the old installer installs silently");
const oldEntry = await waitFor("the old install's entry", async () => (await uninstallEntries())[0], 60_000);
oldDir = dirname(/^"([^"]+)"/.exec(oldEntry.UninstallString ?? "")?.[1] ?? join(oldDir, "x"));
const oldVersion = oldEntry.DisplayVersion;
// from 0.1.x the install moves to the new folder; from a later version it stays where it is
const moves = oldDir.toLowerCase() !== newDir.toLowerCase();
check(existsSync(join(oldDir, "Subtitly.exe")) && oldVersion !== newVersion, `the old version (${oldVersion}) is in ${oldDir}`);

// ---- 2. used the way a person uses it: integrations on, a language picked, a key, a finished job
mkdirSync(vlcDir, { recursive: true });
writeFileSync(join(vlcDir, "vlcrc"), ["[lua]", "#lua-intf=dummy", "[core]", "#extraintf=", "#sub-language=", "[freetype]", "#freetype-rel-fontsize=16", ""].join("\n"));
let port = await freePort();
let app = start(join(oldDir, "Subtitly.exe"), [], env(port), "0.1");
await waitFor("the old app's server", () => ping(port), 90_000);
let call = api(port, home);
for (const item of ["rightClick", "startup", "vlc"]) await call(`/api/setup/${item}`, "POST", { on: true });
await call("/api/settings", "PUT", { subtitleLang: "kk", vlcBigText: true });
await call("/api/setup/done", "POST", {});
// a key, protected the way the app protects it (DPAPI, this user); the test compares the file, it is never used
const blob = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-SecureString 'not-a-real-key-upgrade-test' -AsPlainText -Force | ConvertFrom-SecureString"])).out.trim();
writeFileSync(join(home, "openrouter.key"), blob, "utf8");
// a finished job: a short video with subtitles next to it (the free "existing" way, no network, no model)
// (0.2.x ships its FFmpeg in resources/ffmpeg/bin, an LGPL build without x264; 0.1.x had ffmpeg-static)
const ffmpeg = [join(oldDir, "resources", "ffmpeg", "bin", "ffmpeg.exe"), join(oldDir, "resources", "app.asar.unpacked", "node_modules", "ffmpeg-static", "ffmpeg.exe")].find((f) => existsSync(f)) ?? "ffmpeg.exe";
const video = join(scratch, "Upgrade test clip.mp4");
r = await run(ffmpeg, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "3", "-shortest", "-c:v", "mpeg4", "-c:a", "aac", video]);
check(r.code === 0 && existsSync(video), "a test clip was made with the app's own ffmpeg");
writeFileSync(join(scratch, "Upgrade test clip.en.srt"), "1\n00:00:00,500 --> 00:00:01,400\nThis is the first line of the test.\n\n2\n00:00:01,600 --> 00:00:02,800\nAnd this is the second one, at the end.\n");
const { job } = await call("/api/jobs", "POST", { path: video, lang: "en", source: "window" });
const done = await waitFor("the old app's job", async () => {
  const j = (await call(`/api/jobs/${job.id}`)).job ?? (await call(`/api/jobs/${job.id}`));
  return j.state === "done" || j.state === "error" ? j : undefined;
}, 60_000);
// any finished job is history (with no key and a sidecar it may end as "done" or as "needs a key", both are kept)
check(["done", "error"].includes(done.state), `the old app recorded a job in its history (${done.state}, route ${done.route}${done.error ? `, ${done.error.code}` : ""})`);
await call("/api/quit", "POST", {});
await waitFor("the old app to quit", () => app.exitCode !== null, 30_000).catch(() => app.kill());
// start it again and leave it running in the tray, as a person's would be while the new installer runs
port = await freePort();
app = start(join(oldDir, "Subtitly.exe"), ["--background"], env(port), "0.1");
await waitFor("the old app again", () => ping(port), 90_000);

const before = {
  entries: await entriesPointingAtApp(),
  data: treeHashes(home),
  launch: existsSync(join(home, "launch.txt")) ? readFileSync(join(home, "launch.txt"), "utf8") : "",
  vlcScripts: [join(vlcDir, "lua", "extensions", "subtitly.lua"), join(vlcDir, "lua", "intf", "subtitly.lua")].map((f) => existsSync(f)),
};
check(before.entries.run?.includes(`${oldDir}\\Subtitly.exe`) === true, "before: start with Windows points at the old program");
check(VIDEO_EXTENSIONS.every((e) => before.entries.verbs[e].command?.includes(`${oldDir}\\Subtitly.exe`)), "before: the right-click entry points at the old program for every video type");
check(before.launch.includes(oldDir), "before: VLC's launch command (launch.txt) points at the old program");
check(before.vlcScripts.every(Boolean), "before: the VLC scripts are installed");
if (moves) check(existsSync(join(LOCAL, "@subtitlyapp-updater", "installer.exe")), "before: the old installer copy is in %LOCALAPPDATA%\\@subtitlyapp-updater");
check(["settings.json", "openrouter.key", "jobs.json"].every((f) => f in before.data), `before: settings, key and history are in ${home}`);

// ---- 3. the new installer over it (silent, the app not started by it: the entries must already point at the new place)
console.log(`new installer ${newInstaller} (${(fileSize(newInstaller) / 1e6).toFixed(1)} MB), version ${newVersion}`);
const t0 = Date.now();
r = await run(newInstaller, ["/S"]);
console.log(`upgrade took ${((Date.now() - t0) / 1000).toFixed(1)} s, exit ${r.code}`);
check(r.code === 0, "the new installer exits 0");
await sleep(1500);
check(app.exitCode !== null || (await processesUnder(join(oldDir, "Subtitly.exe"))).length === 0, "the old app that was running was closed by the installer");
const entries = await uninstallEntries();
check(entries.length === 1, `one Subtitly entry in Apps & features (${entries.length})`);
check(entries[0]?.DisplayVersion === newVersion, `the entry shows the new version (${entries[0]?.DisplayVersion})`);
check(entries[0]?.UninstallString?.includes(`${newDir}\\Uninstall Subtitly.exe`) === true, "the entry's uninstaller is in the new folder");
check(existsSync(join(newDir, "Subtitly.exe")) && existsSync(join(newDir, "resources", "app.asar")), `the program is in ${newDir}`);
if (moves) {
  check(!existsSync(oldDir), `the old folder ${oldDir} is gone`);
  check(!existsSync(join(LOCAL, "@subtitlyapp-updater")), "the old updater cache (a 150 MB installer copy) is gone");
}
check(existsSync(join(LOCAL, "subtitly-updater", "installer.exe")), "the new installer keeps its copy for updates in %LOCALAPPDATA%\\subtitly-updater");
check((await shortcutTarget(startMenuLink()))?.toLowerCase() === join(newDir, "Subtitly.exe").toLowerCase(), "the Start menu entry opens the new program");
const after = await entriesPointingAtApp();
check(after.run === `"${newDir}\\Subtitly.exe" --background`, `start with Windows points at the new program (${after.run})`);
check(VIDEO_EXTENSIONS.every((e) => after.verbs[e].command === `"${newDir}\\Subtitly.exe" --make-subtitles "%1"` && after.verbs[e].icon === `${newDir}\\Subtitly.exe`), "the right-click entry and its icon point at the new program for every video type");
const data = treeHashes(home);
const changed = Object.keys(before.data).filter((k) => before.data[k] !== data[k]);
check(changed.length === 0, `settings, key and history are untouched by the installer${changed.length ? ` (changed: ${changed.join(", ")})` : ""}`);

// ---- 4. the new app starts on the person's data and finishes the move (VLC's launch command)
port = await freePort();
app = start(join(newDir, "Subtitly.exe"), ["--background"], env(port), "new");
const p = await waitFor("the new app's server", () => ping(port), 90_000);
check(p.version === newVersion, `the new app runs (${p.version})`);
call = api(port, home);
const s = await call("/api/settings");
check(s.subtitleLang === "kk" && s.vlcBigText === true && s.setupDone === true && s.autoUpdate === true, "the settings are kept (subtitle language, VLC option, setup done) and updates are on");
const jobs = (await call("/api/jobs")).jobs;
check(jobs.some((j) => j.id === job.id && j.state === done.state), `the history is kept (the old job, ${done.state})`);
check(readFileSync(join(home, "openrouter.key"), "utf8").trim() === blob, "the key file is the same");
await waitFor("launch.txt to follow", () => readFileSync(join(home, "launch.txt"), "utf8").includes(newDir), 20_000).catch(() => undefined);
check(readFileSync(join(home, "launch.txt"), "utf8") === `"${newDir}\\Subtitly.exe" --background`, "VLC's launch command now starts the new program");
check([join(vlcDir, "lua", "extensions", "subtitly.lua"), join(vlcDir, "lua", "intf", "subtitly.lua")].every((f) => existsSync(f)), "the VLC scripts are still installed");
const st = await call("/api/setup");
check(st.items.rightClick && st.items.startup && st.items.vlc, "Settings shows the three integrations still on");
const upd = await call("/api/updates");
// the hidden test window shows Home at once; the note is marked seen only when a focused window showed it
// (0.1.x did not write down its version, so the note cannot name it; from 0.2 on it can)
const from = moves ? "" : oldVersion;
if (!check(upd.justUpdated?.to === newVersion && upd.justUpdated?.from === from, `the window has the one-time "Updated to v${newVersion}" note (from ${from || "an older version"})`)) {
  console.log(`  /api/updates: ${JSON.stringify(upd)}`);
  console.log(`  update.json: ${existsSync(join(home, "update.json")) ? readFileSync(join(home, "update.json"), "utf8") : "(none)"}`);
  console.log(`  helper.log: ${readFileSync(join(home, "helper.log"), "utf8").split("\n").filter((l) => /update|helper 0/.test(l)).slice(-8).join(" | ")}`);
}
await call("/api/quit", "POST", {});
await waitFor("the new app to quit", () => app.exitCode !== null, 30_000).catch(() => app.kill());
await sleep(1000);

// ---- 5. a real uninstall: the program and its entries go, the person's data stays
const quiet = entries[0]?.QuietUninstallString ?? `"${newDir}\\Uninstall Subtitly.exe" /currentuser /S`;
const exe = /^"([^"]+)"/.exec(quiet)?.[1];
r = await run(exe, ["/currentuser", "/S", `_?=${newDir}`]);
check(r.code === 0, "the uninstaller exits 0");
rmSync(join(newDir, "Uninstall Subtitly.exe"), { force: true });
rmSync(newDir, { recursive: true, force: true });
check((await uninstallEntries()).length === 0, "no entry left in Apps & features");
check(!existsSync(startMenuLink()), "the Start menu entry is gone");
const gone = await entriesPointingAtApp();
check(gone.run === undefined && VIDEO_EXTENSIONS.every((e) => gone.verbs[e].command === undefined), "uninstall removed the start-with-Windows value and the right-click entry");
check(existsSync(join(home, "settings.json")) && existsSync(join(home, "openrouter.key")), "the person's settings and key stay after an uninstall");

rmSync(scratch, { recursive: true, force: true });
finish("UPGRADE");
