export interface SSEMessage {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Parses a Server-Sent Events (SSE) byte stream into structured SSEMessage objects.
 * Handles arbitrary UTF-8 chunk boundaries, CRLF/LF line endings, multi-line data fields,
 * and AbortSignal cancellation.
 */
export async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let currentEvent: string | undefined;
  let currentId: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = (): SSEMessage | undefined => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      currentId = undefined;
      return undefined;
    }
    const msg: SSEMessage = {
      event: currentEvent,
      id: currentId,
      data: dataLines.join("\n"),
    };
    currentEvent = undefined;
    currentId = undefined;
    dataLines = [];
    return msg;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }

      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }

        if (line === "") {
          const msg = flushEvent();
          if (msg) yield msg;
        } else if (line.startsWith(":")) {
          // SSE comment / keepalive ping
        } else {
          const colonIdx = line.indexOf(":");
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
          if (val.startsWith(" ")) {
            val = val.slice(1);
          }

          if (field === "event") {
            currentEvent = val;
          } else if (field === "data") {
            dataLines.push(val);
          } else if (field === "id") {
            currentId = val;
          }
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }

    // Flush any remaining buffered line
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const line = buffer.replace(/\r$/, "");
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    const finalMsg = flushEvent();
    if (finalMsg) yield finalMsg;
  } finally {
    reader.releaseLock();
  }
}

export function safeJsonParseObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}
