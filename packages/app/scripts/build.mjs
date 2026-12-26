// Bundles the app (Electron main + the helper + core) into dist/main.js and copies the window pages next to it.
//   node scripts/build.mjs        (run by `npm run build`, `npm start`, `npm run dist`)
import { build } from "esbuild";
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rawText } from "./raw-text.mjs";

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
  // "?raw" imports: a file as text (the page hook the overlay's page reader pushes into the page it opens)
  plugins: [rawText],
  banner: { js: "import { createRequire as __subtitlyCreateRequire } from 'node:module'; const require = __subtitlyCreateRequire(import.meta.url);" },
  logLevel: "info",
});

// the preload of the overlay's hidden page reader window: a file of its own (a sandboxed window loads its preload from
// disk), plain script format, nothing in it but Electron's own renderer module
await build({
  absWorkingDir: root,
  entryPoints: ["src/overlay/page-preload.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: "dist/page-preload.cjs",
  sourcemap: false,
  external: ["electron"],
  plugins: [rawText],
  logLevel: "info",
});

rmSync("ui", { recursive: true, force: true });
cpSync(join(root, "..", "helper", "ui"), "ui", { recursive: true });
if (!existsSync("build/icon.ico")) await import("./make-icons.mjs");
