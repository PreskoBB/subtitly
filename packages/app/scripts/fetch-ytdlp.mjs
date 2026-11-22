// Downloads the official yt-dlp release into packages/app/bin (which the installer ships as resources/bin) and checks
// it twice: the release's SHA2-256SUMS must carry a valid signature by yt-dlp's own key (pinned in
// packages/helper/src/ytdlp-signature.ts, the same check the app's self-update makes), and the file must match the
// SHA-256 in that list. Anything else deletes the download and stops the build: a tampered or truncated file, or a list
// that someone other than yt-dlp could have written, never reaches an installer.
//   node scripts/fetch-ytdlp.mjs [--platform win32|linux] [--version 2026.10.01]
// Source: https://github.com/yt-dlp/yt-dlp/releases (the latest release, or the version given).
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const BIN_DIR = join(here, "..", "bin");

/** Release asset name -> the file name the app looks for (main.ts: resources/bin/yt-dlp[.exe]). */
export const ASSETS = {
  win32: { asset: "yt-dlp.exe", out: "yt-dlp.exe" },
  linux: { asset: "yt-dlp_linux", out: "yt-dlp" },
};

export const releaseBase = (version) =>
  version ? `https://github.com/yt-dlp/yt-dlp/releases/download/${version}` : "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

/** "<64 hex>  <file name>" lines (sha256sum format, a leading * on the name for binary mode is allowed) -> Map(name -> hash). */
export function parseSums(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line);
    if (m) out.set(m[2], m[1].toLowerCase());
  }
  return out;
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

async function get(url) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res;
}

/**
 * Fetch and verify. Returns { file, sha256, bytes, downloaded }. Skips the download when the file already there
 * matches the release's checksum. Throws (after removing the file) when the checksum does not match.
 */
/** yt-dlp's signature check, from the helper's build (the same code and pinned key the app uses). */
async function defaultVerifySums(sums, sig) {
  const { verifyYtdlpSums } = await import(new URL("../../helper/dist/ytdlp-signature.js", import.meta.url).href);
  return verifyYtdlpSums(sums, sig);
}

export async function fetchYtdlp({ platform = process.platform, version, dir = BIN_DIR, log = console.log, verifySums = defaultVerifySums } = {}) {
  const spec = ASSETS[platform];
  if (!spec) throw new Error(`no yt-dlp build for ${platform} (win32 and linux are bundled)`);
  const base = releaseBase(version);
  const sumsBytes = new Uint8Array(await (await get(`${base}/SHA2-256SUMS`)).arrayBuffer());
  const sigRes = await fetch(`${base}/SHA2-256SUMS.sig`, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
  const sig = sigRes.ok ? new Uint8Array(await sigRes.arrayBuffer()) : new Uint8Array();
  if (!(await verifySums(sumsBytes, sig))) throw new Error(`yt-dlp: ${base}/SHA2-256SUMS is ${sig.length ? "not signed by yt-dlp's release key" : "not signed (no SHA2-256SUMS.sig)"}: refusing it`);
  log(`yt-dlp: SHA2-256SUMS is signed by yt-dlp's release key`);
  const sums = parseSums(Buffer.from(sumsBytes).toString("utf8"));
  const expected = sums.get(spec.asset);
  if (!expected) throw new Error(`${base}/SHA2-256SUMS has no entry for ${spec.asset}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, spec.out);
  if (existsSync(file) && (await sha256File(file)) === expected) {
    log(`yt-dlp: ${spec.out} is already the release's file (sha256 ${expected.slice(0, 16)}...)`);
    return { file, sha256: expected, bytes: statSync(file).size, downloaded: false };
  }
  const tmp = `${file}.download`;
  log(`yt-dlp: downloading ${base}/${spec.asset}`);
  const res = await get(`${base}/${spec.asset}`);
  writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  const got = await sha256File(tmp);
  if (got !== expected) {
    rmSync(tmp, { force: true });
    throw new Error(`yt-dlp checksum mismatch for ${spec.asset}: the release says ${expected}, the download is ${got}`);
  }
  rmSync(file, { force: true });
  renameSync(tmp, file);
  if (platform !== "win32") chmodSync(file, 0o755);
  const bytes = statSync(file).size;
  log(`yt-dlp: ${spec.out} verified against the release's SHA2-256SUMS (sha256 ${got}, ${(bytes / 1e6).toFixed(1)} MB)`);
  return { file, sha256: got, bytes, downloaded: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  fetchYtdlp({ platform: arg("--platform") ?? process.platform, version: arg("--version") }).catch((e) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  });
}
