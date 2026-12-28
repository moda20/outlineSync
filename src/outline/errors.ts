export type OutlineErrorKind =
  | "auth"
  | "not-found"
  | "rate-limit"
  | "server"
  | "request"
  | "network"
  | "timeout"
  | "invalid-response";

export interface OutlineFailure {
  readonly method: string;
  readonly attempt: number;
  readonly status?: number | undefined;
  readonly cause?: unknown;
}

export interface RateLimitInfo {
  readonly limit?: number | undefined;
  readonly remaining?: number | undefined;
  readonly resetSeconds?: number | undefined;
}

const RETRYABLE: ReadonlySet<OutlineErrorKind> = new Set(["rate-limit", "server", "network", "timeout"]);

// Nothing here carries text from Outline: the fields are what may safely be logged.
export class OutlineError extends Error {
  readonly kind: OutlineErrorKind;
  readonly method: string;
  readonly attempt: number;
  readonly status: number | undefined;

  constructor(kind: OutlineErrorKind, message: string, failure: OutlineFailure) {
    super(message);
    this.name = this.constructor.name;
    this.kind = kind;
    this.method = failure.method;
    this.attempt = failure.attempt;
    this.status = failure.status;
    if (failure.cause !== undefined) this.cause = failure.cause;
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

export class OutlineAuthError extends OutlineError {
  constructor(failure: OutlineFailure) {
    super("auth", `Outline refused ${failure.method} (HTTP ${failure.status}); check the API key, its scopes and the user's role`, failure);
  }
}

export class OutlineNotFoundError extends OutlineError {
  constructor(failure: OutlineFailure) {
    super("not-found", `Outline has nothing to return for ${failure.method} (HTTP ${failure.status})`, failure);
  }
}

export class OutlineRateLimitError extends OutlineError {
  readonly retryAfterMs: number | undefined;
  readonly rateLimit: RateLimitInfo | undefined;

  constructor(failure: OutlineFailure, retryAfterMs?: number | undefined, rateLimit?: RateLimitInfo | undefined) {
    const wait = retryAfterMs === undefined ? "" : `, Retry-After ${Math.ceil(retryAfterMs / 1000)} s`;
    super("rate-limit", `Outline rate-limited ${failure.method} (HTTP 429) on attempt ${failure.attempt}${wait}`, failure);
    this.retryAfterMs = retryAfterMs;
    this.rateLimit = rateLimit;
  }
}

export class OutlineServerError extends OutlineError {
  constructor(failure: OutlineFailure) {
    super("server", `Outline failed while handling ${failure.method} (HTTP ${failure.status})`, failure);
  }
}

export class OutlineRequestError extends OutlineError {
  constructor(failure: OutlineFailure) {
    super("request", `Outline rejected the request to ${failure.method} (HTTP ${failure.status})`, failure);
  }
}

export class OutlineNetworkError extends OutlineError {
  constructor(failure: OutlineFailure) {
    super("network", `cannot reach Outline for ${failure.method} (attempt ${failure.attempt})`, failure);
  }
}

export class OutlineTimeoutError extends OutlineError {
  readonly timeoutMs: number;

  constructor(failure: OutlineFailure, timeoutMs: number) {
    super("timeout", `Outline did not answer ${failure.method} within ${timeoutMs} ms (attempt ${failure.attempt})`, failure);
    this.timeoutMs = timeoutMs;
  }
}

export class OutlineInvalidResponseError extends OutlineError {
  readonly detail: string;

  constructor(failure: OutlineFailure, detail: string) {
    super("invalid-response", `Outline answered ${failure.method} with something unexpected (${detail})`, failure);
    this.detail = detail;
  }
}
