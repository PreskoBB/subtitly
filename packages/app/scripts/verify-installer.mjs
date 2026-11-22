// Checks the built Windows installer end to end without anything appearing on screen and without touching the real
// VLC folder or the real integration registry keys:
//   1. silent install (/S) into a scratch folder on F:
//   2. start the installed app hidden (SUBTITLY_TEST=1: offscreen window, sandbox registry key and a copy of VLC's
//      folder), see the first-run wizard render, walk it, and take offscreen screenshots
//   3. silent uninstall, then check that the files, the Start menu entry and the uninstall registry entry are gone
// Also: yt-dlp ships in resources/bin (same bytes as the checked download) and runs, the app itself works as the JavaScript
// runtime yt-dlp needs for YouTube, and, when SUBTITLY_VERIFY_LINK is a video link that has subtitles (target language
// SUBTITLY_VERIFY_LINK_LANG, default en), a link job in the installed app finds and saves them (free: no model is called).
// Run: node scripts/verify-installer.mjs [path-to-Subtitly-Setup.exe]
//      node scripts/verify-installer.mjs --unpacked   when Subtitly is ALREADY installed for this user (the silent install would
//      overwrite that install's registry entry, and the silent uninstall would delete it): the same checks on the build's own
//      dist-release/win-unpacked folder (the very files the installer carries), without the install, uninstall, Start menu and
//      installed-apps steps, which touch the registry.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..", "..");
const UNPACKED = process.argv.includes("--unpacked");
const installer = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(repo, "dist-release", "Subtitly-Setup.exe"));
const SHOTS = join(here, "..", "screenshots");
// scratch: an installed copy of the app (hundreds of MB) and its data; SUBTITLY_CHECK_DIR puts it elsewhere (CI: the runner's temp)
const SCRATCH_ROOT = process.env.SUBTITLY_CHECK_DIR ?? join(repo, ".tmp", "installer-check");
const SANDBOX_REG = "HKCU\\Software\\SubtitlyTest\\Classes";
const problems = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) problems.push(what);
};

function run(file, args, opts = {}) {
  return new Promise((done) => {
    const p = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (out += b));
    p.on("error", (e) => done({ code: -1, out: String(e) }));
    p.on("exit", (code) => done({ code, out }));
  });
}
const reg = (...a) => run("reg.exe", a).then((r) => r.out);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

/** What the real machine looks like, to prove the check changed none of it. */
function listDir(dir) {
  if (!existsSync(dir)) return "(absent)";
  const rows = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else rows.push(`${p}|${statSync(p).size}|${createHash("sha1").update(readFileSync(p)).digest("hex")}`);
    }
  };
  walk(dir);
  return rows.sort().join("\n");
}
async function realState() {
  return {
    vlc: listDir(join(process.env.APPDATA, "vlc")),
    shellMp4: await reg("query", "HKCU\\Software\\Classes\\SystemFileAssociations\\.mp4\\shell"),
    run: await reg("query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
    software: await reg("query", "HKCU\\Software"),
    appdataSubtitly: existsSync(join(process.env.APPDATA, "Subtitly")),
  };
}
const uninstallEntries = async () => (await reg("query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", "Subtitly", "/d")).trim();
const startMenu = () => join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Subtitly.lnk");

if (process.platform !== "win32") throw new Error("Windows only");
if (!existsSync(installer)) throw new Error(`no installer at ${installer}`);
if (!UNPACKED && (await uninstallEntries().then((s) => /Subtitly/.test(s)))) throw new Error("Subtitly is already installed for this user: remove it first, this check must not replace a real install");

mkdirSync(SCRATCH_ROOT, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
const scratch = mkdtempSync(join(SCRATCH_ROOT, "run-"));
const target = UNPACKED ? join(repo, "dist-release", "win-unpacked") : join(scratch, "app");
const before = await realState();
console.log(`installer ${installer} (${(statSync(installer).size / 1e6).toFixed(1)} MB)\nscratch ${scratch}`);

let app;
try {
  // ---- 1. silent install (no admin, nothing shown; /D must be the last argument)
  const t0 = Date.now();
  const inst = UNPACKED ? { code: 0 } : await run(installer, ["/S", `/D=${target}`]);
  if (!UNPACKED) console.log(`install took ${((Date.now() - t0) / 1000).toFixed(1)} s, exit ${inst.code}`);
  else console.log("--unpacked: no install; checking the build's own win-unpacked folder");
  const exe = join(target, "Subtitly.exe");
  if (!UNPACKED) check(inst.code === 0, "silent install exits 0");
  check(existsSync(exe), "Subtitly.exe was installed into the chosen folder");
  check(existsSync(join(target, "resources", "app.asar")), "app.asar is there");
  check(existsSync(join(target, "resources", "vlc", "subtitly.lua")) && existsSync(join(target, "resources", "vlc", "subtitly_intf.lua")), "VLC scripts ship with the app");
  check(existsSync(join(target, "resources", "extension", "manifest.json")), "the unpacked browser extension ships with the app");
  // there is no Firefox add-on (Firefox goes through the overlay like every browser): no Firefox build ships
  check(!existsSync(join(target, "resources", "extension-firefox")), "no Firefox build of the extension ships with the app");
  // ffmpeg + ffprobe: the one pinned LGPL build (scripts/fetch-ffmpeg.mjs), the same version for both, no GPL parts
  const { FFMPEG } = await import("./fetch-ffmpeg.mjs");
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const exe = join(target, "resources", "ffmpeg", "bin", `${tool}.exe`);
    const v = existsSync(exe) ? await run(exe, ["-hide_banner", "-version"]) : { code: -1, out: "" };
    check(v.code === 0 && v.out.includes(`${tool} version ${FFMPEG.version}`) && /--enable-version3/.test(v.out) && !/--enable-gpl|--enable-nonfree/.test(v.out), `${tool} ${FFMPEG.version} ships in resources/ffmpeg/bin, runs, and is the LGPL build`);
  }
  check(existsSync(join(target, "resources", "ffmpeg", "LICENSE.txt")) && existsSync(join(target, "resources", "ffmpeg", "BUILD.txt")), "FFmpeg's licence and build note ship next to it");
  check(!existsSync(join(target, "resources", "app.asar.unpacked")), "no older FFmpeg copies inside the app (nothing unpacked from app.asar)");
  // the media-session reader (the overlay reads players with it): built from source by this build (scripts/build-media-session.mjs),
  // never the development copy committed in native/media-session/bin; it starts, says hello and ends when its input closes
  const reader = join(target, "resources", "bin", "subtitly-media-session.exe");
  const readerBuilt = join(repo, "packages", "app", "bin", "subtitly-media-session.exe");
  const hashOf = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
  check(existsSync(reader), "subtitly-media-session.exe ships in resources/bin");
  if (existsSync(reader) && existsSync(readerBuilt)) check(hashOf(reader) === hashOf(readerBuilt), `the shipped reader is byte for byte the one this build compiled from native/media-session (sha256 ${hashOf(reader).slice(0, 16)}...)`);
  const committedReader = join(repo, "native", "media-session", "bin", "subtitly-media-session.exe");
  if (existsSync(reader) && existsSync(committedReader)) console.log(`  (the committed development copy is ${hashOf(committedReader) === hashOf(reader) ? "the same file" : "a different file: not the one that ships"})`);
  if (existsSync(reader)) {
    // only the first line is read and shown: the next ones would list what this PC is playing
    const rv = await Promise.race([run(reader, []), sleep(20_000).then(() => ({ code: "timeout", out: "" }))]);
    const hello = rv.out.split(/\r?\n/)[0] ?? "";
    check(/^\{"ev":"hello","v":1,"os":"\d+\.\d+\.\d+"\}$/.test(hello) && (rv.code === 0 || /"ev":"error"/.test(rv.out)), `the reader runs: ${hello || "(no output)"}, exit ${rv.code}`);
  }
  // yt-dlp for links: shipped, the very file the build checked against the release's SHA2-256SUMS, and it runs
  const ytdlp = join(target, "resources", "bin", "yt-dlp.exe");
  check(existsSync(ytdlp) && statSync(ytdlp).size > 10_000_000, "yt-dlp.exe ships in resources/bin");
  const built = join(repo, "packages", "app", "bin", "yt-dlp.exe");
  if (existsSync(ytdlp) && existsSync(built)) check(createHash("sha256").update(readFileSync(ytdlp)).digest("hex") === createHash("sha256").update(readFileSync(built)).digest("hex"), "the shipped yt-dlp.exe is byte for byte the checked download");
  const yv = await run(ytdlp, ["--version"]);
  check(yv.code === 0 && /^\d{4}\.\d{2}\.\d{2}/.test(yv.out.trim()), `the shipped yt-dlp runs (version ${yv.out.trim().split(/\s+/)[0]})`);
  // YouTube needs a JavaScript runtime and a person's PC has no Node: the app itself is one when started with ELECTRON_RUN_AS_NODE
  const nv = await run(exe, ["--version"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  check(nv.code === 0 && /^v(2\d|[3-9]\d)\./.test(nv.out.trim()), `the installed app works as a JavaScript runtime for yt-dlp (Node ${nv.out.trim()})`);
  if (!UNPACKED) check(existsSync(join(target, "Uninstall Subtitly.exe")), "an uninstaller was installed");
  // updates: the app's feed is the public repository's GitHub Releases; no publisherName, so an unsigned update is not refused
  const appUpdate = join(target, "resources", "app-update.yml");
  const feedText = existsSync(appUpdate) ? readFileSync(appUpdate, "utf8") : "";
  check(/provider:\s*github/.test(feedText) && /owner:\s*PreskoBB/.test(feedText) && /repo:\s*subtitly\b/.test(feedText) && /updaterCacheDirName:\s*subtitly-updater/.test(feedText), "resources/app-update.yml: GitHub Releases of PreskoBB/subtitly, cache folder subtitly-updater");
  check(!/publisherName/.test(feedText), "app-update.yml names no publisher (an unsigned update must not be refused by a signature check)");
  const appVersion = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
  const latest = join(dirname(installer), "latest.yml");
  const latestText = existsSync(latest) ? readFileSync(latest, "utf8") : "";
  check(new RegExp(`^version: ${appVersion.replace(/\./g, "\\.")}\\s*$`, "m").test(latestText) && /^path: Subtitly-Setup\.exe\s*$/m.test(latestText) && /sha512: /.test(latestText), `latest.yml next to the installer: version ${appVersion}, Subtitly-Setup.exe, its sha512`);
  check(existsSync(`${installer}.blockmap`), "the installer's blockmap is there (differential updates)");
  if (!UNPACKED) {
    const pv = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item '${exe}').VersionInfo.ProductVersion`])).out.trim();
    check(pv.startsWith(appVersion), `the installed program says it is ${appVersion} (${pv})`);
  }
  // the installer itself speaks English only, whatever Windows speaks: electron-builder keeps the NSIS script it generated next to the installer
  // (a multi-language installer has one  !insertmacro MUI_LANGUAGE "<name>"  line per language, 26 of them, Bulgarian among them)
  const nsisScript = existsSync(join(dirname(installer), "builder-debug.yml")) ? readFileSync(join(dirname(installer), "builder-debug.yml"), "utf8") : "";
  const nsisLanguages = [...nsisScript.matchAll(/MUI_LANGUAGE\s+"(\w+)"/g)].map((m) => m[1]);
  check(nsisLanguages.length === 1 && nsisLanguages[0] === "English", `the installer was built English-only (NSIS languages: ${nsisLanguages.join(", ") || "none found"})`);
  check(nsisScript.length > 1000 && !/Subtitler|Субтитрач/.test(nsisScript), "no translated or misspelled product name in the installer script");
  if (!UNPACKED) {
    check(existsSync(startMenu()), "a Start menu entry was created");
    check(/Subtitly/.test(await uninstallEntries()), "Windows lists it under installed apps (per-user entry)");
    check(!(await run("tasklist.exe", ["/FI", "IMAGENAME eq Subtitly.exe", "/NH"])).out.includes("Subtitly.exe"), "a silent install does not start the app by itself");
  }

  // ---- 2. start it hidden, sandboxed, and look at the wizard
  const home = join(scratch, "home");
  const vlcDir = join(scratch, "vlc");
  mkdirSync(vlcDir, { recursive: true });
  const rcLines = ["[lua]", "#lua-intf=dummy", "[core]", "#extraintf=", "#sub-language=", "[freetype]", "#freetype-rel-fontsize=16", ""];
  writeFileSync(join(vlcDir, "vlcrc"), rcLines.join("\n"));
  const port = await freePort();
  app = await _electron.launch({
    executablePath: exe,
    env: {
      ...process.env,
      SUBTITLY_TEST: "1",
      SUBTITLY_HOME: home,
      SUBTITLY_PORT: String(port),
      SUBTITLY_WORK_DIR: join(scratch, "work"),
      SUBTITLY_OUTPUT_DIR: join(scratch, "out"),
      SUBTITLY_TEST_REG_ROOT: SANDBOX_REG,
      SUBTITLY_TEST_VLC_DIR: vlcDir,
      SUBTITLY_TEST_NO_KEY: "1",
      SUBTITLY_NO_ONLINE_SEARCH: "1",
      // Windows speaks Bulgarian: the SUBTITLE language starts as Bulgarian but the app's own language stays English
      SUBTITLY_SYSTEM_LANG: "bg",
    },
    timeout: 90_000,
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1040, height: 900 });
  await page.waitForSelector(".wiz", { timeout: 60_000 });
  const shot = (name) => page.screenshot({ path: join(SHOTS, `installed-${name}.png`) });
  check(page.url() === `http://127.0.0.1:${port}/#/setup`, "the installed app opens the first-run wizard");
  const total = Number(/^Step 1 of (\d+)$/.exec(await page.locator(".wiz-count").innerText())?.[1] ?? 0);
  check(total >= 5 && total <= 8, `the wizard starts at step 1 (of ${total})`);
  check((await page.locator(".wiz-top .langbtn").innerText()) === "English", "the first screen has the language menu, in English by default although Windows is Bulgarian");
  check((await page.title()) === "Subtitly" && (await app.evaluate(() => globalThis.__subtitly.getWindow().getTitle())) === "Subtitly", "the window title is the constant name Subtitly");
  check((await app.evaluate(() => globalThis.__subtitly.getWindow().isVisible())) === false, "its window stayed hidden (test mode)");
  await page.waitForTimeout(500);
  await shot("wizard-1-welcome");
  await page.locator(".wiz-top .langbtn").click();
  const languageNames = await page.locator(".langlist .langopt").allInnerTexts();
  check(languageNames[0] === "English" && languageNames.length === 16 && ["Español", "Deutsch", "Български", "Қазақ тілі"].every((n) => languageNames.includes(n)), `the language menu lists English first, then fifteen others by their own names (${languageNames.length})`);
  await page.waitForTimeout(300);
  await shot("wizard-1-globe-menu");
  await page.keyboard.press("Escape");
  // walk every step as a newcomer would: no OpenRouter account (Skip for now), the defaults everywhere else
  const stepId = () => page.locator(".wiz-body").getAttribute("data-step");
  const advance = async (label) => {
    const before = await stepId();
    await page.locator(".wiz-foot-r").getByRole("button", { name: label, exact: true }).click();
    await page.waitForFunction((b) => document.querySelector(".wiz-body")?.getAttribute("data-step") !== b, before, { timeout: 30_000 });
    await page.waitForTimeout(400);
  };
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const id = await stepId();
    seen.push(id);
    await shot(`wizard-${seen.length}-${id}`);
    if (id === "language") check((await page.locator("#sublang").inputValue()) === "bg", "the language step asks to confirm the subtitle language, filled in from Windows (Bulgarian)");
    if (id === "connect") {
      // nobody needs an account to finish the setup: free subtitles work without one
      check((await page.locator(".wiz-foot-r").getByRole("button", { name: "Skip for now", exact: true }).count()) === 1, "the OpenRouter step can be skipped (Skip for now)");
      await advance("Skip for now");
      continue;
    }
    if (id === "use") {
      await advance("Next"); // switches on the ticked integrations: sandbox registry key and a scratch copy of VLC's folder
      check(existsSync(join(vlcDir, "lua", "extensions", "subtitly.lua")), "the integrations step copied the VLC menu script from the installed app's resources (into the scratch VLC folder)");
      check(/^sub-language=bg$/m.test(readFileSync(join(vlcDir, "vlcrc"), "utf8")), "VLC's sandbox settings now use the app's subtitle language");
      check(/--make-subtitles/.test(await reg("query", `${SANDBOX_REG}\\SystemFileAssociations\\.mp4\\shell\\Subtitly\\command`, "/ve")), "the right-click entry was written to the sandbox key");
      continue;
    }
    if (id === "done") break;
    const skip = page.locator(".wiz-foot-r").getByRole("button", { name: "Skip for now", exact: true });
    await advance((await skip.count()) ? "Skip for now" : "Next");
  }
  check(seen[0] === "welcome" && seen.at(-1) === "done" && seen.includes("connect") && seen.includes("use"), `the wizard walks through to the end (${seen.join(" > ")})`);
  // prices: the app came up without waiting for OpenRouter's price list (it reads its last list or the built-in table and
  // asks for a new one in the background), and Settings shows every model with a price
  {
    const tok = readFileSync(join(home, "token"), "utf8").trim();
    const models = await (await fetch(`http://127.0.0.1:${port}/api/models`, { headers: { "X-Subtitly-Token": tok } })).json();
    const scribe = models.transcription?.find((m) => m.id === "elevenlabs/scribe-v2");
    check(typeof scribe?.usdPer2hFilm === "number" && scribe.usdPer2hFilm >= 0.3 && scribe.usdPer2hFilm <= 2, `the price of listening is the real one: Scribe v2 about $${scribe?.usdPer2hFilm} per 2-hour film`);
    await fetch(`http://127.0.0.1:${port}/api/setup/done`, { method: "POST", headers: { "X-Subtitly-Token": tok, "Content-Type": "application/json" }, body: "{}" });
    await page.evaluate(() => {
      location.hash = "#/settings";
      location.reload();
    });
    await page.waitForSelector("text=ElevenLabs Scribe v2", { timeout: 30_000 });
    const text = await page.locator("main").innerText();
    check(/Scribe v2[\s\S]{0,160}€\s?\d/.test(text), "Settings shows the models with their prices");
  }
  // a link job in the installed app: yt-dlp, its JavaScript runtime and the engine together (only when a link is given)
  const link = process.env.SUBTITLY_VERIFY_LINK;
  if (link) {
    const lang = process.env.SUBTITLY_VERIFY_LINK_LANG ?? "en";
    const r = await app.evaluate(
      async (_electron, a) => {
        const jobs = globalThis.__subtitly.handle.jobs;
        const job = jobs.create({ url: a.link, lang: a.lang, source: "api" });
        const end = Date.now() + 240_000;
        while (Date.now() < end) {
          const j = jobs.get(job.id);
          if (j.state === "done" || j.state === "error" || j.state === "cancelled") return { state: j.state, route: j.route, error: j.error, output: j.output, title: j.input.title };
          await new Promise((res) => setTimeout(res, 1000));
        }
        return { state: "timeout" };
      },
      { link, lang },
    );
    console.log(`link job: ${JSON.stringify({ ...r, error: r.error?.code })}`);
    check(r.state === "done", `a link job in the installed app finishes (state ${r.state}${r.error ? `, ${r.error.code}` : ""})`);
    check(r.route === "existing", "it used the video's own subtitles (free: no model was called)");
    const outFile = r.output?.path;
    check(!!outFile && existsSync(outFile) && statSync(outFile).size > 500 && r.output.cues > 20, `the subtitle file was saved (${r.output?.cues ?? 0} cues)`);
  } else {
    console.log("link job: skipped (set SUBTITLY_VERIFY_LINK to a video link that has subtitles to include it)");
  }
  const token = readFileSync(join(home, "token"), "utf8").trim();
  const quit = await fetch(`http://127.0.0.1:${port}/api/quit`, { method: "POST", headers: { "X-Subtitly-Token": token, "Content-Type": "application/json" }, body: "{}" });
  check(quit.ok, "the app answers and quits on request");
  await Promise.race([new Promise((r) => app.process().once("exit", r)), sleep(20_000)]);
  app = undefined;
  await reg("delete", "HKCU\\Software\\SubtitlyTest", "/f");
  await sleep(1500);

  if (!UNPACKED) {
    // ---- 3. silent uninstall: run it in place (_?=) so we can wait for it, then remove the leftover stub ourselves
    const un = await run(join(target, "Uninstall Subtitly.exe"), ["/S", `_?=${target}`]);
    console.log(`uninstall exit ${un.code}`);
    check(un.code === 0, "silent uninstall exits 0");
    rmSync(join(target, "Uninstall Subtitly.exe"), { force: true });
    check(!existsSync(exe), "Subtitly.exe is gone");
    check(!existsSync(join(target, "resources")), "the program files are gone");
    check(!existsSync(startMenu()), "the Start menu entry is gone");
    check(!/Subtitly/.test(await uninstallEntries()), "the entry under installed apps is gone");
  }
} finally {
  await app?.close().catch(() => undefined);
  await reg("delete", "HKCU\\Software\\SubtitlyTest", "/f");
  rmSync(scratch, { recursive: true, force: true });
}

// ---- nothing outside the scratch folder changed
const after = await realState();
check(before.vlc === after.vlc, "the real VLC folder (%APPDATA%\\vlc) is byte-for-byte unchanged");
check(before.shellMp4 === after.shellMp4, "the real right-click registry keys are unchanged");
check(before.run === after.run, "the real Windows startup list is unchanged");
check(before.software === after.software, "no stray HKCU\\Software keys remain");
check(before.appdataSubtitly === after.appdataSubtitly, "no %APPDATA%\\Subtitly folder was created");
check(!existsSync(scratch), "the scratch folder was removed");

console.log(problems.length ? `\n${problems.length} FAILED:\n- ${problems.join("\n- ")}` : "\nALL INSTALLER CHECKS PASSED");
process.exit(problems.length ? 1 : 0);
