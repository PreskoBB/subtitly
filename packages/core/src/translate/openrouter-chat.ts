import { ProviderError } from "../errors.js";
import { OpenRouterHttp, type OpenRouterConfig } from "../openrouter.js";
import type { Usage } from "../types.js";
import type { ChatClient, ChatRequest, ChatResponse } from "./chat.js";

export interface OpenRouterChatConfig extends OpenRouterConfig {
  /**
   * Extra body fields merged into every request (e.g. `{ provider: { sort: "latency" } }`).
   * A function receives the model id so a per-model tweak is possible once the bake-off finds one.
   */
  extraBody?: Record<string, unknown> | ((model: string) => Record<string, unknown>);
}

interface ChatCompletionJson {
  id?: string;
  model?: string;
  choices?: {
    finish_reason?: string | null;
    native_finish_reason?: string | null;
    message?: { content?: unknown; refusal?: unknown; reasoning?: unknown };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

/** Chat completions through OpenRouter (https://openrouter.ai/docs/api-reference/chat-completion). */
export class OpenRouterChatClient implements ChatClient {
  private readonly http: OpenRouterHttp;

  constructor(private readonly config: OpenRouterChatConfig) {
    // a 429 goes straight to the caller (the rate-limit scheduler slows all calls down); other failures are retried here
    this.http = new OpenRouterHttp({ rateLimitRetries: 0, ...config });
  }

  /** The JSON body that would be sent; exposed for tests and `--dry-run`. */
  buildBody(req: ChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream: false,
      // asks OpenRouter to report the real cost in `usage.cost`
      usage: { include: true },
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.json) body.response_format = { type: "json_object" };
    if (req.reasoningEffort !== undefined) body.reasoning = { effort: req.reasoningEffort };
    const extra = typeof this.config.extraBody === "function" ? this.config.extraBody(req.model) : this.config.extraBody;
    return extra ? { ...body, ...extra } : body;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const json = (await this.http.postJson("/chat/completions", { json: this.buildBody(req) }, req.signal)) as ChatCompletionJson;
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      const refusal = typeof choice?.message?.refusal === "string" ? choice.message.refusal : undefined;
      throw new ProviderError(
        refusal ? `model refused: ${refusal.slice(0, 200)}` : `empty reply (finish_reason ${choice?.finish_reason ?? "unknown"})`,
        { retryable: true },
      );
    }
    const u = json.usage ?? {};
    const usage: Usage = {
      promptTokens: u.prompt_tokens ?? 0,
      completionTokens: u.completion_tokens ?? 0,
      totalTokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
    };
    if (u.completion_tokens_details?.reasoning_tokens !== undefined) usage.reasoningTokens = u.completion_tokens_details.reasoning_tokens;
    if (typeof u.cost === "number") usage.costUsd = u.cost;
    return {
      text: content,
      usage,
      model: json.model ?? req.model,
      finishReason: choice?.finish_reason ?? undefined,
    };
  }
}
