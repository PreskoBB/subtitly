/**
 * BUG-298: with the overlay on, nothing readable about what plays (titles, addresses) may reach the disk before the
 * person clicks "Need subtitles?": the stored keys are salted hashes, the log names the player and the state only, and
 * helper.log is capped (one old file kept).
 */
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOG_MAX_BYTES, type HelperHandle, startHelper } from "../src/app.js";
import { MediaSessionService } from "../src/media-session-service.js";
import { videoKey } from "../src/media-session.js";
import { defaultSettings } from "../src/settings.js";
import { fakeDeps } from "./helpers.js";

const TITLE = "Secret Film Night (2021) - Private Stream";
const KEY = videoKey({ app: "Chrome", title: TITLE, end: 5_400_000 });
const dirs: string[] = [];
const temp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), "subtitly-privacy-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function allText(dir: string): Promise<string> {
  let out = "";
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out += await readFile(join(e.parentPath ?? (e as unknown as { path: string }).path, e.name), "utf8");
  }
  return out;
}

describe("the overlay stores nothing readable about media nobody asked about", () => {
  it("offers and nudges are kept as salted hashes, with a per-install salt", async () => {
    const home = await temp();
    const lines: string[] = [];
    const svc = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home, log: (l) => lines.push(l) });
    await svc.markAnswered(KEY);
    await svc.setOffset(KEY, 1500);
    const text = await allText(join(home, "overlay"));
    for (const word of ["secret", "film", "private", "stream", "chrome", "2021"]) expect(text.toLowerCase()).not.toContain(word);
    const answered = Object.keys(JSON.parse(await readFile(join(home, "overlay", "answered.json"), "utf8")) as object);
    expect(answered).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect((await readFile(join(home, "overlay", "salt"), "utf8")).trim()).toMatch(/^[0-9a-f]{64}$/);
    // the same install recognises the video again; another install's salt gives other hashes
    const again = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home });
    expect(await again.mayAsk(KEY)).toBe(false);
    expect(await again.offset(KEY)).toBe(1500);
    const otherHome = await temp();
    const other = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home: otherHome });
    await other.markAnswered(KEY);
    expect(Object.keys(JSON.parse(await readFile(join(otherHome, "overlay", "answered.json"), "utf8")) as object)).not.toEqual(answered);
    expect(lines.join("\n").toLowerCase()).not.toContain("secret");
  });

  it("drops readable keys an earlier build wrote", async () => {
    const home = await temp();
    await mkdir(join(home, "overlay"), { recursive: true });
    await writeFile(join(home, "overlay", "offered.json"), JSON.stringify([KEY]));
    await writeFile(join(home, "overlay", "answered.json"), JSON.stringify({ [KEY]: -1 }));
    await writeFile(join(home, "overlay", "offsets.json"), JSON.stringify({ [KEY]: 500 }));
    const svc = new MediaSessionService({ jobs: {} as never, settings: () => defaultSettings(), home });
    expect(await svc.mayAsk(KEY)).toBe(true);
    expect(await svc.offset(KEY)).toBe(0);
    await svc.markAnswered("chrome|another|1");
    await svc.setOffset("chrome|another|1", 500);
    const text = await allText(join(home, "overlay"));
    expect(text.toLowerCase()).not.toContain("secret");
  });

  it("logs no title and no address, even when a search fails with them in its message", async () => {
    const home = await temp();
    const lines: string[] = [];
    const titleSearch = {
      find: async () => {
        throw new Error(`no results for "${TITLE}" at https://private.example/watch?v=1`);
      },
    };
    const jobs = {
      precheck: async () => {
        throw new Error("ERROR: Unsupported URL: https://private.example/watch?v=1");
      },
    };
    const svc = new MediaSessionService({ jobs: jobs as never, titleSearch, settings: () => defaultSettings(), home, log: (l) => lines.push(l) });
    expect(await svc.find({ key: KEY, rawTitle: TITLE, guesses: [{ title: "Secret Film Night", year: 2021 }], url: "https://private.example/watch?v=1" })).toEqual({ state: "none" });
    const log = lines.join("\n").toLowerCase();
    expect(lines.length).toBeGreaterThan(0);
    for (const word of ["secret", "private", "example", "watch?v"]) expect(log).not.toContain(word);
  });
});

describe("helper.log is capped", () => {
  it(`moves to helper.old.log past ${LOG_MAX_BYTES} bytes and keeps writing`, async () => {
    const dir = await temp();
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    let helper: HelperHandle | undefined;
    try {
      helper = await startHelper({
        env: { ...process.env, SUBTITLY_HOME: join(dir, "home"), SUBTITLY_PORT: String(port), SUBTITLY_WORK_DIR: join(dir, "work"), APPDATA: join(dir, "appdata") },
        launch: { file: "C:\\Apps\\Subtitly\\Subtitly.exe", args: [] },
        deps: fakeDeps().deps,
        keyLoad: { searchFrom: [], env: {} },
        refreshIntegrations: false,
        setup: { platform: "linux" },
      });
      const line = "x".repeat(1000);
      for (let i = 0; i < 1300; i++) helper.log(`${i} ${line}`);
      const log = join(dir, "home", "helper.log");
      const old = join(dir, "home", "helper.old.log");
      expect(existsSync(old)).toBe(true);
      expect(statSync(log).size).toBeLessThanOrEqual(LOG_MAX_BYTES);
      expect(statSync(old).size).toBeLessThanOrEqual(LOG_MAX_BYTES);
      expect(await readFile(log, "utf8")).toContain("1299 x");
    } finally {
      await helper?.stop();
    }
  });
});
