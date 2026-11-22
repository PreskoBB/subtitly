// The part of @subtitly/core the add-on ships: what packages/core/src/extension.ts reaches, nothing more (never the
// subtitle-site search: providers, release names). Used by build.mjs (on core's compiled JavaScript).
//
// In the add-on, core's folder "search/" is written as "match/" (what is left of it is the cue cleaner and the timing
// comparison of two tracks), and extension.js becomes core/index.js.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const SPEC = /(?:\bimport|\bexport)\s*(?:[\w*{}\s,$]*?\bfrom\s*)?["'](\.{1,2}\/[^"']+)["']/g;

/**
 * Every module `entry` reaches through relative imports, as paths relative to `root`, entry first. `ext` is ".js" for
 * compiled files and ".ts" for sources (whose import specifiers still say ".js").
 */
export function reachable(root, entry, ext = ".js") {
  const out = [];
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!existsSync(file)) throw new Error(`core module not found: ${relative(root, file)}`);
    out.push(relative(root, file).split(sep).join("/"));
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(SPEC)) walk(resolve(dirname(file), m[1].replace(/\.js$/, ext)));
  };
  walk(resolve(root, entry));
  return out;
}

/** Where a core module goes in the add-on's core/ folder (search/ is written as match/, extension.js as index.js). */
export const shippedPath = (rel) => (rel === "extension.js" ? "index.js" : rel.replace(/^search\//, "match/"));

/** A core module's text as it ships: its imports of search/ point at match/. */
export const shippedText = (text) => text.replace(/(["'])((?:\.\.?\/)+)search\//g, "$1$2match/");

/** The compiled modules to copy: [{ from, to }] relative to core's dist and to the add-on's core/ folder. */
export function shippedModules(coreDist) {
  return reachable(coreDist, "extension.js", ".js").map((rel) => ({ from: join(coreDist, rel), to: shippedPath(rel) }));
}
