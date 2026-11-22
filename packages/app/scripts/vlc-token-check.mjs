// A real, headless VLC check that the VLC side keeps working when the app's token changes (a new one at every start):
// VLC 3 runs a small interface script that loads the installed subtitly_shared.lua and calls the app's API; between its
// two calls the app is stopped and started again (new token, same port). Both calls must be answered 200.
// Everything is isolated: its own data folder and VLC profile under the system temp folder, VLC with no window and no
// sound (-I dummy, --vout/--aout dummy). The owner's %APPDATA%\vlc is never read or written.
//   node packages/app/scripts/vlc-token-check.mjs      (needs VLC 3 in C:\Program Files\VideoLAN\VLC, Windows only)
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const VLC = "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe";
if (process.platform !== "win32" || !existsSync(VLC)) throw new Error("needs Windows and VLC 3 in C:\\Program Files\\VideoLAN\\VLC");
const { startHelper } = await import(pathToFileURL(join(repo, "packages", "helper", "dist", "index.js")).href);

const root = join(tmpdir(), `subtitly-vlc-token-${process.pid}`);
const home = join(root, "home");
// a whole user profile of its own, the way Windows lays it out (VLC looks for its folder there)
const profile = join(root, "profile");
const appdata = join(profile, "AppData", "Roaming");
const flag = join(root, "restarted.flag");
// the script writes what it got here (VLC's own log is only written out when VLC ends)
const result = join(root, "result.txt");
rmSync(root, { recursive: true, force: true });
mkdirSync(join(home, "vlc"), { recursive: true });
mkdirSync(join(appdata, "vlc", "lua", "intf"), { recursive: true });
copyFileSync(join(repo, "packages", "vlc", "subtitly_shared.lua"), join(home, "vlc", "subtitly_shared.lua"));
const port = await new Promise((r) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => r(p));
  });
});
const env = { ...process.env, SUBTITLY_HOME: home, SUBTITLY_PORT: String(port), APPDATA: appdata };
/** A Windows path as a Lua string literal (backslashes doubled). */
const luaPath = (p) => JSON.stringify(p);
const script = [
  `local S = dofile(os.getenv("SUBTITLY_HOME") .. ${luaPath("\\vlc\\subtitly_shared.lua")})`,
  "local function wait_s(n) vlc.misc.mwait(vlc.misc.mdate() + n * 1000000) end",
  'local function exists(p) local f = io.open(p, "r") if f then f:close() return true end return false end',
  `local function note(line) local f = io.open(${luaPath(result)}, "a") f:write(line, string.char(10)) f:close() end`,
  'local ok, a = pcall(S.http, "GET", "/api/jobs")',
  'note("TOKENCHECK first " .. tostring(a))',
  "local t0 = os.time()",
  `while not exists(${luaPath(flag)}) and os.time() - t0 < 60 do wait_s(0.5) end`,
  'local ok2, b = pcall(S.http, "GET", "/api/jobs")',
  'note("TOKENCHECK second " .. tostring(b))',
  "vlc.misc.quit()",
].join("\n");
writeFileSync(join(appdata, "vlc", "lua", "intf", "subtitly_tokencheck.lua"), `${script}\n`);
// VLC finds its user folder (and the script in lua/intf) next to the configuration file it is given
writeFileSync(join(appdata, "vlc", "vlcrc"), "");

const start = () =>
  startHelper({ env, launch: { file: "C:\\Apps\\Subtitly\\Subtitly.exe", args: [] }, keyLoad: { searchFrom: [], env: {} }, refreshIntegrations: false, browsers: async () => [] });

let helper = await start();
const token1 = readFileSync(join(home, "token"), "utf8").trim();
const vlc = spawn(VLC, ["-I", "dummy", "--dummy-quiet", "--vout=dummy", "--aout=dummy", "--no-audio", "--no-video", "--no-media-library", `--config=${join(appdata, "vlc", "vlcrc")}`, "--extraintf=luaintf", "--lua-intf=subtitly_tokencheck", "--file-logging", `--logfile=${join(root, "vlc.log")}`, "-vv"], {
  env: { ...env, USERPROFILE: profile, LOCALAPPDATA: join(profile, "AppData", "Local") },
  windowsHide: true,
  stdio: "ignore",
});
const seen = (re) => existsSync(result) && re.test(readFileSync(result, "utf8"));
const until = async (re, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !seen(re)) await new Promise((r) => setTimeout(r, 300));
  return seen(re);
};
let ok = false;
try {
  const first = await until(/TOKENCHECK first \S+/, 30_000);
  await helper.stop();
  helper = await start();
  const token2 = readFileSync(join(home, "token"), "utf8").trim();
  writeFileSync(flag, "1");
  const second = await until(/TOKENCHECK second \S+/, 30_000);
  const text = existsSync(result) ? readFileSync(result, "utf8") : "";
  const a = /TOKENCHECK first (\S+)/.exec(text)?.[1];
  const b = /TOKENCHECK second (\S+)/.exec(text)?.[1];
  console.log(`token changed on restart: ${token1 !== token2}`);
  console.log(`VLC call before the restart: ${first ? a : "none"}; after it: ${second ? b : "none"}`);
  ok = token1 !== token2 && a === "200" && b === "200";
} finally {
  vlc.kill();
  await helper.stop().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 500));
  if (ok) rmSync(root, { recursive: true, force: true });
  else console.log(`kept for a look: ${root}`);
}
console.log(ok ? "VLC TOKEN CHECK PASSED" : "VLC TOKEN CHECK FAILED");
process.exit(ok ? 0 : 1);
