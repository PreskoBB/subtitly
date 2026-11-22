/**
 * A place to keep finished work between runs, so a crash, a lost connection or a restart does not pay for it
 * again: the story notes and every finished batch are saved as they complete. Records are plain JSON, each with a
 * fingerprint of what produced it; a record whose fingerprint no longer matches (another model, another prompt,
 * edited source cues) is ignored, never trusted. The Node side keeps them as files (node/checkpoint.ts).
 */
export interface TranslateCheckpoint {
  load(name: string): Promise<unknown | undefined>;
  save(name: string, value: unknown): Promise<void>;
}

export class MemoryCheckpoint implements TranslateCheckpoint {
  readonly records = new Map<string, unknown>();
  async load(name: string): Promise<unknown | undefined> {
    return this.records.get(name);
  }
  async save(name: string, value: unknown): Promise<void> {
    this.records.set(name, JSON.parse(JSON.stringify(value)) as unknown);
  }
}

/** A short stable fingerprint of any JSON-able parts (cyrb53; not for security). */
export function fingerprint(...parts: unknown[]): string {
  const s = JSON.stringify(parts);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

export interface StoredBatch {
  v: 1;
  sig: string;
  /** cue id -> final translation (after the review and shorten steps) */
  translations: Record<string, string>;
}

export interface StoredBible {
  v: 1;
  sig: string;
  bible: unknown;
}

/** Read a record only when it is the right shape and was made by the same inputs. */
export async function loadRecord<T extends { v: 1; sig: string }>(store: TranslateCheckpoint | undefined, name: string, sig: string): Promise<T | undefined> {
  if (!store) return undefined;
  try {
    const raw = await store.load(name);
    if (raw && typeof raw === "object" && (raw as { v?: unknown }).v === 1 && (raw as { sig?: unknown }).sig === sig) return raw as T;
  } catch {
    /* an unreadable record is just a record that is not there */
  }
  return undefined;
}

export async function saveRecord(store: TranslateCheckpoint | undefined, name: string, value: StoredBatch | StoredBible): Promise<void> {
  if (!store) return;
  try {
    await store.save(name, value);
  } catch {
    /* saving is a convenience: a full disk must not stop the translation */
  }
}
