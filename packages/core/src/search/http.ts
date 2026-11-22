import { decodeEntities } from "../formats/text.js";
import { timeoutSignal } from "../util/timeout.js";
import { type ProviderContext, SearchError } from "./types.js";

export class SearchTimeoutError extends SearchError {
  constructor(url: string) {
    super(`timed out: ${url}`, undefined, url);
    this.name = "SearchTimeoutError";
  }
}

/** A desktop-browser User-Agent; some sources refuse an empty or library one. */
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

export interface HttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  timeoutMs?: number;
}

export interface HttpResult {
  status: number;
  ok: boolean;
  headers: Headers;
  bytes: Uint8Array;
  url: string;
}

/** One HTTP call with a hard timeout and the caller's abort signal. Never throws on a non-2xx status. */
export async function http(ctx: ProviderContext, url: string, init: HttpInit = {}): Promise<HttpResult> {
  const timeout = timeoutSignal(init.timeoutMs ?? ctx.timeoutMs, 12_000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const headers: Record<string, string> = { "user-agent": ctx.userAgent ?? BROWSER_UA, ...init.headers };
  try {
    const res = await ctx.fetch(url, { method: init.method ?? "GET", headers, body: init.body, signal, redirect: "follow" });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, ok: res.ok, headers: res.headers, bytes, url: res.url || url };
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    const name = (e as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new SearchTimeoutError(url);
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    throw new SearchError(`network error${code ? ` (${code})` : ""}: ${url}`, undefined, url);
  }
}

export function expectOk(r: HttpResult, what: string): HttpResult {
  if (!r.ok) throw new SearchError(`${what}: HTTP ${r.status}`, r.status, r.url);
  return r;
}

export function decodeText(bytes: Uint8Array, label = "utf-8"): string {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export async function getJson<T>(ctx: ProviderContext, url: string, what: string, init: HttpInit = {}): Promise<T> {
  const r = expectOk(await http(ctx, url, { ...init, headers: { accept: "application/json", ...init.headers } }), what);
  try {
    return JSON.parse(decodeText(r.bytes)) as T;
  } catch {
    throw new SearchError(`${what}: reply is not JSON`, r.status, r.url);
  }
}

/** Visible text of an HTML fragment: tags removed, entities decoded, whitespace collapsed. */
export function htmlText(fragment: string): string {
  return decodeEntities(fragment.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** File name from a Content-Disposition header. */
export function fileNameFromDisposition(h: string | null | undefined): string | undefined {
  if (!h) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(h);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(h);
  return plain?.[1]?.trim();
}

/** Run the same async task over a list with at most `limit` in flight. Results keep the input order. */
export async function mapLimit<T, U>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<U>): Promise<U[]> {
  const out = new Array<U>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return out;
}
