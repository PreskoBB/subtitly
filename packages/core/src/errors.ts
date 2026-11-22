/** Error from a model provider (OpenRouter) or from validating what it returned. */
export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  /** Short response body excerpt for diagnostics. Never contains the request headers or the API key. */
  readonly body: string | undefined;
  /** How long the provider asked us to wait (Retry-After), in ms, when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, opts: { status?: number; retryable?: boolean; body?: string; cause?: unknown; retryAfterMs?: number } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ProviderError";
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.body = opts.body;
    this.retryAfterMs = opts.retryAfterMs;
  }

  /** 402: out of credits. */
  get isOutOfCredits(): boolean {
    return this.status === 402;
  }
}

/** The model answered but the answer is unusable (bad JSON, wrong ids, ...). */
export class ModelReplyError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "ModelReplyError";
  }
}
