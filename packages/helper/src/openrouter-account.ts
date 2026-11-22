/**
 * OpenRouter account helpers: what the key can do (GET /api/v1/key) and the "Connect" sign-in
 * (OAuth PKCE with a localhost callback, same flow as tools/connect-openrouter.mjs).
 */
import { createHash, randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import { hostname } from "node:os";
import { OPENROUTER_BASE_URL, redactSecrets } from "@subtitly/core";

export interface AccountInfo {
  connected: boolean;
  /** Why we could not tell: "invalid" (key rejected) or "unreachable" (network). */
  problem?: "invalid" | "unreachable";
  label?: string;
  usageUsd?: number;
  limitUsd?: number | null;
  limitRemainingUsd?: number | null;
  isFreeTier?: boolean;
  /** Credit left on the account (bought minus used), when OpenRouter answers /credits. */
  creditLeftUsd?: number;
}

export async function fetchAccountInfo(key: string, fetchImpl: typeof fetch = fetch, baseUrl = OPENROUTER_BASE_URL): Promise<AccountInfo> {
  try {
    const res = await fetchImpl(`${baseUrl}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401 || res.status === 403) return { connected: false, problem: "invalid" };
    if (!res.ok) return { connected: false, problem: "unreachable" };
    const body = (await res.json()) as { data?: Record<string, unknown> };
    const d = body.data ?? {};
    const num = (v: unknown): number | null | undefined => (typeof v === "number" ? v : v === null ? null : undefined);
    const info: AccountInfo = { connected: true };
    if (typeof d.label === "string") info.label = d.label;
    const usage = num(d.usage);
    if (typeof usage === "number") info.usageUsd = usage;
    const limit = num(d.limit);
    if (limit !== undefined) info.limitUsd = limit;
    const left = num(d.limit_remaining);
    if (left !== undefined) info.limitRemainingUsd = left;
    if (typeof d.is_free_tier === "boolean") info.isFreeTier = d.is_free_tier;
    // the account's credit: not every key may read it, so a refusal just means we show the key's own numbers
    try {
      const c = await fetchImpl(`${baseUrl}/credits`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8_000) });
      if (c.ok) {
        const cd = ((await c.json()) as { data?: { total_credits?: unknown; total_usage?: unknown } }).data;
        if (typeof cd?.total_credits === "number" && typeof cd.total_usage === "number") info.creditLeftUsd = Math.max(0, cd.total_credits - cd.total_usage);
      }
    } catch {
      /* optional */
    }
    return info;
  } catch {
    return { connected: false, problem: "unreachable" };
  }
}

const b64url = (buf: Buffer): string => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export type ConnectState = "idle" | "pending" | "connected" | "failed";

const page = (title: string, text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:20px Segoe UI,system-ui,sans-serif;background:#f6f4ef;color:#1d1b17;display:grid;place-items:center;height:90vh;margin:0"><div style="text-align:center"><h1 style="font-weight:600">${title}</h1><p style="color:#5a554b">${text}</p></div>`;

/** One sign-in at a time. start() returns the URL to open; the key arrives on the loopback callback and goes to onKey. */
export class OpenRouterConnect {
  state: ConnectState = "idle";
  private servers: Server[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly onKey: (key: string) => Promise<void>,
    private readonly opts: { fetch?: typeof fetch; baseUrl?: string; authUrl?: string; label?: string } = {},
  ) {}

  async start(): Promise<string> {
    this.stop();
    this.state = "pending";
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const state = b64url(randomBytes(16));

    const handler = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.get("state") !== state) {
        this.state = "failed";
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(page("Not connected", "The sign-in was cancelled. Go back to Subtitly and try again."));
        this.stop();
        return;
      }
      try {
        const key = await this.exchange(code, verifier);
        await this.onKey(key);
        this.state = "connected";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page("Connected", "Subtitly can use your OpenRouter account now. You can close this tab."));
      } catch (e) {
        this.state = "failed";
        res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" }).end(page("Not connected", redactSecrets(String((e as Error).message)).slice(0, 200)));
      }
      this.stop();
    };

    const v4 = createServer((q, s) => void handler(q, s));
    await new Promise<void>((r) => v4.listen(0, "127.0.0.1", r));
    this.servers.push(v4);
    const port = (v4.address() as { port: number }).port;
    // Browsers may resolve "localhost" to ::1, so listen there too when possible.
    const v6 = createServer((q, s) => void handler(q, s));
    await new Promise<void>((r) => {
      v6.once("error", () => r());
      v6.listen(port, "::1", () => r());
    });
    if (v6.listening) this.servers.push(v6);

    const url = new URL(this.opts.authUrl ?? "https://openrouter.ai/auth");
    url.searchParams.set("callback_url", `http://localhost:${port}/callback`);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("key_label", this.opts.label ?? `Subtitly (${hostname()})`);
    url.searchParams.set("state", state);
    this.timer = setTimeout(() => {
      if (this.state === "pending") this.state = "failed";
      this.stop();
    }, 10 * 60_000);
    this.timer.unref();
    return url.toString();
  }

  private async exchange(code: string, verifier: string): Promise<string> {
    const f = this.opts.fetch ?? fetch;
    const res = await f(`${this.opts.baseUrl ?? OPENROUTER_BASE_URL}/auth/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.trim(), code_verifier: verifier, code_challenge_method: "S256" }),
    });
    const body = (await res.json().catch(() => ({}))) as { key?: string };
    if (!res.ok || !body.key) throw new Error(`OpenRouter refused the sign-in (${res.status})`);
    return body.key;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const s of this.servers) s.close();
    this.servers = [];
  }
}

