import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The one product version (version.json at the repo root, written into the manifests by tools/version.mjs). */
const v = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "version.json"), "utf8")) as { major: number; minor: number; build: number; builtAt: string };
export const PRODUCT_VERSION = `${v.major}.${v.minor}.${v.build}`;
export const PRODUCT_BUILT_AT = v.builtAt;
