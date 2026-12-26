// End-to-end update test of the Linux AppImage, the same way as Windows (update-e2e.mjs): version N runs from its
// AppImage, a local server plays GitHub Releases and offers N+1 (latest-linux.yml and the AppImage, one folder per
// version, byte ranges for the differential download), and the RUNNING app updates itself through electron-updater:
//   A. install on quit: N downloads N+1 in the background, the person quits, the AppImage file is replaced in place,
//      the next start of the same file runs N+1 on the same data (~/.config/Subtitly) and shows "Updated to vN+1" once;
//   B. "Restart to update": N again, the person clicks it, the app replaces its file and comes back on N+1 by itself.
// The feed is signed like a release, with a throwaway key made here (the app takes it only together with its own feed).
// Runs on a disposable machine only (GitHub Actions ubuntu runner, under xvfb-run, libfuse2 installed): it writes the
// current user's ~/.config/Subtitly and ~/Applications.
//   xvfb-run -a node scripts/update-e2e-linux.mjs <the AppImage of N> <folder with N+1: Subtitly-x86_64.AppImage, latest-linux.yml>
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { api, check, finish, freePort, ping, run, sleep, start, waitFor } from "./ci-lib.mjs";

if (process.platform !== "linux") throw new Error("update-e2e-linux: Linux only");
if (!(process.env.GITHUB_ACTIONS === "true" && process.env.CI === "true") && process.env.SUBTITLY_DISPOSABLE_MACHINE !== "1") {
  throw new Error("update-e2e-linux writes ~/.config/Subtitly and ~/Applications of the CURRENT user: it only runs on GitHub Actions (or with SUBTITLY_DISPOSABLE_MACHINE=1 on a throwaway VM)");
}
const [baseImage, nextDir] = process.argv.slice(2).map((p) => resolve(p));
if (!baseImage || !nextDir) throw new Error("usage: node scripts/update-e2e-linux.mjs <AppImage of N> <folder with N+1>");
const versionOf = (yml) => /^version:\s*(\S+)/m.exec(readFileSync(yml, "utf8"))?.[1];
const N = versionOf(join(dirname(baseImage), "latest-linux.yml"));
const N1 = versionOf(join(nextDir, "latest-linux.yml"));
console.log(`Linux update test: ${N} -> ${N1}`);

const IMAGE = "Subtitly-x86_64.AppImage";
const installed = join(homedir(), "Applications", IMAGE);
const home = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Subtitly");
const sha512 = (f) => createHash("sha512").update(readFileSync(f)).digest("base64");
const nextHash = sha512(join(nextDir, IMAGE));

// ---- the next version's feed, signed with a throwaway key (tools/sign-release.mjs signs a real release the same way)
const { privateKey } = generateKeyPairSync("ed25519");
const testPub = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
writeFileSync(join(nextDir, "latest-linux.yml.sig"), `${sign(null, readFileSync(join(nextDir, "latest-linux.yml")), privateKey).toString("base64")}\n`);

// ---- a stand-in for GitHub Releases: /v<N+1>/<file>, with byte ranges
const served = [];
const server = createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const m = /^\/v([^/]+)\/([^/]+)$/.exec(url);
  const file = m && m[1] === N1 ? join(nextDir, m[2]) : undefined;
  if (!file || !existsSync(file)) {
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

/** "Installs" N: the AppImage in ~/Applications, executable (what a person does after the download). */
function putBase() {
  mkdirSync(dirname(installed), { recursive: true });
  rmSync(installed, { force: true });
  copyFileSync(baseImage, installed);
  chmodSync(installed, 0o755);
}

async function startApp(port, label) {
  const p = start(installed, [], appEnv(port), label);
  await waitFor(`${label}: the app's server`, () => ping(port), 120_000);
  return p;
}

const waitReady = (call, label) =>
  waitFor(
    `${label}: the update to be downloaded`,
    async () => {
      const u = await call("/api/updates");
      if (u.state === "error") throw new Error(`updater error: ${u.error}`);
      return u.state === "ready" ? u : undefined;
    },
    300_000,
    1000,
  );

rmSync(home, { recursive: true, force: true });
rmSync(join(homedir(), ".cache", "subtitly-updater"), { recursive: true, force: true });

let app;
try {
  // ================= A. install on quit
  putBase();
  let port = await freePort();
  app = await startApp(port, "A");
  let call = api(port, home);
  const v1 = await waitFor("A: the version", async () => (await ping(port))?.version, 30_000, 500).catch(() => undefined);
  check(v1 === N, `the AppImage of ${N} runs from ${installed}`);
  await call("/api/settings", "PUT", { subtitleLang: "pt", tvFontScale: 1.5 });
  await call("/api/setup/done", "POST", {});
  const u0 = await call("/api/updates");
  check(u0.supported === true && u0.current === N, `Settings > Updates: supported in the AppImage, version ${u0.current}`);
  const ready = await waitReady(call, "A");
  check(ready.version === N1, `the app found and downloaded ${ready.version} in the background (feed signed, checked)`);
  const imgBytes = served.filter((s) => s.url === `/v${N1}/${IMAGE}`).reduce((a, s) => a + s.bytes, 0);
  const full = statSync(join(nextDir, IMAGE)).size;
  console.log(`downloaded ${(imgBytes / 1e6).toFixed(1)} MB of the ${(full / 1e6).toFixed(1)} MB AppImage (requests: ${served.filter((s) => s.url.endsWith(".AppImage")).length})`);
  check(imgBytes > 0, "the new AppImage was fetched from the feed");
  await call("/api/quit", "POST", {});
  await waitFor("A: the app to quit (and replace its AppImage)", () => app.exitCode !== null || app.signalCode !== null, 120_000);
  await sleep(1500);
  check(existsSync(installed) && sha512(installed) === nextHash, `after the quit, ${installed} is the ${N1} AppImage (same sha512 as the feed's)`);
  check((statSync(installed).mode & 0o111) !== 0, "and it is still executable");
  port = await freePort();
  app = await startApp(port, "A2");
  call = api(port, home);
  // asked again until it answers (a ping can miss its 3 s while the app is still busy starting)
  const v2 = await waitFor("A2: the version", async () => (await ping(port))?.version, 30_000, 500).catch(() => undefined);
  check(v2 === N1, `the next start of the same file runs ${N1} (it says ${v2})`);
  const s1 = await call("/api/settings");
  check(s1.subtitleLang === "pt" && s1.tvFontScale === 1.5 && s1.setupDone === true, "the person's settings are kept through the update (~/.config/Subtitly)");
  const u1 = await call("/api/updates");
  check(u1.justUpdated?.from === N && u1.justUpdated?.to === N1, `the one-time note says "Updated to version ${N1}" (from ${u1.justUpdated?.from})`);
  await call("/api/quit", "POST", {});
  await waitFor("A2: the app to quit", () => app.exitCode !== null || app.signalCode !== null, 60_000);
  await sleep(1500);

  // ================= B. "Restart to update": N again in the same place, the same update, the app comes back by itself
  putBase();
  port = await freePort();
  app = await startApp(port, "B");
  call = api(port, home);
  const readyB = await waitReady(call, "B");
  check(readyB.version === N1, `B: ${N1} is ready again`);
  const t0 = Date.now();
  await call("/api/updates/install", "POST", {});
  await waitFor("B: the old app to stop", () => app.exitCode !== null || app.signalCode !== null, 120_000);
  // the new AppImage is started by the updater with the same environment (the same port)
  const back = await waitFor("B: the app to come back", async () => ((await ping(port))?.version === N1 ? await ping(port) : undefined), 180_000, 1000);
  console.log(`B: back on ${back.version} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check(back.version === N1, `"Restart to update" brought the app back on ${N1} by itself`);
  check(sha512(installed) === nextHash, "B: the AppImage in ~/Applications is the new one");
  call = api(port, home);
  check((await call("/api/settings")).subtitleLang === "pt", "B: the settings are kept");
  await call("/api/quit", "POST", {});
  await sleep(3000);
} finally {
  server.close();
  if (app && app.exitCode === null) app.kill();
  // the AppImage that came back is not our child: end any Subtitly still running from ~/Applications
  await run("pkill", ["-f", installed]);
}
finish("LINUX UPDATE");
