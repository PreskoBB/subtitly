// Builds the media-session reader (native/media-session: subtitly-media-session.exe, what the overlay reads players
// with) FROM SOURCE for the Windows installer, and puts it in packages/app/bin, where electron-builder takes it from
// (resources/bin in the install). The copy committed in native/media-session/bin is for development only and never
// ships. Needs Visual Studio's C++ tools and a Windows SDK (the GitHub Windows runner has both); not used on Linux.
//   node scripts/build-media-session.mjs          (prints the SHA-256 of what it built; writes <exe>.sha256 next to it)
import { spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const READER = "subtitly-media-session.exe";
const native = join(here, "..", "..", "..", "native", "media-session");
export const BUILT = join(here, "..", "bin", READER);

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });

export async function buildMediaSession(log = console.log) {
  if (process.platform !== "win32") return undefined;
  // a clean folder of its own with the source and the build script: the build never touches (or picks up) the
  // development copy in native/media-session/bin
  const work = join(here, "..", "bin", ".media-session-build");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  for (const f of ["build.cmd", "media-session.cpp"]) copyFileSync(join(native, f), join(work, f));
  // the C++ tools: vswhere names the newest Visual Studio that has them (build.cmd falls back to the usual folders)
  const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const vs = existsSync(vswhere)
    ? spawnSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], { encoding: "utf8", windowsHide: true }).stdout.trim().split(/\r?\n/)[0]
    : "";
  const vcvars = vs ? join(vs, "VC", "Auxiliary", "Build", "vcvars64.bat") : "";
  const env = { ...process.env, ...(vcvars && existsSync(vcvars) ? { VCVARS64: vcvars } : {}) };
  const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `"${join(work, "build.cmd")}"`], { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true, env });
  const out = join(work, "bin", READER);
  if (r.status !== 0 || !existsSync(out)) throw new Error(`native/media-session/build.cmd failed (${r.status}):\n${`${r.stdout}${r.stderr}`.trim().slice(-2000)}`);
  for (const l of `${r.stdout}`.split(/\r?\n/).filter(Boolean)) log(`  ${l}`);
  mkdirSync(dirname(BUILT), { recursive: true });
  copyFileSync(out, BUILT);
  const hash = await sha256(BUILT);
  writeFileSync(`${BUILT}.sha256`, `${hash}  ${READER}\n`);
  rmSync(work, { recursive: true, force: true });
  log(`media-session reader built from source: ${BUILT} (${(statSync(BUILT).size / 1024).toFixed(0)} KB, sha256 ${hash})`);
  return { file: BUILT, sha256: hash };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildMediaSession().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
