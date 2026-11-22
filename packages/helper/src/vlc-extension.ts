/**
 * The VLC menu extension cannot read files (VLC 3 gives extensions no io/os), so the values it needs are written
 * into its own source: the token, the port and the texts in the interface language. This keeps the installed
 * copy in sync; the installer does the first fill, the helper redoes it at start and when the language changes.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringTable, type Locale } from "./i18n.js";

const luaString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;

/** The keys the extension shows; everything else in the vlc.* group belongs to the interface script. */
export const EXTENSION_LABELS = ["vlc.title", "vlc.nothingPlaying", "vlc.notFile", "vlc.noHelper", "vlc.started", "vlc.refresh", "vlc.close", "vlc.loaded"] as const;

export function patchExtensionText(src: string, o: { token: string; port: number; locale: Locale }): string {
  const table = stringTable(o.locale);
  const labels = EXTENSION_LABELS.map((k) => `  [${luaString(k)}] = ${luaString(table[k] ?? k)},`).join("\n");
  return src
    .replace(/local TOKEN = "[^"]*" -- @token/, `local TOKEN = "${o.token}" -- @token`)
    .replace(/local PORT = \d+ -- @port/, `local PORT = ${o.port} -- @port`)
    .replace(/-- @labels begin[\s\S]*?-- @labels end/, `-- @labels begin\nlocal L = {\n${labels}\n}\n-- @labels end`);
}

export function vlcExtensionPath(env: NodeJS.ProcessEnv = process.env, vlcUserDir?: string): string {
  return env.SUBTITLY_VLC_EXTENSION || join(vlcUserDir ?? join(env.APPDATA ?? "", "vlc"), "lua", "extensions", "subtitly.lua");
}

/** Rewrites the installed extension when something changed. Does nothing when it is not installed. */
export async function syncVlcExtension(file: string, o: { token: string; port: number; locale: Locale }): Promise<boolean> {
  let src: string;
  try {
    src = await readFile(file, "utf8");
  } catch {
    return false;
  }
  const next = patchExtensionText(src, o);
  if (next === src) return false;
  await writeFile(file, next, "utf8");
  return true;
}
