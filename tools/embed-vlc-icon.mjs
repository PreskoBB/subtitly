// Writes the Subtitly logo (32 x 32 PNG, drawn by packages/app/scripts/icon-lib.mjs) into the VLC menu extension as the
// descriptor's `icon` string (Lua decimal escapes), between the "@icon begin" / "@icon end" markers.
//   node tools/embed-vlc-icon.mjs          (writes packages/vlc/subtitly.lua)
//   node tools/embed-vlc-icon.mjs --check  (exit 1 when the file is out of date; the helper tests run this check)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(repo, "packages", "vlc", "subtitly.lua");
const { png } = await import(pathToFileURL(join(repo, "packages", "app", "scripts", "icon-lib.mjs")).href);

/** Bytes -> a Lua string literal: printable ASCII as it is, everything else (and " and the backslash) as a decimal escape. */
export function luaBytes(buf) {
  let s = "";
  for (const b of buf) {
    if (b >= 32 && b < 127 && b !== 34 && b !== 92) s += String.fromCharCode(b);
    else s += "\\" + String(b).padStart(3, "0");
  }
  return '"' + s + '"';
}

export function iconBlock() {
  return "-- @icon begin\nlocal ICON = " + luaBytes(png(32)) + "\n-- @icon end";
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const src = readFileSync(file, "utf8");
  const crlf = src.includes("\r\n");
  const block = crlf ? iconBlock().replace(/\n/g, "\r\n") : iconBlock();
  const next = src.replace(/-- @icon begin[\s\S]*?-- @icon end/, () => block);
  if (process.argv.includes("--check")) {
    if (next !== src) {
      console.error("subtitly.lua: the embedded icon is out of date (run node tools/embed-vlc-icon.mjs)");
      process.exit(1);
    }
    console.log("icon up to date");
  } else {
    writeFileSync(file, next);
    console.log("icon written (" + png(32).length + " bytes of PNG)");
  }
}
