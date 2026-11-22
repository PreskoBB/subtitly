/**
 * Before any test launches Electron on a folder: is its entry there, and do the modules it imports resolve? Electron's
 * own launcher shows a VISIBLE "Error launching app" box when they are not, before any app code runs, so no guard inside
 * the app can catch it (WRAPUP.md, "Launching Electron"). A test that gets a reason back skips with a log line instead
 * of launching, and never retries.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";

// the top-level imports of a file: `import ... from "x"`, `export ... from "x"`, `import "x"`, `await import("./x")`
const IMPORTS = /^[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|^[ \t]*import\s*["']([^"']+)["']|\bawait import\(\s*["'](\.[^"']+)["']\s*\)/gm;

/** Why Electron must not be launched on appDir, or undefined when it can be. */
export function launchProblem(appDir: string): string | undefined {
  const pkgFile = join(appDir, "package.json");
  if (!existsSync(pkgFile)) return `no package.json in ${appDir}`;
  let main: string;
  try {
    main = (JSON.parse(readFileSync(pkgFile, "utf8")) as { main?: string }).main ?? "index.js";
  } catch {
    return `${pkgFile} cannot be read`;
  }
  const seen = new Set<string>();
  const check = (file: string, depth: number): string | undefined => {
    if (seen.has(file)) return undefined;
    seen.add(file);
    if (!existsSync(file)) return `${file} is missing (build the app first: npm run build -w @subtitly/app)`;
    if (depth > 3) return undefined;
    const req = createRequire(file);
    for (const m of readFileSync(file, "utf8").matchAll(IMPORTS)) {
      const spec = m[1] ?? m[2] ?? m[3];
      // node's own modules, and Electron's (Electron provides it to the app itself)
      if (!spec || isBuiltin(spec) || spec === "electron") continue;
      if (spec.startsWith(".")) {
        const p = check(resolve(dirname(file), spec), depth + 1);
        if (p) return p;
        continue;
      }
      try {
        req.resolve(spec);
      } catch (e) {
        // an ESM-only package answers require.resolve with this, yet it is there
        if ((e as { code?: string }).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") return `${spec} does not resolve from ${file}`;
      }
    }
    return undefined;
  };
  return check(resolve(appDir, main), 0);
}
