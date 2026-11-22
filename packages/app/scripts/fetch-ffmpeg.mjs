// FFmpeg for the app: one pinned LGPL build of ffmpeg + ffprobe (the same version for Windows x64 and Linux x64), checked
// against the SHA-256 written below, unpacked into packages/app/bin/ffmpeg/<platform>/{bin,lib} (the installers ship it
// as resources/ffmpeg). Nothing else is ever run: a download that does not match is deleted and the build stops.
//   node scripts/fetch-ffmpeg.mjs [--platform win32|linux]
// Where the archives come from, in this order (each one checked against the same SHA-256):
//   1. SUBTITLY_DEPS_DIR (a folder that already holds the files);
//   2. the release "deps-ffmpeg-<version>" of SUBTITLY_DEPS_REPO / GITHUB_REPOSITORY / PreskoBB/subtitly (with `gh` when it is
//      signed in: works for a private repository too; else the public download link);
//   3. the original BtbN/FFmpeg-Builds release (autobuilds are deleted after a while, hence the copy in 2).
// The same release holds the exact FFmpeg source tree and the build info; every Subtitly release attaches both.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const FFMPEG_DIR = join(here, "..", "bin", "ffmpeg");

export const FFMPEG = {
  version: "n8.1.3-39-g660b5aa7db",
  tag: "deps-ffmpeg-8.1.3",
  upstream: "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-20-12-40",
  archives: {
    win32: { name: "ffmpeg-n8.1.3-39-g660b5aa7db-win64-lgpl-shared-8.1.zip", sha256: "bf6109642e7da71905cadcb0b8dbab8c2a0a72f8a1a4c88c2dbcda771aa358cd" },
    linux: { name: "ffmpeg-n8.1.3-39-g660b5aa7db-linux64-lgpl-shared-8.1.tar.xz", sha256: "5955317d0e4d843d533a79e4cc4b0388d5cfa6b9b893ae6b7c74ee0058dbc0f7" },
  },
  // attached to every release (the GPL/LGPL source obligations without anyone having to ask)
  source: { name: "ffmpeg-source-n8.1.3-39-g660b5aa7db.tar.gz", sha256: "dc3ae92ca2514a0c26dbc2dc5aa28ed1cc39b3d0645ac9c828035f4cb3e96eb7" },
  info: { name: "ffmpeg-build-info.txt", sha256: "4237eb09647e8c8d33a00a38d03f9c020315a966e37f36cd17cc8e7ba4b835fb" },
};

export const sha256File = (path) =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

const repos = () => [...new Set([process.env.SUBTITLY_DEPS_REPO, process.env.GITHUB_REPOSITORY, "PreskoBB/subtitly"].filter(Boolean))];

/** The shipped programs when they have been fetched (no network): for tests that check "the ffmpeg the app ships". */
export function bundledFfmpeg(platform = process.platform, dir = FFMPEG_DIR) {
  const exe = (n) => join(dir, platform, "bin", platform === "win32" ? `${n}.exe` : n);
  return existsSync(exe("ffmpeg")) && existsSync(exe("ffprobe")) ? { ffmpeg: exe("ffmpeg"), ffprobe: exe("ffprobe"), version: FFMPEG.version } : undefined;
}

/** One pinned file into `dir` (kept there as a cache), or an error naming every place that was tried. */
export async function fetchPinned(file, dir, log = console.log) {
  mkdirSync(dir, { recursive: true });
  const out = join(dir, file.name);
  if (existsSync(out) && (await sha256File(out)) === file.sha256) return out;
  const tried = [];
  const accept = async (tmp, from) => {
    const got = existsSync(tmp) ? await sha256File(tmp) : "";
    if (got === file.sha256) {
      renameSync(tmp, out);
      log(`ffmpeg: ${file.name} from ${from} (sha256 ${got.slice(0, 16)}... checked)`);
      return true;
    }
    if (got) tried.push(`${from}: checksum ${got.slice(0, 12)} is not the pinned ${file.sha256.slice(0, 12)}`);
    rmSync(tmp, { force: true });
    return false;
  };
  const tmp = `${out}.download`;
  if (process.env.SUBTITLY_DEPS_DIR && existsSync(join(process.env.SUBTITLY_DEPS_DIR, file.name))) {
    copyFileSync(join(process.env.SUBTITLY_DEPS_DIR, file.name), tmp);
    if (await accept(tmp, "SUBTITLY_DEPS_DIR")) return out;
  }
  for (const repo of repos()) {
    const gh = spawnSync("gh", ["release", "download", FFMPEG.tag, "--repo", repo, "--pattern", file.name, "--output", tmp, "--clobber"], { encoding: "utf8", windowsHide: true, shell: false });
    if (gh.status === 0 && (await accept(tmp, `${repo} release ${FFMPEG.tag} (gh)`))) return out;
    if (gh.status !== 0) tried.push(`${repo} (gh): ${(gh.stderr || String(gh.error ?? "")).trim().split("\n")[0]}`);
    const url = `https://github.com/${repo}/releases/download/${FFMPEG.tag}/${file.name}`;
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(600_000) });
      if (res.ok) {
        writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
        if (await accept(tmp, url)) return out;
      } else tried.push(`${url}: HTTP ${res.status}`);
    } catch (e) {
      tried.push(`${url}: ${e.message}`);
    }
  }
  if (!file.name.startsWith("ffmpeg-source") && !file.name.endsWith(".txt")) {
    const url = `${FFMPEG.upstream}/${file.name}`;
    try {
      const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(600_000) });
      if (res.ok) {
        writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
        if (await accept(tmp, url)) return out;
      } else tried.push(`${url}: HTTP ${res.status}`);
    } catch (e) {
      tried.push(`${url}: ${e.message}`);
    }
  }
  throw new Error(`could not get ${file.name} with the pinned SHA-256:\n  ${tried.join("\n  ")}`);
}

/** Unpack an archive with the system's tar (Windows: its own bsdtar, which reads zip; Linux: GNU tar). */
function unpack(archive, into) {
  mkdirSync(into, { recursive: true });
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const r = spawnSync(tar, ["-xf", archive, "-C", into], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`unpacking ${archive} failed: ${r.stderr || r.error}`);
}

/** Fetch, check and unpack the build for one platform. Returns { dir, ffmpeg, ffprobe, version, fetched }. */
export async function fetchFfmpeg({ platform = process.platform, dir = FFMPEG_DIR, log = console.log } = {}) {
  const spec = FFMPEG.archives[platform];
  if (!spec) throw new Error(`no FFmpeg build for ${platform} (win32 and linux are shipped)`);
  const target = join(dir, platform);
  const exe = (n) => join(target, "bin", platform === "win32" ? `${n}.exe` : n);
  const marker = join(target, "BUILD.txt");
  if (existsSync(marker) && readFileSync(marker, "utf8").includes(spec.sha256) && existsSync(exe("ffmpeg")) && existsSync(exe("ffprobe"))) {
    return { dir: target, ffmpeg: exe("ffmpeg"), ffprobe: exe("ffprobe"), version: FFMPEG.version, fetched: false };
  }
  const archive = await fetchPinned(spec, join(dir, ".cache"), log);
  const scratch = join(dir, `.unpack-${platform}`);
  rmSync(scratch, { recursive: true, force: true });
  unpack(archive, scratch);
  const root = join(scratch, readdirSync(scratch).find((n) => n.startsWith("ffmpeg-")) ?? "");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, "bin"), { recursive: true });
  // the two programs, without ffplay; Windows: the FFmpeg DLLs sit next to them
  for (const name of readdirSync(join(root, "bin"))) {
    if (/^ffplay/i.test(name)) continue;
    if (/^(ffmpeg|ffprobe)(\.exe)?$/i.test(name) || /\.dll$/i.test(name)) copyFileSync(join(root, "bin", name), join(target, "bin", name));
  }
  // Linux: the libraries the programs load through their RUNPATH ($ORIGIN/../lib), one real file per SONAME
  if (platform !== "win32") {
    mkdirSync(join(target, "lib"), { recursive: true });
    for (const name of readdirSync(join(root, "lib"))) {
      const m = /^(lib\w+\.so\.\d+)(\.\d+)*$/.exec(name);
      if (!m) continue;
      const soname = m[1];
      if (existsSync(join(target, "lib", soname))) continue;
      const src = join(root, "lib", name);
      copyFileSync(lstatSync(src).isSymbolicLink() ? realpathSync(src) : src, join(target, "lib", soname));
    }
    for (const n of ["ffmpeg", "ffprobe"]) chmodSync(exe(n), 0o755);
  }
  copyFileSync(join(root, "LICENSE.txt"), join(target, "LICENSE.txt"));
  writeFileSync(
    marker,
    `FFmpeg ${FFMPEG.version}, LGPL-3.0-or-later build by BtbN/FFmpeg-Builds (${spec.name}, sha256 ${spec.sha256}).\nSource and build info: the release assets ${FFMPEG.source.name} and ${FFMPEG.info.name} of every Subtitly release.\n`,
    "utf8",
  );
  rmSync(scratch, { recursive: true, force: true });
  log(`ffmpeg: ${FFMPEG.version} for ${platform} in ${target}`);
  return { dir: target, ffmpeg: exe("ffmpeg"), ffprobe: exe("ffprobe"), version: FFMPEG.version, fetched: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  const which = process.argv.includes("--source") ? "source" : undefined;
  const run = which
    ? Promise.all([fetchPinned(FFMPEG.source, arg("--out") ?? join(FFMPEG_DIR, ".cache")), fetchPinned(FFMPEG.info, arg("--out") ?? join(FFMPEG_DIR, ".cache"))])
    : fetchFfmpeg({ platform: arg("--platform") ?? process.platform });
  run.catch((e) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  });
}
