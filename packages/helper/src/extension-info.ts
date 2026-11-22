/**
 * The browser extension (packages/extension) and how the app recognises it.
 *
 * The extension talks to the app on localhost from its service worker, where the browser sets the Origin header to
 * chrome-extension://<id> and no web page can forge it. The app answers /api/ext/* only to ids it knows: the id
 * below (derived from the public key in the extension's manifest, so an unpacked install has the same id on every
 * PC) plus any ids added to the settings (another build of the extension).
 */
import { createHash } from "node:crypto";

/** Id of the unpacked extension: sha256 of the manifest `key` (DER), first 128 bits, written with a-p. */
export function extensionIdFromKey(manifestKeyBase64: string): string {
  const hex = createHash("sha256").update(Buffer.from(manifestKeyBase64, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("");
}

/** Filled in by scripts/extension-key.mjs; checked against the manifest by a unit test. */
export const DEV_EXTENSION_ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";

export const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;

/** The extension counts as installed when it pinged within this long. */
export const EXTENSION_SEEN_WITHIN_MS = 14 * 24 * 3600 * 1000;
