import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TranslateCheckpoint } from "../translate/checkpoint.js";

/**
 * Checkpoints as files in a job's work folder: one small JSON file per record (the story notes, every finished
 * batch). A file is written to a temporary name and renamed, so a crash in the middle of a write never leaves a
 * half-record behind.
 */
export class FileCheckpoint implements TranslateCheckpoint {
  constructor(readonly dir: string) {}

  private file(name: string): string {
    return join(this.dir, `${name.replace(/[^\w.-]/g, "_")}.json`);
  }

  async load(name: string): Promise<unknown | undefined> {
    try {
      return JSON.parse(await readFile(this.file(name), "utf8")) as unknown;
    } catch {
      return undefined;
    }
  }

  async save(name: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.file(name);
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(value), "utf8");
    await rename(tmp, target);
  }

  /** The records now in the folder (names without the extension). */
  async list(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }

  /** Remove the folder: the job is done and the records are no longer needed. */
  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}
