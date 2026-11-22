import { createHash } from "node:crypto";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Cache key for a media file without reading all of it: sha256 over the size
 * plus three 1 MiB samples (head, middle, tail). Two different films sharing
 * all of that is not a realistic collision; a re-encode changes the size.
 */
export async function contentHash(path: string, sampleBytes = 1 << 20): Promise<string> {
  const st = await stat(path);
  const h = createHash("sha256");
  h.update(`size:${st.size};`);
  const fh = await open(path, "r");
  try {
    const positions = st.size <= sampleBytes * 3 ? [0] : [0, Math.floor((st.size - sampleBytes) / 2), st.size - sampleBytes];
    const length = st.size <= sampleBytes * 3 ? st.size : sampleBytes;
    for (const pos of positions) {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, pos);
      h.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return h.digest("hex");
}

/**
 * The OpenSubtitles movie hash: file size plus the 64-bit little-endian word
 * sum of the first and last 64 KiB. Undefined for files under 128 KiB.
 */
export async function openSubtitlesHash(path: string): Promise<string | undefined> {
  const CHUNK = 65536;
  const st = await stat(path);
  if (st.size < CHUNK * 2) return undefined;
  const fh = await open(path, "r");
  try {
    let sum = BigInt(st.size);
    const mask = (1n << 64n) - 1n;
    for (const pos of [0, st.size - CHUNK]) {
      const buf = Buffer.alloc(CHUNK);
      await fh.read(buf, 0, CHUNK, pos);
      for (let i = 0; i < CHUNK; i += 8) sum = (sum + buf.readBigUInt64LE(i)) & mask;
    }
    return sum.toString(16).padStart(16, "0");
  } finally {
    await fh.close();
  }
}

/** Stable sha256 of a JSON-able value (keys sorted). Use it to key cached subtitles: media hash + target language + models + pipeline version. */
export function cacheKey(parts: Record<string, unknown>): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, x]) => [k, stable(x)]),
      );
    }
    return v;
  };
  return createHash("sha256").update(JSON.stringify(stable(parts))).digest("hex");
}

/**
 * Tiny on-disk text cache. The directory is always explicit (no hidden
 * default on the system drive); the helper decides where it lives.
 */
export class FileCache {
  constructor(private readonly dir: string) {}

  private pathFor(key: string): string {
    return join(this.dir, key.slice(0, 2), `${key}.txt`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await readFile(this.pathFor(key), "utf8");
    } catch {
      return undefined;
    }
  }

  async put(key: string, text: string): Promise<void> {
    const p = this.pathFor(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, text, "utf8");
  }
}
