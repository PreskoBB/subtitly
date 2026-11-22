// Linux release check (the release workflow's linux job): the AppImage carries the update feed, yt-dlp and a working
// JavaScript runtime for yt-dlp; latest-linux.yml names the version-less AppImage (stable download link, in-place
// update); and yt-dlp's self-update works on Linux against the real yt-dlp releases (an older copy plays the shipped one).
//   node scripts/check-appimage.mjs dist-release/Subtitly-x86_64.AppImage
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./ci-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const image = resolve(process.argv[2] ?? join(here, "..", "..", "..", "dist-release", "Subtitly-x86_64.AppImage"));
if (process.platform !== "linux") throw new Error("Linux only");
const version = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
const work = mkdtempSync(join(tmpdir(), "subtitly-appimage-"));
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

try {
  check(existsSync(image) && statSync(image).size > 50e6, `the AppImage is there (${(statSync(image).size / 1e6).toFixed(1)} MB)`);
  check(basename(image) === "Subtitly-x86_64.AppImage", "its name has no version (the stable .../releases/latest/download/Subtitly-x86_64.AppImage link)");
  const feed = readFileSync(join(dirname(image), "latest-linux.yml"), "utf8");
  check(new RegExp(`^version: ${version.replace(/\./g, "\\.")}$`, "m").test(feed) && /url: Subtitly-x86_64\.AppImage/.test(feed) && /sha512: /.test(feed), `latest-linux.yml: version ${version}, the version-less AppImage, its sha512`);

  chmodSync(image, 0o755);
  const x = sh(image, ["--appimage-extract"], { cwd: work });
  const root = join(work, "squashfs-root");
  check(x.status === 0 && existsSync(root), "the AppImage extracts");
  const upd = readFileSync(join(root, "resources", "app-update.yml"), "utf8");
  check(/provider: github/.test(upd) && /owner: PreskoBB/.test(upd) && /repo: subtitly/.test(upd), "the app's update feed is GitHub Releases of PreskoBB/subtitly");
  const ytdlp = join(root, "resources", "bin", "yt-dlp");
  const yv = sh(ytdlp, ["--version"]);
  check(yv.status === 0 && /^\d{4}\.\d\d\.\d\d/.test(yv.stdout.trim()), `the shipped yt-dlp runs (${yv.stdout.trim()})`);
  const nv = sh(join(root, "subtitly"), ["--version"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  check(nv.status === 0 && /^v\d+\./.test(nv.stdout.trim()), `the app works as yt-dlp's JavaScript runtime (Node ${nv.stdout.trim()})`);
  check(existsSync(join(root, "resources", "extension", "manifest.json")), "the browser extension ships with it");
  // ffmpeg + ffprobe: the pinned LGPL build; their libraries in resources/ffmpeg/lib are found through the RUNPATH
  const { FFMPEG } = await import("./fetch-ffmpeg.mjs");
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const r = sh(join(root, "resources", "ffmpeg", "bin", tool), ["-hide_banner", "-version"]);
    const out = `${r.stdout}${r.stderr}`;
    check(r.status === 0 && out.includes(`${tool} version ${FFMPEG.version}`) && !/--enable-gpl/.test(out), `${tool} ${FFMPEG.version} runs from the AppImage with its own libraries (LGPL build)${r.status === 0 ? "" : `: ${out.trim().split("\n")[0]}`}`);
  }
  const enc = sh(join(root, "resources", "ffmpeg", "bin", "ffmpeg"), ["-hide_banner", "-encoders"]);
  check(/libopus/.test(enc.stdout), "it can encode Opus (the audio the speech recognition gets)");

  // yt-dlp keeps itself current on Linux too: the app's own updater, an older release as the shipped copy
  const { YtdlpUpdater } = await import(new URL("../../helper/dist/ytdlp.js", import.meta.url).href);
  const { fetchYtdlp } = await import("./fetch-ytdlp.mjs");
  const gh = { "User-Agent": "subtitly-ci", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const rel = await (await fetch("https://api.github.com/repos/yt-dlp/yt-dlp/releases?per_page=3", { headers: gh })).json();
  const [newest, older] = [rel[0]?.tag_name, rel[1]?.tag_name];
  const shippedDir = join(work, "shipped");
  await fetchYtdlp({ platform: "linux", version: older, dir: shippedDir, log: () => undefined });
  const u = new YtdlpUpdater({ dir: join(work, "copies"), bundled: join(shippedDir, "yt-dlp"), platform: "linux", log: (l) => console.log(`  ${l}`) });
  await u.load();
  const result = await u.check(true);
  const best = u.best();
  const bv = sh(best, ["--version"]).stdout.trim();
  check(result === "updated" && bv === newest, `yt-dlp updated itself from ${older} to ${bv} (newest ${newest}), checked against SHA2-256SUMS`);
  check((statSync(best).mode & 0o111) !== 0, "the fetched copy is executable");
} finally {
  rmSync(work, { recursive: true, force: true });
}
finish("APPIMAGE");
