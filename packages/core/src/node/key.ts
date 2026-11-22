import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface LoadedKey {
  key: string;
  /** Where it came from, safe to print: never contains the key. */
  source: string;
}

export interface LoadKeyOptions {
  /** Explicit key file (e.g. --key-file). */
  keyFile?: string;
  env?: NodeJS.ProcessEnv;
  /** Directories to start the upward search for `secrets/openrouter-key.txt`. Default: cwd and this package's location. */
  searchFrom?: string[];
  /** How many parent folders to climb from each start folder. Default 8. 0 = only the start folders themselves. */
  maxDepth?: number;
}

function clean(raw: string): string | undefined {
  const k = raw.trim().replace(/^["']|["']$/g, "");
  if (k.length < 10 || /\s/.test(k)) return undefined;
  return k;
}

/**
 * Find the OpenRouter key: explicit file, then OPENROUTER_API_KEY, then
 * `secrets/openrouter-key.txt` in the first parent folder that has one.
 * The returned `source` is a description; the key itself is never logged.
 */
export async function loadOpenRouterKey(opts: LoadKeyOptions = {}): Promise<LoadedKey | undefined> {
  const env = opts.env ?? process.env;
  if (opts.keyFile) {
    const k = clean(await readFile(opts.keyFile, "utf8"));
    if (!k) throw new Error(`The key file ${opts.keyFile} does not contain a usable key.`);
    return { key: k, source: `file ${opts.keyFile}` };
  }
  const fromEnv = env.OPENROUTER_API_KEY ? clean(env.OPENROUTER_API_KEY) : undefined;
  if (fromEnv) return { key: fromEnv, source: "environment variable OPENROUTER_API_KEY" };

  const starts = opts.searchFrom ?? [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  const tried = new Set<string>();
  for (const start of starts) {
    let dir = resolve(start);
    for (let depth = 0; depth <= (opts.maxDepth ?? 8); depth++) {
      const candidate = join(dir, "secrets", "openrouter-key.txt");
      if (!tried.has(candidate)) {
        tried.add(candidate);
        try {
          const k = clean(await readFile(candidate, "utf8"));
          if (k) return { key: k, source: `file ${candidate}` };
        } catch {
          /* not here */
        }
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return undefined;
}
