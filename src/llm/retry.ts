export class LLMHttpError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs?: number;
  readonly provider?: string;
  readonly responseBody?: string;

  constructor(params: {
    provider: string;
    statusCode: number;
    statusText: string;
    responseBody?: string;
    retryAfterMs?: number;
  }) {
    const snippet = (params.responseBody ?? "").slice(0, 600);
    super(`[${params.provider}] HTTP ${params.statusCode} ${params.statusText}: ${snippet}`);
    this.name = "LLMHttpError";
    this.statusCode = params.statusCode;
    this.retryAfterMs = params.retryAfterMs;
    this.provider = params.provider;
    this.responseBody = params.responseBody;
  }
}

export interface RetryDecision {
  retryable: boolean;
  statusCode?: number;
  retryAfterMs?: number;
}

export interface RetryDelayOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
  random?: () => number;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

const RETRYABLE_HTTP_MSG_RE = /\bHTTP\s+(408|409|425|429|500|502|503|504|520|522|524|529)\b/i;

const RETRYABLE_NETWORK_RE =
  /fetch failed|econnreset|etimedout|econnrefused|epipe|enotfound|eai_again|und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|socket hang up|network error|overloaded|rate limit|too many requests|temporarily unavailable/i;

/**
 * Parses HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(
  headerValue?: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(parsedDate - nowMs, 0);
  }

  return undefined;
}

/**
 * Creates a structured LLMHttpError from a non-OK fetch Response.
 */
export async function createLLMHttpError(
  provider: string,
  response: Response,
): Promise<LLMHttpError> {
  const responseBody = await response.text().catch(() => "");
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
  return new LLMHttpError({
    provider,
    statusCode: response.status,
    statusText: response.statusText,
    responseBody,
    retryAfterMs,
  });
}

/**
 * Determines whether an LLM streaming/network error is transient and safe to retry.
 */
export function isRetryableLLMError(err: unknown): RetryDecision {
  if (!err) return { retryable: false };

  if (err instanceof Error && err.name === "AbortError") {
    return { retryable: false };
  }

  if (err instanceof LLMHttpError) {
    return {
      retryable: RETRYABLE_HTTP_STATUS.has(err.statusCode),
      statusCode: err.statusCode,
      retryAfterMs: err.retryAfterMs,
    };
  }

  const msg = err instanceof Error ? err.message : String(err);
  const httpMatch = RETRYABLE_HTTP_MSG_RE.exec(msg);
  if (httpMatch?.[1]) {
    return {
      retryable: true,
      statusCode: Number.parseInt(httpMatch[1], 10),
    };
  }

  if (RETRYABLE_NETWORK_RE.test(msg)) {
    return { retryable: true };
  }

  // Inspect nested error cause (Node fetch wraps socket errors in TypeError.cause)
  if (err instanceof Error && err.cause) {
    const causeMsg = err.cause instanceof Error ? err.cause.message : String(err.cause);
    if (RETRYABLE_NETWORK_RE.test(causeMsg)) {
      return { retryable: true };
    }
  }

  return { retryable: false };
}

/**
 * Computes exponential backoff with jitter, honoring server Retry-After hints up to maxDelayMs.
 */
export function computeRetryDelayMs(attempt: number, options: RetryDelayOptions = {}): number {
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1_000);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 15_000);
  const random = options.random ?? Math.random;

  const exp = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const jitter = Math.round(exp * 0.25 * random());
  const backoff = Math.min(maxDelayMs, exp + jitter);

  if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
    return Math.min(maxDelayMs, Math.max(0, options.retryAfterMs));
  }

  return backoff;
}

/**
 * Sleeps for `ms` milliseconds, rejecting/resolving immediately when `signal` aborts.
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
