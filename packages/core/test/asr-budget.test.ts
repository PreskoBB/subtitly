/**
 * A spending limit on the listening: each chunk is offered to beforeChunk BEFORE anything is sent for it, and each
 * finished chunk reports what it cost, so a caller can count what a stopped run really paid.
 */
import { describe, expect, it } from "vitest";
import { ChunkStoppedError, transcribeChunks } from "../src/asr/pipeline.js";
import type { Chunk } from "../src/asr/chunks.js";

const chunk = (index: number): Chunk => ({ index, startSec: index * 600, endSec: (index + 1) * 600, durationSec: 600 }) as Chunk;

describe("transcribeChunks with a spending limit", () => {
  it("a chunk beforeChunk refuses is never sent; the ones sent report their cost", async () => {
    const sent: number[] = [];
    const costs: (number | undefined)[] = [];
    let allowed = 2;
    const err = await transcribeChunks({
      chunks: [chunk(0), chunk(1), chunk(2), chunk(3)],
      getAudio: async () => ({ bytes: new Uint8Array(4), format: "ogg" }),
      transcriber: {
        transcribe: async (req: { durationSec?: number }) => {
          sent.push(req.durationSec ?? 0);
          return { words: [], segments: [], text: "", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0.01 } };
        },
      } as never,
      model: "m",
      concurrency: 1,
      beforeChunk: () => allowed-- > 0,
      onChunk: (c) => costs.push(c.costUsd),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChunkStoppedError);
    expect(sent).toHaveLength(2);
    expect(costs).toEqual([0.01, 0.01]);
  });

  it("without a limit every chunk is sent", async () => {
    let n = 0;
    await transcribeChunks({
      chunks: [chunk(0), chunk(1)],
      getAudio: async () => ({ bytes: new Uint8Array(4), format: "ogg" }),
      transcriber: { transcribe: async () => ((n += 1), { words: [], segments: [], text: "" }) } as never,
      model: "m",
    });
    expect(n).toBe(2);
  });
});
