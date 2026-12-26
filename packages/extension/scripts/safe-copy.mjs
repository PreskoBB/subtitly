// A copy of the built extension that CANNOT reach the Subtitly app a person runs on this PC.
//
// The extension looks for the app on 127.0.0.1:47123 from the moment its background starts, before a test can tell it
// another port. On a PC where Subtitly is installed and running, a test browser with the extension therefore said hello
// to the person's own app, which wrote "an extension was seen in Edge" into their settings (2026-12-20). Every test and
// QA script loads this copy instead of dist/: in it the app's port is 9 (the discard port: Chromium refuses to connect
// to it at all), so until the test names its own port the extension reaches nothing.
//
//   import { safeExtensionCopy } from ".../packages/extension/scripts/safe-copy.mjs";
//   const ext = safeExtensionCopy(join(repo, "packages", "extension", "dist"));   // -> <repo>/.tmp/safe-extension-<pid>-<n>
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The port of the real app, and the one the copy has instead. */
export const REAL_APP_PORT = 47123;
export const DEAD_PORT = 9;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let made = 0;

/** Every file under `dir` (relative paths). */
function filesOf(dir, base = "") {
  const out = [];
  for (const name of readdirSync(join(dir, base))) {
    const rel = base ? `${base}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) out.push(...filesOf(dir, rel));
    else out.push(rel);
  }
  return out;
}

/** Does anything in this folder still name the real app's port? (the files that do) */
export function namesRealPort(dir) {
  return filesOf(dir).filter((f) => /\.(js|mjs|json|html|css|txt)$/i.test(f) && readFileSync(join(dir, f), "utf8").includes(String(REAL_APP_PORT)));
}

/**
 * Copies a built extension folder and takes the real app's port out of it. Returns the copy's folder; a source that
 * does not exist is returned as it is (the caller's "not built" check then says so). `dest` is replaced when given.
 */
export function safeExtensionCopy(src, dest) {
  if (!existsSync(src)) return src;
  const to = dest ?? join(process.env.SUBTITLY_E2E_TMP || join(repo, ".tmp"), `safe-extension-${process.pid}-${++made}`);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  cpSync(src, to, { recursive: true });
  for (const f of namesRealPort(to)) writeFileSync(join(to, f), readFileSync(join(to, f), "utf8").replaceAll(String(REAL_APP_PORT), String(DEAD_PORT)));
  const left = namesRealPort(to);
  if (left.length) throw new Error(`the test copy of the extension still names port ${REAL_APP_PORT}: ${left.join(", ")}`);
  return to;
}

/**
 * The same for a folder that is already a scratch copy (the "Load unpacked" folder a test app made): the real app's
 * port is taken out of it where it is. Never call this on dist/ or on a folder a person's browser loads.
 */
export function stripRealPort(dir) {
  for (const f of namesRealPort(dir)) writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replaceAll(String(REAL_APP_PORT), String(DEAD_PORT)));
  const left = namesRealPort(dir);
  if (left.length) throw new Error(`the folder still names port ${REAL_APP_PORT}: ${left.join(", ")}`);
  return dir;
}

/** Removes the copies this process made (a test's afterAll). */
export function removeSafeCopies() {
  const base = process.env.SUBTITLY_E2E_TMP || join(repo, ".tmp");
  if (!existsSync(base)) return;
  for (const name of readdirSync(base)) if (name.startsWith(`safe-extension-${process.pid}-`)) rmSync(join(base, name), { recursive: true, force: true });
}
