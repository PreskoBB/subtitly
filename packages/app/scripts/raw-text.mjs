// `import TEXT from "./file.js?raw"`: the file as text, not as code (an esbuild plugin; the tests get the same from
// vite's own ?raw). The overlay's page reader pushes the browser extension's page hook (packages/extension/src/hook.js)
// into the page it opens, so the bundle carries that file as a string.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const rawText = {
  name: "raw-text",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.replace(/\?raw$/, "")), namespace: "raw-text" }));
    b.onLoad({ filter: /.*/, namespace: "raw-text" }, (args) => ({ contents: readFileSync(args.path, "utf8"), loader: "text", watchFiles: [args.path] }));
  },
};
