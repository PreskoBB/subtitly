// Bundles the app (Electron main + the helper + core) into dist/main.js and copies the window pages next to it.
//   node scripts/build.mjs        (run by `npm run build`, `npm start`, `npm run dist`)
import { build } from "esbuild";
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

await build({
  // esbuild's service starts with the cwd of the import, before the chdir above: name the folder explicitly
  absWorkingDir: root,
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: "dist/main.js",
  sourcemap: true,
  // electron is the runtime itself; ffmpeg, ffprobe and yt-dlp are programs in resources/, found at run time
  external: ["electron"],
  banner: { js: "import { createRequire as __subtitlyCreateRequire } from 'node:module'; const require = __subtitlyCreateRequire(import.meta.url);" },
  logLevel: "info",
});

rmSync("ui", { recursive: true, force: true });
cpSync(join(root, "..", "helper", "ui"), "ui", { recursive: true });
if (!existsSync("build/icon.ico")) await import("./make-icons.mjs");
