import { randomUUID } from "node:crypto";

/** Default HTTP header name used when `sendSessionIdHeader` is enabled without a custom name. */
export const DEFAULT_SESSION_ID_HEADER = "x-session-id";

const MAX_SESSION_ID_LENGTH = 128;

export interface SessionIdHeaderOptions {
  /** Whether to attach the session ID request header on LLM API calls (default: false). */
  sendSessionIdHeader?: boolean;
  /** Custom HTTP header name for carrying the session ID (default: "x-session-id"). */
  sessionIdHeaderName?: string;
}

export function normalizeSessionIdHeaderName(headerName: string | undefined): string {
  const trimmed = headerName?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SESSION_ID_HEADER;
}

export function sanitizeSessionId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .slice(0, MAX_SESSION_ID_LENGTH);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Optionally injects a session ID HTTP header into provider requests.
 * When enabled, forwards the sanitized conversation `sessionId` (or a stable
 * per-instance fallback id for internal calls such as `/models` or compaction).
 */
export class SessionIdHeaderResolver {
  private readonly enabled: boolean;
  private readonly headerName: string;
  private readonly fallbackSessionId: string;

  constructor(options: SessionIdHeaderOptions = {}) {
    this.enabled = Boolean(options.sendSessionIdHeader);
    this.headerName = normalizeSessionIdHeaderName(options.sessionIdHeaderName);
    this.fallbackSessionId = `acode-${randomUUID()}`;
  }

  apply(headers: Record<string, string>, sessionId?: string): Record<string, string> {
    if (!this.enabled) return headers;
    const value = sanitizeSessionId(sessionId) ?? this.fallbackSessionId;
    return {
      ...headers,
      [this.headerName]: value,
    };
  }
}
