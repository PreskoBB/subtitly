export { ProviderError as ChatError } from "../errors.js";
import { type CallRecord, type Usage, sumUsage } from "../types.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** null = do not send a reasoning parameter at all; undefined = the default ("minimal": reasoning multiplies the cost). */
export function resolveEffort(e: ReasoningEffort | null | undefined): ReasoningEffort | undefined {
  return e === null ? undefined : (e ?? "minimal");
}

/**
 * Extra completion tokens to leave room for hidden reasoning: on most providers the reasoning
 * budget is spent from max_tokens, so a medium-effort call with the old 4096 cap can run out
 * before it writes the answer. 0 for the default "minimal" (so existing requests are unchanged).
 */
export function reasoningAllowance(e: ReasoningEffort | undefined): number {
  switch (e) {
    case "low":
      return 2000;
    case "medium":
      return 6000;
    case "high":
      return 12_000;
    case "xhigh":
      return 16_000;
    default:
      return 0;
  }
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Ask for a single JSON object as the reply. */
  json?: boolean;
  /** Reasoning effort where the model supports it. Translation uses "minimal": reasoning multiplies cost. */
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  /** Label that shows up in cost reports, e.g. "bible" or "batch:3". */
  tag?: string;
}

export interface ChatResponse {
  text: string;
  usage: Usage;
  /** Model that actually answered (providers may route). */
  model: string;
  finishReason?: string;
}

/** The only thing the translation engine needs from an LLM provider. */
export interface ChatClient {
  chat(req: ChatRequest): Promise<ChatResponse>;
}

/** Collects every model call so a run can report real tokens and cost. */
export class UsageTracker {
  readonly calls: CallRecord[] = [];

  record(rec: CallRecord): void {
    this.calls.push(rec);
  }

  total(): Usage {
    return sumUsage(this.calls.map((c) => c.usage));
  }

  /** Totals grouped by the tag prefix before ":" ("batch:3" -> "batch"). */
  byGroup(): Map<string, CallGroup> {
    return summarizeCalls(this.calls);
  }
}

export interface CallGroup {
  calls: number;
  /** Sum of the individual call durations (wall time is shorter when calls overlap). */
  ms: number;
  usage: Usage;
}

/** Group call records by the tag prefix before ":" ("batch:3:retry1" -> "batch"). */
export function summarizeCalls(calls: readonly CallRecord[]): Map<string, CallGroup> {
  const out = new Map<string, CallGroup>();
  for (const c of calls) {
    const group = c.tag.split(":")[0] as string;
    const cur = out.get(group) ?? { calls: 0, ms: 0, usage: sumUsage([]) };
    cur.calls += 1;
    cur.ms += c.ms;
    cur.usage = sumUsage([cur.usage, c.usage]);
    out.set(group, cur);
  }
  return out;
}

/** Wrap a client so every successful call is recorded in `tracker`. */
export function trackUsage(client: ChatClient, tracker: UsageTracker, now: () => number = () => Date.now()): ChatClient {
  return {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const t0 = now();
      const res = await client.chat(req);
      tracker.record({ tag: req.tag ?? "chat", model: res.model || req.model, ms: now() - t0, usage: res.usage });
      return res;
    },
  };
}
