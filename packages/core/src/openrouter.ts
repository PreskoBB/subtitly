import { ProviderError } from "./errors.js";
import { timeoutSignal } from "./util/timeout.js";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface OpenRouterConfig {
  /** OpenRouter API key. Never logged; scrubbed from error messages. */
  apiKey: string;
  /** Default https://openrouter.ai/api/v1 (override for a mock server in tests). */
  baseUrl?: string;
  /** Injected fetch (tests, extension service workers). Default globalThis.fetch. */
  fetch?: typeof fetch;
  /** Sent as X-Title. Default "Subtitly". */
  appTitle?: string;
  /** Sent as HTTP-Referer when set. */
  referer?: string;
  /** Retries for 429 / 5xx / network failures. Default 3. */
  maxHttpRetries?: number;
  /**
   * Retries for a 429 (rate limit) alone. Default: the same as maxHttpRetries. The chat client sets 0: the
   * rate-limit scheduler (translate/scheduler.ts) owns 429s, so it can slow every call down, not just retry one.
   */
  rateLimitRetries?: number;
  /** Base back-off in ms (doubles per attempt, +jitter). Default 600. */
  retryBaseMs?: number;
  /** Per-request timeout in ms. Default 120000. */
  timeoutMs?: number;
  /** Injected sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Remove the key (and any bearer token) from a string before it goes into a message or log. */
export function redactSecrets(text: string, apiKey?: string): string {
  let out = text
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, "Bearer [redacted]")
    .replace(/sk-or-[A-Za-z0-9_\-]+/g, "[redacted-key]")
    .replace(/gsk_[A-Za-z0-9]{20,}/g, "[redacted-key]")
    .replace(/AIza[A-Za-z0-9_\-]{30,}/g, "[redacted-key]");
  if (apiKey && apiKey.length >= 8) out = out.split(apiKey).join("[redacted-key]");
  return out;
}

function describeStatus(status: number): string {
  switch (status) {
    case 400:
      return "bad request";
    case 401:
      return "invalid or missing API key";
    case 402:
      return "out of credits";
    case 403:
      return "forbidden (key permissions or moderation)";
    case 404:
      return "not found (model or route)";
    case 408:
      return "request timeout";
    case 413:
      return "payload too large";
    case 429:
      return "rate limited";
    default:
      return status >= 500 ? "provider error" : "request failed";
  }
}

/** Read an error message out of an OpenRouter error body ({error:{message,code}}). */
function errorMessageOf(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown; code?: unknown; metadata?: { raw?: unknown } } | string };
    if (typeof j.error === "string") return j.error;
    const msg = j.error?.message;
    const raw = j.error?.metadata?.raw;
    const parts = [typeof msg === "string" ? msg : "", typeof raw === "string" ? raw : ""].filter(Boolean);
    if (parts.length) return parts.join(" | ");
  } catch {
    /* not JSON */
  }
  return body.slice(0, 300);
}

export type RequestBody = { json: unknown } | { form: FormData };

/**
 * POST to an OpenRouter route with retry, timeout and secret-safe errors.
 * Returns the parsed JSON body. Throws ProviderError.
 */
export class OpenRouterHttp {
  private readonly cfg: Required<Omit<OpenRouterConfig, "referer" | "fetch" | "sleep" | "rateLimitRetries">> & Pick<OpenRouterConfig, "referer"> & { rateLimitRetries: number };
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: OpenRouterConfig) {
    if (!config.apiKey) throw new ProviderError("OpenRouter API key is empty", { status: 401 });
    this.cfg = {
      apiKey: config.apiKey,
      baseUrl: (config.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/+$/, ""),
      appTitle: config.appTitle ?? "Subtitly",
      referer: config.referer,
      maxHttpRetries: config.maxHttpRetries ?? 3,
      rateLimitRetries: config.rateLimitRetries ?? config.maxHttpRetries ?? 3,
      retryBaseMs: config.retryBaseMs ?? 600,
      timeoutMs: config.timeoutMs ?? 120_000,
    };
    this.fetchImpl = config.fetch ?? ((...args) => globalThis.fetch(...args));
    this.sleep = config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async postJson(route: string, body: RequestBody, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
    const url = `${this.cfg.baseUrl}${route}`;
    let attempt = 0;
    for (;;) {
      try {
        return await this.once(url, body, signal, timeoutMs ?? this.cfg.timeoutMs);
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError(redactSecrets(String(err), this.cfg.apiKey), { retryable: true, cause: err });
        if (signal?.aborted) throw new ProviderError("request aborted", { cause: err });
        const limit = e.status === 429 ? this.cfg.rateLimitRetries : this.cfg.maxHttpRetries;
        if (!e.retryable || attempt >= limit) throw e;
        const retryAfter = e.retryAfterMs;
        const backoff = retryAfter ?? this.cfg.retryBaseMs * 2 ** attempt + Math.floor(Math.random() * 200);
        attempt += 1;
        await this.sleep(Math.min(backoff, 30_000));
      }
    }
  }

  private async once(url: string, body: RequestBody, signal: AbortSignal | undefined, timeoutMs: number): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      "X-Title": this.cfg.appTitle,
    };
    if (this.cfg.referer) headers["HTTP-Referer"] = this.cfg.referer;
    let payload: string | FormData;
    if ("json" in body) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body.json);
    } else {
      payload = body.form; // fetch sets the multipart boundary itself
    }
    // AbortSignal.timeout throws on a fraction (ERR_OUT_OF_RANGE), so whatever a caller computed is made whole here
    const timeout = timeoutSignal(timeoutMs, this.cfg.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "POST", headers, body: payload, signal: sig });
    } catch (err) {
      const timedOut = timeout.aborted;
      throw new ProviderError(timedOut ? "request timed out" : `network error: ${redactSecrets(String(err), this.cfg.apiKey)}`, {
        retryable: !signal?.aborted,
        cause: err,
      });
    }
    const text = await res.text();
    if (!res.ok) {
      const detail = redactSecrets(errorMessageOf(text), this.cfg.apiKey);
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
      throw new ProviderError(`OpenRouter ${res.status} ${describeStatus(res.status)}: ${detail}`, {
        status: res.status,
        retryable: RETRY_STATUS.has(res.status),
        body: redactSecrets(text.slice(0, 500), this.cfg.apiKey),
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      });
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ProviderError("OpenRouter returned a non-JSON body", { status: res.status, retryable: true, body: text.slice(0, 200) });
    }
    // OpenRouter can return HTTP 200 with {error:{...}} when the upstream provider failed mid-request.
    const embedded = (json as { error?: { message?: unknown; code?: unknown } } | null)?.error;
    if (embedded && typeof embedded === "object") {
      const code = typeof embedded.code === "number" ? embedded.code : undefined;
      throw new ProviderError(`OpenRouter error: ${redactSecrets(errorMessageOf(text), this.cfg.apiKey)}`, {
        status: code,
        retryable: code === undefined || RETRY_STATUS.has(code),
        body: redactSecrets(text.slice(0, 500), this.cfg.apiKey),
      });
    }
    return json;
  }
}

/** "Retry-After": seconds, or an HTTP date. Returns ms, or undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export interface KeyRateLimit {
  /** Requests allowed per interval. */
  requests: number;
  intervalSec: number;
}

/**
 * What the key says about its own rate limit (GET /api/v1/key). Since 2026 OpenRouter reports
 * `{requests: -1, interval: "10s", note: "deprecated, safe to ignore"}` for ordinary keys, and the real
 * per-model limits of new accounts only show up in the text of a 429. Returns undefined unless the
 * endpoint gives a real, positive number.
 */
export async function fetchKeyRateLimit(config: Pick<OpenRouterConfig, "apiKey" | "baseUrl" | "fetch">): Promise<KeyRateLimit | undefined> {
  try {
    const f = config.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
    const res = await f(`${(config.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/+$/, "")}/key`, { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return undefined;
    const rl = ((await res.json()) as { data?: { rate_limit?: { requests?: unknown; interval?: unknown; note?: unknown } } }).data?.rate_limit;
    if (!rl || typeof rl.requests !== "number" || !(rl.requests > 0)) return undefined;
    const m = /^(\d+)\s*(ms|s|m|h)?$/.exec(typeof rl.interval === "string" ? rl.interval.trim() : "");
    if (!m) return undefined;
    const unit = { ms: 0.001, s: 1, m: 60, h: 3600 }[(m[2] ?? "s") as "ms" | "s" | "m" | "h"];
    return { requests: rl.requests, intervalSec: Number(m[1]) * unit };
  } catch {
    return undefined;
  }
}
