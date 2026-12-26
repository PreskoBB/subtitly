/**
 * The preload of the page reader's hidden window (page-reader.ts): runs in every frame of the page it opened, before
 * the page's first script, in its own isolated world. It does one thing: it puts three small scripts into the page's
 * world (page-scripts.ts GUARDS: no print dialog, no file picker; the browser extension's page hook, which notes the
 * streams the player asks for; and the note-keeper the app reads). It exposes nothing to the page (no contextBridge),
 * uses no ipcRenderer and has no Node: the page gets no way to reach the app, and neither does this script.
 * Built as its own small file (dist/page-preload.js, scripts/build.mjs): a sandboxed window loads its preload from disk.
 */
import { webFrame } from "electron";
import HOOK from "../../../extension/src/hook.js?raw";
import { DRAIN_INSTALL, GUARDS } from "./page-scripts.js";

try {
  // evaluated at once, in the page's own world: in place before anything of the page runs
  void webFrame.executeJavaScript(`${GUARDS}\n${HOOK}\n${DRAIN_INSTALL}`).catch(() => undefined);
} catch {
  /* a frame that is already going away */
}
