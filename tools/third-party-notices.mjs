// Writes THIRD-PARTY-NOTICES.md from what actually ships:
//   - the npm packages esbuild puts into the app's bundle (dist/main.js), read from an esbuild metafile of the same build;
//   - the npm packages electron-builder copies into the app (the app's production dependencies);
//   - the binaries that ship next to them: Electron and Chromium, FFmpeg's ffmpeg and ffprobe, yt-dlp.
// For each npm package: name, version, licence, home page and the licence text from the package itself.
//   node tools/third-party-notices.mjs            (needs `npm ci`; rerun after a dependency changes and commit the result)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(repo, "packages", "app");
const { build } = await import(pathToFileURL(join(repo, "node_modules", "esbuild", "lib", "main.js")).href);

// 1. what the bundle contains (the same entry and externals as packages/app/scripts/build.mjs, output thrown away)
const meta = await build({
  absWorkingDir: app,
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  write: false,
  outfile: "notices-check.js",
  external: ["electron"],
  metafile: true,
  logLevel: "error",
});
const dirs = new Map();
const remember = (name, dir, how) => {
  if (!dirs.has(name)) dirs.set(name, { dir, how: new Set() });
  dirs.get(name).how.add(how);
};
for (const input of Object.keys(meta.metafile.inputs)) {
  const p = input.replace(/\\/g, "/");
  const m = /^(.*node_modules\/((@[^/]+\/)?[^/]+))\//.exec(p);
  if (m) {
    const dir = join(app, m[1]);
    remember(`${m[2]}@${JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version}`, dir, "bundled into the app (dist/main.js)");
  }
}

// packages whose code another package's own build already contains (no separate file in the bundle to find):
// psl's dist/psl.mjs carries punycode.js inside it
const INLINED = { psl: ["punycode"] };
for (const name of [...dirs.keys()]) {
  for (const inner of INLINED[name.replace(/@[^@]+$/, "")] ?? []) {
    const dir = join(repo, "node_modules", inner);
    if (existsSync(join(dir, "package.json"))) remember(`${inner}@${JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version}`, dir, `inside ${name.replace(/@[^@]+$/, "")}'s own build, bundled into the app (dist/main.js)`);
  }
}

// 2. what electron-builder copies: the app's production dependencies (npm ls)
const tree = JSON.parse(execFileSync("npm", ["ls", "--omit=dev", "--all", "--long", "-w", "@subtitly/app", "--json"], { cwd: repo, encoding: "utf8", shell: process.platform === "win32" }));
const walk = (deps) => {
  for (const [name, v] of Object.entries(deps ?? {})) {
    // the exact copy npm installed (a nested node_modules can hold another version than the hoisted one)
    if (!name.startsWith("@subtitly/") && v.path && existsSync(join(v.path, "package.json"))) remember(`${name}@${v.version}`, v.path, "copied into the app (resources/app.asar)");
    walk(v.dependencies);
  }
};
walk(tree.dependencies);

function licenceText(dir) {
  const f = readdirSync(dir).find((n) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(n)) ?? readdirSync(dir).find((n) => /^licen[cs]e/i.test(n));
  if (f) return readFileSync(join(dir, f), "utf8").trim();
  // no licence file: the licence section of the README (where such packages keep their copyright line and terms)
  const readme = readdirSync(dir).find((n) => /^readme(\.md|\.markdown|\.txt)?$/i.test(n));
  const text = readme ? readFileSync(join(dir, readme), "utf8") : "";
  const m = /^#{1,4}\s*licen[cs]e\b.*\n([\s\S]*?)(?=^#{1,4}\s|\s*$(?![\s\S]))/im.exec(text) ?? /^licen[cs]e\s*\n[-=]{3,}\s*\n([\s\S]*?)(?=^\S.*\n[-=]{3,}\s*$|^#{1,4}\s|\s*$(?![\s\S]))/im.exec(text);
  return m ? `(from the package's README)\n${m[1].trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">")}` : "";
}

const rows = [...dirs]
  .map(([key, { dir, how }]) => {
    const name = key.replace(/@[^@]+$/, "");
    const pj = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    let repoUrl = (typeof pj.repository === "string" ? pj.repository : pj.repository?.url ?? pj.homepage ?? "")
      .replace(/^git\+/, "")
      .replace(/\.git$/, "")
      .replace(/^git:\/\//, "https://")
      .replace(/^(ssh:\/\/)?git@github\.com[:/]/, "https://github.com/")
      .replace(/^http:\/\//, "https://");
    if (/^[\w.-]+\/[\w.-]+$/.test(repoUrl)) repoUrl = `https://github.com/${repoUrl}`;
    const lic = typeof pj.license === "string" ? pj.license : (pj.license ?? pj.licenses ?? []).map?.((l) => l.type).join(" OR ") || "see text";
    return { name, version: pj.version, license: lic, url: repoUrl, how: [...how].join("; "), text: licenceText(dir) };
  })
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const electron = JSON.parse(readFileSync(join(repo, "node_modules", "electron", "package.json"), "utf8")).version;
const { FFMPEG } = await import(pathToFileURL(join(app, "scripts", "fetch-ffmpeg.mjs")).href);
const out = [];
out.push(`# Third-party notices

Subtitly is MIT-licensed (see \`LICENSE\`). The installers and the AppImage also contain the software below, each under
its own licence. This file is generated by \`tools/third-party-notices.mjs\` from what the build actually ships.

## Programs that ship with the app

### Electron ${electron} and Chromium

The app runs on [Electron](https://www.electronjs.org/) (MIT, Copyright (c) Electron contributors, Copyright (c) 2013-2020
GitHub Inc.), which contains Chromium, Node.js and their dependencies under their own licences (BSD, MIT, LGPL, MPL and
others). Their full texts ship in the install folder as \`LICENSE.electron.txt\` and \`LICENSES.chromium.html\`
(Linux: inside the AppImage). Source: https://github.com/electron/electron/tree/v${electron}

### FFmpeg ${FFMPEG.version}: ffmpeg and ffprobe (LGPL-3.0-or-later)

Subtitly runs FFmpeg's command-line programs as separate programs to read the sound of videos. The build that ships is
one pinned version for Windows x64 and Linux x64, built by [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds)
as an **LGPL build** (\`--enable-version3\`, without \`--enable-gpl\` or \`--enable-nonfree\`): licensed under the
GNU Lesser General Public License version 3 or later. Subtitly ships its \`ffmpeg\` and \`ffprobe\` programs and the FFmpeg
libraries unchanged, in \`resources/ffmpeg\`, with the licence text (\`LICENSE.txt\`) and a build note next to them.
FFmpeg is a trademark of Fabrice Bellard.

**Source.** Every Subtitly release on GitHub carries, as release assets:

- \`${FFMPEG.source.name}\`: the exact FFmpeg source tree these programs were built from (SHA-256 \`${FFMPEG.source.sha256}\`);
- \`${FFMPEG.info.name}\`: the version, the build scripts' commit (which pins every library linked in), the configuration
  of each platform's build and the SHA-256 of the archives that ship.

The same files, and the two build archives, are in the repository's \`${FFMPEG.tag}\` release; the build fetches the
archives from there and checks them against the SHA-256 written in \`packages/app/scripts/fetch-ffmpeg.mjs\`.

### yt-dlp (Unlicense)

\`resources/bin/yt-dlp(.exe)\` is the official release of [yt-dlp](https://github.com/yt-dlp/yt-dlp), released into the
public domain under the [Unlicense](https://github.com/yt-dlp/yt-dlp/blob/master/LICENSE). The release program is
built with PyInstaller and contains Python and other components under their own licences, listed by yt-dlp in
[THIRD_PARTY_LICENSES.txt](https://github.com/yt-dlp/yt-dlp/blob/master/THIRD_PARTY_LICENSES.txt). Subtitly keeps it
up to date by downloading newer official releases (see \`SECURITY.md\`).

### subtitly-media-session.exe (Windows): C++/WinRT (MIT)

\`resources/bin/subtitly-media-session.exe\` is Subtitly's own program (\`native/media-session\`, under Subtitly's licence),
compiled from source by the release workflow. It is built with the C++/WinRT headers of the Windows SDK, which are code
of the [C++/WinRT](https://github.com/microsoft/cppwinrt) project:

> Copyright (c) Microsoft Corporation. MIT License. Permission is hereby granted, free of charge, to any person
> obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software
> without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,
> subject to the following conditions: The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
> EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE
> AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
> SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

The Microsoft C/C++ runtime is linked into it statically, as Visual Studio's licence allows for redistribution.

## npm packages that ship with the app

| Package | Version | Licence | How it ships | Source |
|---|---|---|---|---|
${rows.map((r) => `| ${r.name} | ${r.version} | ${r.license} | ${r.how} | ${r.url} |`).join("\n")}

**openpgp** (OpenPGP.js) is licensed under the GNU Lesser General Public License 3.0 or later. Subtitly uses it
unmodified, bundled into \`dist/main.js\` to check the signature of yt-dlp updates. Its source is at
https://github.com/openpgpjs/openpgpjs; Subtitly's own source, including the build that bundles it, is this repository,
so anyone can rebuild the app with a modified OpenPGP.js.

## Licence texts of the npm packages
`);
for (const r of rows) {
  out.push(`### ${r.name} ${r.version} (${r.license})\n`);
  out.push(r.text ? `\`\`\`text\n${r.text.replace(/```/g, "'''")}\n\`\`\`\n` : `No licence file in the package; its package.json says: ${r.license}.\n`);
}
writeFileSync(join(repo, "THIRD-PARTY-NOTICES.md"), `${out.join("\n").trim()}\n`, "utf8");
console.log(`THIRD-PARTY-NOTICES.md: ${rows.length} npm packages`);
