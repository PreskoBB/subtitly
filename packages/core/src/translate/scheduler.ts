import { ProviderError } from "../errors.js";
import type { ChatClient, ChatRequest, ChatResponse } from "./chat.js";

/**
 * Rate-limit-aware scheduling of model calls.
 *
 * New OpenRouter accounts are limited per model ("20 requests per minute"), and a 429 used to kill a whole
 * film after half of it was paid for. This wraps any ChatClient and:
 *  - starts with a modest number of parallel calls (default 6) and creeps up by one after a streak of good calls;
 *  - on a 429 halves the parallel calls, pauses EVERY call for the time the provider asked (Retry-After), or for an
 *    exponential back-off with jitter, and sends the same call again: a 429 never fails a job;
 *  - learns the request-per-minute ceiling from the provider's own words ("limited to 20 requests per minute")
 *    and then keeps its starts under it, instead of finding it out again with the next 429;
 *  - can be given the ceiling up front (`rpm`, `max`).
 * Only a pause that adds up to `maxWaitMs` (default 30 minutes) for one call, or a cancelled job, ends it.
 */

export interface SchedulerOptions {
  /** Parallel calls to start with. Default 6. */
  initial?: number;
  /** Never go below / above this. Defaults 1 and max(16, initial). */
  min?: number;
  max?: number;
  /** Requests per minute the account may make, when known. Learned from a 429 message when not given. */
  rpm?: number;
  /** Length of the window the requests-per-minute ceiling is counted over. Default 60000 (tests use a short one). */
  rpmWindowMs?: number;
  /** Good calls in a row before one more parallel call is allowed. Default 3. */
  growEvery?: number;
  /** First pause after a 429 without a Retry-After; doubles with every 429 in a row, capped at 60 s. Default 2 s. */
  baseWaitMs?: number;
  /** Total time one call may spend waiting out rate limits before the error is passed on. Default 30 min. */
  maxWaitMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  rand?: () => number;
  now?: () => number;
  onEvent?: (e: SchedulerEvent) => void;
}

export type SchedulerEvent =
  | { type: "rate-limited"; atMs: number; waitMs: number; parallel: number; rpm?: number; retryAfter: boolean }
  | { type: "parallel"; atMs: number; parallel: number; reason: "grow" | "rate-limit" };

export interface SchedulerStats {
  /** 429s seen (each one was waited out). */
  rateLimited: number;
  /** Total pause imposed on the calls. */
  pausedMs: number;
  startParallel: number;
  /** Highest / lowest number of calls running at the same moment, and where the limit is now. */
  peakRunning: number;
  lowestLimit: number;
  limit: number;
  /** Calls started (retries after a 429 count again). */
  starts: number;
  /** Requests-per-minute ceiling in force: given, or learned from the provider's message. */
  rpm?: number;
  rpmLearned: boolean;
  timeline: SchedulerEvent[];
}

export const isRateLimit = (e: unknown): boolean => e instanceof ProviderError && e.status === 429;

/** "limited to 20 requests per minute" and similar: requests per minute, or undefined. */
export function parseRpmFromMessage(text: string): number | undefined {
  const m = /(\d+)\s*(?:requests?|calls?|req)\s*(?:per|\/|a)\s*(second|sec|s|minute|min|m|hour|hr|h)\b/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!(n > 0)) return undefined;
  const unit = (m[2] as string).toLowerCase();
  if (unit.startsWith("s")) return n * 60;
  if (unit.startsWith("h")) return Math.max(1, Math.floor(n / 60));
  return n;
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError("request aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new ProviderError("request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface Waiter {
  resolve(): void;
  reject(e: unknown): void;
}

export class RateLimitedChatClient implements ChatClient {
  private limit: number;
  private active = 0;
  private okStreak = 0;
  private consecutive429 = 0;
  private pausedUntil = 0;
  private waking = false;
  private rpmCap: number | undefined;
  private rpmLearned = false;
  private readonly starts: number[] = [];
  private readonly queue: Waiter[] = [];
  private readonly min: number;
  private readonly max: number;
  private readonly growEvery: number;
  private readonly rpmWindowMs: number;
  private readonly baseWaitMs: number;
  private readonly maxWaitMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly rand: () => number;
  private readonly now: () => number;
  private readonly t0: number;
  private readonly onEvent: ((e: SchedulerEvent) => void) | undefined;
  private readonly startParallel: number;
  private readonly timeline: SchedulerEvent[] = [];
  /** 429s seen so far. */
  rateLimited = 0;
  private pausedMs = 0;
  private peakRunning = 0;
  private lowestLimit: number;
  private totalStarts = 0;

  constructor(
    private readonly inner: ChatClient,
    o: SchedulerOptions = {},
  ) {
    const initial = Math.max(1, Math.floor(o.initial ?? 6));
    this.max = Math.max(initial, Math.floor(o.max ?? 16));
    this.min = Math.max(1, Math.min(Math.floor(o.min ?? 1), initial));
    this.limit = initial;
    this.startParallel = initial;
    this.lowestLimit = initial;
    this.growEvery = Math.max(1, o.growEvery ?? 3);
    this.rpmWindowMs = o.rpmWindowMs ?? 60_000;
    this.baseWaitMs = o.baseWaitMs ?? 2000;
    this.maxWaitMs = o.maxWaitMs ?? 30 * 60_000;
    this.sleep = o.sleep ?? sleepUnlessAborted;
    this.rand = o.rand ?? Math.random;
    this.now = o.now ?? (() => Date.now());
    this.t0 = this.now();
    this.onEvent = o.onEvent;
    if (o.rpm && o.rpm > 0) this.rpmCap = Math.floor(o.rpm);
  }

  /** Parallel calls allowed right now. */
  get parallel(): number {
    return this.limit;
  }

  stats(): SchedulerStats {
    return {
      rateLimited: this.rateLimited,
      pausedMs: this.pausedMs,
      startParallel: this.startParallel,
      peakRunning: this.peakRunning,
      lowestLimit: this.lowestLimit,
      limit: this.limit,
      starts: this.totalStarts,
      ...(this.rpmCap !== undefined ? { rpm: this.rpmCap } : {}),
      rpmLearned: this.rpmLearned,
      timeline: [...this.timeline],
    };
  }

  private emit(e: SchedulerEvent): void {
    this.timeline.push(e);
    this.onEvent?.(e);
  }

  // ------------------------------------------------------------------ slots

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new ProviderError("request aborted"));
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = (): void => {
        const i = this.queue.indexOf(w);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new ProviderError("request aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(w);
      this.pump();
    });
  }

  private release(): void {
    this.active -= 1;
    this.pump();
  }

  /** Let waiting calls start while the limit, the pause and the per-minute ceiling allow it. */
  private pump(): void {
    while (this.queue.length > 0) {
      const t = this.now();
      if (t < this.pausedUntil) return this.wake(this.pausedUntil - t);
      if (this.active >= this.limit) return;
      if (this.rpmCap !== undefined) {
        while (this.starts.length > 0 && (this.starts[0] as number) <= t - this.rpmWindowMs) this.starts.shift();
        if (this.starts.length >= this.rpmCap) return this.wake((this.starts[0] as number) + this.rpmWindowMs - t + 5);
      }
      const w = this.queue.shift() as Waiter;
      this.active += 1;
      this.peakRunning = Math.max(this.peakRunning, this.active);
      this.starts.push(t);
      this.totalStarts += 1;
      w.resolve();
    }
  }

  private wake(ms: number): void {
    if (this.waking) return;
    this.waking = true;
    this.sleep(Math.max(1, ms)).then(
      () => {
        this.waking = false;
        this.pump();
      },
      () => {
        this.waking = false;
        this.pump();
      },
    );
  }

  // ------------------------------------------------------------------ calls

  async chat(req: ChatRequest): Promise<ChatResponse> {
    let waited = 0;
    for (;;) {
      await this.acquire(req.signal);
      let limited: ProviderError | undefined;
      try {
        const res = await this.inner.chat(req);
        this.onGood();
        return res;
      } catch (e) {
        if (!isRateLimit(e) || req.signal?.aborted) throw e;
        limited = e as ProviderError;
      } finally {
        this.release();
      }
      const wait = this.onRateLimited(limited);
      waited += wait;
      if (waited > this.maxWaitMs) throw limited;
      // every call waits out the pause (see pump); this one also stays out of the queue until it is over
      await this.sleep(wait, req.signal);
    }
  }

  private onGood(): void {
    this.consecutive429 = 0;
    this.okStreak += 1;
    if (this.okStreak >= this.growEvery && this.limit < this.max) {
      this.limit += 1;
      this.okStreak = 0;
      this.emit({ type: "parallel", atMs: this.now() - this.t0, parallel: this.limit, reason: "grow" });
      this.pump();
    }
  }

  private onRateLimited(e: ProviderError): number {
    this.rateLimited += 1;
    this.consecutive429 += 1;
    this.okStreak = 0;
    this.limit = Math.max(this.min, Math.floor(this.limit / 2));
    this.lowestLimit = Math.min(this.lowestLimit, this.limit);
    const learned = parseRpmFromMessage(`${e.message} ${e.body ?? ""}`);
    if (learned !== undefined && (this.rpmCap === undefined || learned < this.rpmCap)) {
      this.rpmCap = learned;
      this.rpmLearned = true;
    }
    const hinted = e.retryAfterMs;
    // without a hint: exponential back-off with jitter (x0.75 to x1.25)
    const backoff = Math.min(60_000, this.baseWaitMs * 2 ** Math.min(this.consecutive429 - 1, 6)) * (0.75 + this.rand() * 0.5);
    const wait = Math.max(1, Math.round(hinted !== undefined ? Math.min(hinted, 10 * 60_000) + this.rand() * 250 : backoff));
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + wait);
    this.pausedMs += wait;
    const atMs = this.now() - this.t0;
    this.emit({ type: "parallel", atMs, parallel: this.limit, reason: "rate-limit" });
    this.emit({ type: "rate-limited", atMs, waitMs: wait, parallel: this.limit, ...(this.rpmCap !== undefined ? { rpm: this.rpmCap } : {}), retryAfter: hinted !== undefined });
    return wait;
  }
}

/** The old name of the same thing (the desktop app's job engine used it before it moved into core). */
export { RateLimitedChatClient as AdaptiveChatClient };
