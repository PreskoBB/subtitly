import { describe, expect, it } from "vitest";
import { MAX_TIMER_MS, OpenRouterHttp, timeoutSignal, wholeMs } from "../src/index.js";
import { http } from "../src/search/http.js";

describe("time limits that cannot throw (the real AbortSignal.timeout, no stand-in)", () => {
  it("the raw platform call really does throw on a fraction: that was the owner's crash", () => {
    expect(() => AbortSignal.timeout(2787.3517 * 400 + 120_000)).toThrow(RangeError);
  });

  it("wholeMs makes any computed limit usable", () => {
    expect(wholeMs(1_234_960.4)).toBe(1_234_960);
    expect(wholeMs(0.2)).toBe(1);
    expect(wholeMs(-5)).toBe(1);
    expect(wholeMs(Number.NaN, 90_000)).toBe(90_000);
    expect(wholeMs(undefined, 90_000.6)).toBe(90_001);
    expect(wholeMs(Number.POSITIVE_INFINITY)).toBe(120_000);
    expect(wholeMs(1e15)).toBe(MAX_TIMER_MS); // Node turns anything over 2^31-1 into 1 ms
  });

  it("timeoutSignal never throws, for anything", () => {
    for (const v of [2787.3517 * 400, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e15, "5000", null, undefined]) {
      expect(() => timeoutSignal(v)).not.toThrow();
    }
  });

  it("the OpenRouter client sends the request when the limit is a fraction, NaN or infinite", async () => {
    for (const timeoutMs of [180_000.7, Number.NaN, Number.POSITIVE_INFINITY, 0.4]) {
      let seen: AbortSignal | undefined;
      const client = new OpenRouterHttp({
        apiKey: "sk-or-test-key-123456",
        maxHttpRetries: 0,
        fetch: (async (_u: unknown, init?: RequestInit) => {
          seen = init?.signal ?? undefined;
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
      });
      await expect(client.postJson("/x", { json: {} }, undefined, timeoutMs), String(timeoutMs)).resolves.toEqual({ ok: true });
      expect(seen).toBeDefined();
    }
  });

  it("the subtitle-site client survives a fractional limit too", async () => {
    const res = await http({ fetch: (async () => new Response("hi")) as unknown as typeof fetch, timeoutMs: 12_000.5 }, "https://example.test/x", { timeoutMs: 8_333.3 });
    expect(res.status).toBe(200);
  });
});
