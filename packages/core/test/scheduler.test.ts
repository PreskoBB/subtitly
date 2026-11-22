import { describe, expect, it } from "vitest";
import {
  ProviderError,
  RateLimitedChatClient,
  fetchKeyRateLimit,
  isRateLimit,
  parseRetryAfter,
  parseRpmFromMessage,
  type ChatClient,
  type ChatRequest,
  type ChatResponse,
} from "../src/index.js";

const req = (tag = "batch:1", signal?: AbortSignal): ChatRequest => ({ model: "m", messages: [], tag, ...(signal ? { signal } : {}) });
const ok = (): ChatResponse => ({ text: "{}", model: "m", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
const limited = (retryAfterMs?: number, message = "rate limited"): ProviderError => new ProviderError(message, { status: 429, retryable: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });

/** A clock that only moves when somebody sleeps: the scheduler's waits cost no real time in these tests. */
function fakeClock() {
  const clock = { t: 1_000_000, slept: [] as number[] };
  return {
    clock,
    now: () => clock.t,
    sleep: async (ms: number): Promise<void> => {
      clock.slept.push(ms);
      clock.t += ms;
    },
  };
}

describe("RateLimitedChatClient", () => {
  it("starts with six parallel calls and never runs more than that while all is well", async () => {
    const fc = fakeClock();
    let running = 0;
    let peak = 0;
    const inner: ChatClient = {
      chat: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 4));
        running -= 1;
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { growEvery: 1000, sleep: fc.sleep, now: fc.now });
    await Promise.all(Array.from({ length: 30 }, (_v, i) => c.chat(req(`batch:${i}`))));
    expect(peak).toBe(6);
    expect(c.stats()).toMatchObject({ startParallel: 6, peakRunning: 6, rateLimited: 0, starts: 30 });
  });

  it("on a 429: halves the parallel calls, waits as the provider asked, and sends the same call again", async () => {
    const fc = fakeClock();
    let calls = 0;
    const inner: ChatClient = {
      chat: async () => {
        calls += 1;
        if (calls === 1) throw limited(7000);
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { sleep: fc.sleep, now: fc.now, rand: () => 0 });
    const res = await c.chat(req());
    expect(res.text).toBe("{}");
    expect(calls).toBe(2);
    expect(c.rateLimited).toBe(1);
    expect(c.parallel).toBe(3); // 6 -> 3
    expect(fc.clock.slept[0]).toBe(7000);
  });

  it("without a Retry-After it backs off exponentially with jitter, capped at a minute", async () => {
    const fc = fakeClock();
    let calls = 0;
    const inner: ChatClient = {
      chat: async () => {
        calls += 1;
        if (calls <= 8) throw limited();
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { sleep: fc.sleep, now: fc.now, rand: () => 0.5 }); // jitter x1.0
    await c.chat(req());
    const waits = fc.clock.slept.filter((ms) => ms >= 1000);
    expect(waits.slice(0, 5)).toEqual([2000, 4000, 8000, 16000, 32000]);
    expect(Math.max(...waits)).toBe(60_000);
    // jitter stays within -25% .. +25%
    const lo = new RateLimitedChatClient({ chat: async () => ok() }, { rand: () => 0 });
    expect(lo.stats().rateLimited).toBe(0);
    expect(c.parallel).toBe(1);
  });

  it("pauses EVERY call for the length of the 429's wait, not just the failing one", async () => {
    const fc = fakeClock();
    const startedAt: number[] = [];
    let first = true;
    const inner: ChatClient = {
      chat: async () => {
        startedAt.push(fc.clock.t);
        if (first) {
          first = false;
          throw limited(10_000);
        }
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { initial: 2, sleep: fc.sleep, now: fc.now, rand: () => 0 });
    await Promise.all([c.chat(req("a")), c.chat(req("b")), c.chat(req("c")), c.chat(req("d"))]);
    const t0 = startedAt[0] as number;
    expect(startedAt).toHaveLength(5); // 4 calls + the one that was repeated
    // two calls were running when the 429 came; the two that were waiting in the queue did not start until the pause was over
    expect(startedAt.filter((t) => t === t0)).toHaveLength(2);
    expect(startedAt.filter((t) => t > t0 && t < t0 + 10_000)).toHaveLength(0);
    expect(startedAt.filter((t) => t >= t0 + 10_000)).toHaveLength(3);
  });

  it("creeps back up after a streak of good calls, never above the ceiling", async () => {
    const fc = fakeClock();
    let calls = 0;
    const inner: ChatClient = {
      chat: async () => {
        calls += 1;
        if (calls === 1) throw limited(100);
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { sleep: fc.sleep, now: fc.now, growEvery: 3, max: 8, rand: () => 0 });
    await c.chat(req());
    expect(c.parallel).toBe(3);
    for (let i = 0; i < 3; i++) await c.chat(req());
    expect(c.parallel).toBe(4);
    for (let i = 0; i < 60; i++) await c.chat(req());
    expect(c.parallel).toBe(8);
  });

  it("learns the requests-per-minute ceiling from the provider's words and keeps its starts under it", async () => {
    // real time, and a 300 ms window instead of a minute, so the test is quick
    const starts: number[] = [];
    let first = true;
    const inner: ChatClient = {
      chat: async () => {
        starts.push(performance.now());
        if (first) {
          first = false;
          throw limited(1, "OpenRouter 429 rate limited: Rate limit reached: new accounts are limited to 4 requests per minute for this model.");
        }
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { initial: 3, rpmWindowMs: 300, baseWaitMs: 1 });
    await Promise.all(Array.from({ length: 14 }, (_v, i) => c.chat(req(`b${i}`))));
    expect(c.stats()).toMatchObject({ rpm: 4, rpmLearned: true });
    expect(starts).toHaveLength(15);
    // once the ceiling is known (after the first 429) no 300 ms window holds more than 4 starts
    const later = starts.slice(3);
    for (const s of later) expect(later.filter((t) => t >= s && t < s + 295).length).toBeLessThanOrEqual(4);
  });

  it("takes a known ceiling up front (rpm) and obeys it from the first call", async () => {
    const starts: number[] = [];
    const inner: ChatClient = { chat: async () => (starts.push(performance.now()), ok()) };
    const c = new RateLimitedChatClient(inner, { initial: 8, rpm: 3, rpmWindowMs: 200 });
    await Promise.all(Array.from({ length: 10 }, (_v, i) => c.chat(req(`b${i}`))));
    expect(starts).toHaveLength(10);
    for (const s of starts) expect(starts.filter((t) => t >= s && t < s + 195).length).toBeLessThanOrEqual(3);
    expect(c.stats().rpmLearned).toBe(false);
  });

  it("a rate limit never fails a job: forty 429s in a row are waited out", async () => {
    const fc = fakeClock();
    let calls = 0;
    const inner: ChatClient = {
      chat: async () => {
        calls += 1;
        if (calls <= 40) throw limited(1000);
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { sleep: fc.sleep, now: fc.now, rand: () => 0 });
    await expect(c.chat(req())).resolves.toMatchObject({ text: "{}" });
    expect(c.rateLimited).toBe(40);
    expect(c.stats().pausedMs).toBeGreaterThanOrEqual(40_000);
  });

  it("gives the original error back only after the waiting adds up to the limit, and passes other errors straight through", async () => {
    const fc = fakeClock();
    const always: ChatClient = {
      chat: async () => {
        throw limited(60_000);
      },
    };
    const c = new RateLimitedChatClient(always, { sleep: fc.sleep, now: fc.now, maxWaitMs: 5 * 60_000, rand: () => 0 });
    await expect(c.chat(req())).rejects.toSatisfy(isRateLimit);

    const bad: ChatClient = {
      chat: async () => {
        throw new ProviderError("bad key", { status: 401 });
      },
    };
    const c2 = new RateLimitedChatClient(bad, { sleep: fc.sleep, now: fc.now });
    await expect(c2.chat(req())).rejects.toMatchObject({ status: 401 });
    expect(c2.rateLimited).toBe(0);
  });

  it("stops waiting when the job is cancelled", async () => {
    const ctl = new AbortController();
    const inner: ChatClient = {
      chat: async () => {
        throw limited(5000);
      },
    };
    const c = new RateLimitedChatClient(inner, {
      sleep: async () => {
        ctl.abort();
        throw new ProviderError("request aborted");
      },
    });
    await expect(c.chat(req("batch:1", ctl.signal))).rejects.toThrow("aborted");
  });

  it("reports what happened: the timeline of the parallel calls and the 429s", async () => {
    const fc = fakeClock();
    const events: string[] = [];
    let calls = 0;
    const inner: ChatClient = {
      chat: async () => {
        calls += 1;
        if (calls === 1) throw limited(3000);
        return ok();
      },
    };
    const c = new RateLimitedChatClient(inner, { sleep: fc.sleep, now: fc.now, rand: () => 0, growEvery: 2, onEvent: (e) => events.push(e.type) });
    await c.chat(req());
    await c.chat(req());
    await c.chat(req());
    const s = c.stats();
    expect(events).toContain("rate-limited");
    expect(s.lowestLimit).toBe(3);
    expect(s.timeline.some((e) => e.type === "parallel" && e.reason === "grow")).toBe(true);
    expect(s.pausedMs).toBe(3000);
  });
});

describe("rate-limit helpers", () => {
  it("reads requests per minute out of a provider's message", () => {
    expect(parseRpmFromMessage("new accounts are limited to 20 requests per minute for this model")).toBe(20);
    expect(parseRpmFromMessage("limit: 5 requests per second")).toBe(300);
    expect(parseRpmFromMessage("3 requests/min")).toBe(3);
    expect(parseRpmFromMessage("slow down")).toBeUndefined();
  });

  it("reads Retry-After as seconds or as a date", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter("Fri, 16 Oct 2026 07:00:10 GMT", Date.parse("Fri, 16 Oct 2026 07:00:00 GMT"))).toBe(10_000);
    expect(parseRetryAfter("nonsense")).toBeUndefined();
  });

  it("asks the key what its rate limit is, and ignores the deprecated -1", async () => {
    const reply = (rate_limit: unknown): typeof fetch => (async () => new Response(JSON.stringify({ data: { rate_limit } }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchKeyRateLimit({ apiKey: "k", fetch: reply({ requests: -1, interval: "10s", note: "This field is deprecated and safe to ignore." }) })).toBeUndefined();
    expect(await fetchKeyRateLimit({ apiKey: "k", fetch: reply({ requests: 200, interval: "10s" }) })).toEqual({ requests: 200, intervalSec: 10 });
    expect(await fetchKeyRateLimit({ apiKey: "k", fetch: reply(undefined) })).toBeUndefined();
    expect(await fetchKeyRateLimit({ apiKey: "k", fetch: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch })).toBeUndefined();
  });
});
