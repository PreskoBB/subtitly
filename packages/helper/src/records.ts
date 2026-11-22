/**
 * One record per video (keyed by its content hash), so nothing is paid for twice by accident and the free steps can
 * be repeated when they are worth repeating:
 *   local        what was found next to / inside the file, and when (re-checked on every request, it is free)
 *   online       the online subtitle search and when it last ran (re-searched when old, it is free)
 *   notFound     no subtitles anywhere the last time: ask before paying for transcription
 *   transcript   a pointer to the words in the cache (paid; never redone automatically)
 *   story        the notes about the film (characters, tone) per language (paid; reused when retrying)
 *   translations every translation made, per language (paid; "Translate again" is an explicit action)
 * The big texts (words, SRT) live in the content-hash cache; the record says which entries belong to the video.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface FoundSubtitle {
  lang?: string;
  kind: "sidecar" | "embedded" | "online";
  where: string;
}

export interface VideoRecord {
  hash: string;
  title: string;
  durationSec?: number;
  updatedAt: number;
  local?: { checkedAt: number; found: FoundSubtitle[] };
  online?: { checkedAt: number; outcome?: string; searchedAt?: string; found: FoundSubtitle[] };
  notFound?: { at: number };
  transcript?: { model: string; language?: string; at: number; wordsKey: string };
  story?: Record<string, { model: string; at: number; key: string }>;
  translations: Record<string, { model: string; at: number; costUsd?: number; cues: number; resultKey: string; route: string }>;
  /** Versions the person replaced by choosing another one: the file text is kept in the cache, newest first (at most 5). */
  previous?: { at: number; lang: string; key: string; tag?: unknown }[];
}

export const emptyRecord = (hash: string, title: string): VideoRecord => ({ hash, title, updatedAt: 0, translations: {} });

/** "Nothing found online" is remembered; after this long (subtitles for a new episode appear days later) the free search runs again. */
export const NOT_FOUND_STALE_MS = 7 * 24 * 3600 * 1000;
/** The sites could not be reached: that says nothing about the film, so the search is tried again soon. */
export const ONLINE_RETRY_UNREACHABLE_MS = 3600 * 1000;

export class RecordStore {
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {}

  private file(hash: string): string {
    const safe = hash.replace(/[^\w.-]+/g, "_"); // real keys are hex; anything else must still be a valid file name
    return join(this.dir, safe.slice(0, 2), `${safe}.json`);
  }

  /** Resolves when every write started so far has finished (tests, shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }

  async get(hash: string): Promise<VideoRecord | undefined> {
    try {
      const r = JSON.parse(await readFile(this.file(hash), "utf8")) as VideoRecord;
      return r && r.hash === hash && r.translations ? r : undefined;
    } catch {
      return undefined;
    }
  }

  /** Read, change, write: one writer at a time so two jobs cannot overwrite each other's notes. */
  update(hash: string, title: string, change: (r: VideoRecord) => void): Promise<VideoRecord> {
    const next = this.writing.then(async () => {
      const r = (await this.get(hash)) ?? emptyRecord(hash, title);
      change(r);
      r.updatedAt = Date.now();
      const file = this.file(hash);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(r), "utf8");
      await rename(`${file}.tmp`, file);
      return r;
    });
    this.writing = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
