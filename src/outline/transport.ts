import { z } from "zod";
import {
  OutlineAuthError,
  OutlineError,
  OutlineInvalidResponseError,
  OutlineNetworkError,
  OutlineNotFoundError,
  OutlineRateLimitError,
  OutlineRequestError,
  OutlineServerError,
  OutlineTimeoutError,
  type OutlineFailure,
  type RateLimitInfo,
} from "./errors";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
// A Retry-After above this cap ends the call at once: a retry sent before the server's own
// deadline would only be refused again.
export const DEFAULT_MAX_RETRY_WAIT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface TransportOptions {
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly maxRetryWaitMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  // Sees every answer with the moment it was asked for, headers only; the doctor reads Outline's clock from it.
  readonly onResponse?: ((response: Response, sentAt: number) => void) | undefined;
}

export interface TransportConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
}

interface ResolvedOptions {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryBaseDelayMs: number;
  readonly maxRetryWaitMs: number;
  readonly maxResponseBytes: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly onResponse: ((response: Response, sentAt: number) => void) | undefined;
}

const WHOLE_NUMBER = /^\d+$/u;
const sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Transport {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly options: ResolvedOptions;

  constructor(connection: TransportConnection, options: TransportOptions = {}) {
    if (!/^https?:\/\//u.test(connection.baseUrl)) throw new TypeError("baseUrl must be an http(s) URL");
    if (connection.apiKey === "") throw new TypeError("apiKey is required");
    this.baseUrl = connection.baseUrl.replace(/\/+$/u, "");
    this.apiKey = connection.apiKey;
    this.options = {
      timeoutMs: whole("timeoutMs", options.timeoutMs, DEFAULT_TIMEOUT_MS, 1),
      maxRetries: whole("maxRetries", options.maxRetries, DEFAULT_MAX_RETRIES, 0),
      retryBaseDelayMs: whole("retryBaseDelayMs", options.retryBaseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS, 0),
      maxRetryWaitMs: whole("maxRetryWaitMs", options.maxRetryWaitMs, DEFAULT_MAX_RETRY_WAIT_MS, 0),
      maxResponseBytes: whole("maxResponseBytes", options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 1),
      sleep: options.sleep ?? sleep,
      onResponse: options.onResponse,
    };
  }

  async call<T>(method: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.exchange(method, body, schema, attempt);
      } catch (error) {
        if (!(error instanceof OutlineError) || !error.retryable || attempt > this.options.maxRetries) throw error;
        const waitMs = this.waitBeforeRetry(error, attempt);
        if (waitMs === undefined) throw error;
        await this.options.sleep(waitMs);
      }
    }
  }

  private waitBeforeRetry(error: OutlineError, attempt: number): number | undefined {
    const backoffMs = Math.min(this.options.maxRetryWaitMs, this.options.retryBaseDelayMs * 2 ** (attempt - 1));
    const retryAfterMs = error instanceof OutlineRateLimitError ? error.retryAfterMs : undefined;
    if (retryAfterMs === undefined) return backoffMs;
    if (retryAfterMs > this.options.maxRetryWaitMs) return undefined;
    return Math.max(backoffMs, retryAfterMs);
  }

  private async exchange<T>(method: string, body: unknown, schema: z.ZodType<T>, attempt: number): Promise<T> {
    const context: OutlineFailure = { method, attempt };
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new OutlineTimeoutError(context, this.options.timeoutMs));
      }, this.options.timeoutMs);
    });
    try {
      const sentAt = Date.now();
      const response = await Promise.race([this.post(method, body, controller.signal), timeout]);
      this.options.onResponse?.(response, sentAt);
      if (!response.ok) {
        discard(response);
        throw httpFailure(response, context);
      }
      const bytes = await Promise.race([this.readBody(response, context), timeout]);
      return parseBody(bytes, schema, context);
    } catch (error) {
      if (timedOut) throw error instanceof OutlineTimeoutError ? error : new OutlineTimeoutError(context, this.options.timeoutMs);
      if (error instanceof OutlineError) throw error;
      throw new OutlineNetworkError({ ...context, cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  private post(method: string, body: unknown, signal: AbortSignal): Promise<Response> {
    return fetch(`${this.baseUrl}/api/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal,
    });
  }

  private async readBody(response: Response, context: OutlineFailure): Promise<Uint8Array> {
    const tooLarge = () => new OutlineInvalidResponseError(context, `body larger than ${this.options.maxResponseBytes} bytes`);
    const declared = response.headers.get("content-length");
    if (declared !== null && WHOLE_NUMBER.test(declared) && Number(declared) > this.options.maxResponseBytes) {
      discard(response);
      throw tooLarge();
    }
    if (response.body === null) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.options.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  }
}

function whole(name: string, value: number | undefined, fallback: number, min: number): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < min) throw new RangeError(`${name} must be a whole number of at least ${min}`);
  return chosen;
}

function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function httpFailure(response: Response, context: OutlineFailure): OutlineError {
  const failure: OutlineFailure = { ...context, status: response.status };
  switch (response.status) {
    case 401:
    case 403:
      return new OutlineAuthError(failure);
    case 404:
      return new OutlineNotFoundError(failure);
    case 429:
      return new OutlineRateLimitError(failure, retryAfterMs(response.headers), rateLimitInfo(response.headers));
  }
  if (response.status >= 500) return new OutlineServerError(failure);
  if (response.status >= 400) return new OutlineRequestError(failure);
  return new OutlineInvalidResponseError(failure, `HTTP status ${response.status}`);
}

function retryAfterMs(headers: Headers): number | undefined {
  const seconds = headerNumber(headers.get("retry-after"));
  return seconds === undefined ? undefined : seconds * 1000;
}

function rateLimitInfo(headers: Headers): RateLimitInfo | undefined {
  const info: RateLimitInfo = {
    limit: headerNumber(headers.get("ratelimit-limit")),
    remaining: headerNumber(headers.get("ratelimit-remaining")),
    resetSeconds: headerNumber(headers.get("ratelimit-reset")),
  };
  return info.limit === undefined && info.remaining === undefined && info.resetSeconds === undefined ? undefined : info;
}

function headerNumber(value: string | null): number | undefined {
  if (value === null || !WHOLE_NUMBER.test(value.trim())) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function parseBody<T>(bytes: Uint8Array, schema: z.ZodType<T>, context: OutlineFailure): T {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new OutlineInvalidResponseError(context, "body is not valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new OutlineInvalidResponseError(context, describeIssue(parsed.error.issues[0]));
  return parsed.data;
}

function describeIssue(issue: z.core.$ZodIssue | undefined): string {
  if (issue === undefined) return "unrecognised shape";
  return `${issue.path.map(String).join(".") || "body"}: ${issue.code}`;
}
