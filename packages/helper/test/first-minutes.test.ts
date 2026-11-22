import { describe, expect, it } from "vitest";
import { makeManager } from "./helpers.js";
import { jobLabel, statusLines } from "../src/vlc-bridge.js";

const VIDEO = "C:\\Films\\Movie.mp4";
const run = async (m: ReturnType<typeof makeManager>, req: Parameters<typeof m.jobs.create>[0] = { path: VIDEO }) => {
  const job = m.jobs.create(req);
  await m.jobs.whenIdle();
  return m.jobs.get(job.id)!;
};

describe("checkpoints: a translation continues where it stopped", () => {
  it("every translation gets its own checkpoint folder in the work folder, and it is removed once the result is saved", async () => {
    const m = makeManager({ transcribeCost: 0.2, translateCost: 0.02 });
    const job = await run(m);
    expect(job.state).toBe("done");
    const call = m.log.translateCalls.at(-1)!;
    expect(call.checkpointDir).toMatch(/^C:\\work\\translate-[0-9a-f]{16}$/);
    expect(call.resume).toBe(true);
    expect(m.log.dropped).toEqual([call.checkpointDir]);
  });

  it("the folder is the same for the same film, language and model, and different for another language", async () => {
    const a = makeManager({ transcribeCost: 0.2 });
    await run(a);
    const b = makeManager({ transcribeCost: 0.2 });
    await run(b);
    expect(a.log.translateCalls.at(-1)?.checkpointDir).toBe(b.log.translateCalls.at(-1)?.checkpointDir);
    const c = makeManager({ transcribeCost: 0.2 });
    c.jobs.create({ path: VIDEO, lang: "de" });
    await c.jobs.whenIdle();
    expect(c.log.translateCalls.at(-1)?.checkpointDir).not.toBe(a.log.translateCalls.at(-1)?.checkpointDir);
  });

  it("a failed translation keeps its folder (nothing is dropped); trying again reuses it, so nothing is paid for twice", async () => {
    const m = makeManager({ transcribeCost: 0.2, translateCost: 0.02, translateFailsOnce: true });
    const first = await run(m);
    expect(first.state).toBe("error");
    expect(m.log.dropped).toEqual([]);
    const again = await run(m, { path: VIDEO, force: false });
    expect(again.state).toBe("done");
    expect(m.log.translateCalls).toHaveLength(2);
    expect(m.log.translateCalls[1]?.checkpointDir).toBe(m.log.translateCalls[0]?.checkpointDir);
    expect(m.log.translateCalls[1]?.resume).toBe(true);
    expect(m.log.dropped).toEqual([m.log.translateCalls[1]?.checkpointDir]);
  });

  it("\"Translate again\" starts from nothing (resume off)", async () => {
    const m = makeManager({ transcribeCost: 0.2 });
    await run(m);
    await run(m, { path: VIDEO, force: true });
    expect(m.log.translateCalls.at(-1)?.resume).toBe(false);
  });

  it("deps without checkpoint support still work", async () => {
    const m = makeManager({ transcribeCost: 0.2, noCheckpoints: true });
    const job = await run(m);
    expect(job.state).toBe("done");
    expect(m.log.translateCalls.at(-1)?.checkpointDir).toBeUndefined();
  });
});

describe("the first minutes are translated while the rest of the film is still being heard", () => {
  it("a quick translation of the first part runs first and is saved next to the video; the full translation reuses those lines", async () => {
    const m = makeManager({ firstPart: true, transcribeCost: 0.2, translateCost: 0.01, spokenLanguage: "en" });
    let partialSeen: { path: string; cues: number; untilMs: number } | undefined;
    m.jobs.subscribe((j) => {
      if (j.partial) partialSeen = { ...j.partial };
    });
    const job = await run(m);
    expect(job.state).toBe("done");
    const [quick, full] = m.log.translateCalls;
    expect(quick?.quick).toBe(true);
    expect(quick?.n).toBeGreaterThan(50);
    expect(quick?.n).toBeLessThanOrEqual(100);
    expect(quick?.checkpointDir).toMatch(/translate-[0-9a-f]{16}[\\/]early$/);
    expect(full?.quick).toBe(false);
    // the lines of the first minutes are not sent again
    expect(full?.prefilled).toBeGreaterThanOrEqual((quick?.n ?? 0) - 2);
    // the quick notes go to the full pass, which keeps their names
    expect(full?.priorBible).toEqual({ characters: ["quick"] });
    // the partial subtitle file was written next to the video before the final one, and the job said so
    expect(m.log.writes.map((w) => w.path)).toEqual(["C:\\Films\\Movie.bg.srt", "C:\\Films\\Movie.bg.srt"]);
    const [partial, final] = m.log.writes;
    expect(partial?.text.split("\n\n").length).toBeLessThan((final?.text.split("\n\n").length ?? 0) / 2);
    expect(partialSeen?.path).toBe("C:\\Films\\Movie.bg.srt");
    expect(partialSeen?.cues).toBe(quick?.n);
    expect(job.partial).toBeUndefined(); // gone when the whole film is there
    // both passes are paid for and added up
    expect(job.costUsd).toBeCloseTo(0.2 + 0.01 + 0.01, 6);
  });

  it("the window says so while it happens: the reading step tells that the first minutes are ready", async () => {
    const m = makeManager({ firstPart: true, transcribeCost: 0.2, spokenLanguage: "en" });
    const details: string[] = [];
    m.jobs.subscribe((j) => {
      const d = j.steps.find((s) => s.id === "read")?.detail;
      if (d) details.push(d.key);
    });
    await run(m);
    expect(details).toContain("detail.firstMinutes");
  });

  it("VLC is offered the partial file at once: a finished-looking line with its own id, while the job is still running", () => {
    const base = { id: "ab12", state: "running" as const, createdAt: 0, source: "vlc" as const, input: { kind: "file" as const, path: VIDEO, title: "Movie" }, lang: "bg", force: false, steps: [], costUsd: 0, costKnown: true };
    const lines = statusLines([{ ...base, partial: { path: "C:\\Films\\Movie.bg.srt", cues: 90, untilMs: 300_000, besideVideo: true, at: 999_000 } }], "en", 1_000_000);
    const partial = lines.find((l) => l.startsWith("ab12.p\t"));
    expect(partial).toBeDefined();
    const cols = (partial as string).split("\t");
    expect(cols[1]).toBe("done");
    expect(cols[5]).toBe("file:///C:/Films/Movie.bg.srt");
    expect(cols[6]).toMatch(/First|first|5/);
    // the main line still shows the job running
    expect(lines[0]?.split("\t")[1]).toBe("running");
    // no partial, no extra line
    expect(statusLines([base], "en", 1_000_000).filter((l) => l.startsWith("ab12.p"))).toHaveLength(0);
    expect(jobLabel({ ...base, partial: { path: "x", cues: 1, untilMs: 300_000, besideVideo: true, at: 999_000 } }, "en")).toMatch(/\d+%/);
  });

  it("when the quick pass fails the full translation goes on without it, and the job still succeeds", async () => {
    const m = makeManager({ firstPart: true, quickFails: true, transcribeCost: 0.2, spokenLanguage: "en" });
    const job = await run(m);
    expect(job.state).toBe("done");
    const full = m.log.translateCalls.find((c) => !c.quick);
    expect(full?.prefilled).toBe(0);
    expect(full?.priorBible).toBeUndefined();
    expect(m.log.writes).toHaveLength(1);
  });

  it("no first part (a short film, or a transcript from the cache) means no extra pass", async () => {
    const m = makeManager({ transcribeCost: 0.2 });
    const job = await run(m);
    expect(job.state).toBe("done");
    expect(m.log.translateCalls.filter((c) => c.quick)).toHaveLength(0);
    expect(m.log.writes).toHaveLength(1);
  });

  it("a film already in the target language has nothing to translate early", async () => {
    const m = makeManager({ firstPart: true, spokenLanguage: "bg", transcribeCost: 0.2 });
    const job = await run(m);
    expect(job.state).toBe("done");
    expect(m.log.translateCalls).toHaveLength(0);
  });
});
