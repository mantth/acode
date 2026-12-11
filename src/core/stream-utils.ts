import type { LLMStreamEvent } from "../llm/types.js";

/**
 * Iterates a provider with a cancellation watchdog. Native fetch/SSE normally settles on abort;
 * this also covers providers whose iterator does not promptly react to the signal.
 */
export async function* withStreamCancellation(
  stream: AsyncIterable<LLMStreamEvent>,
  signal: AbortSignal,
): AsyncGenerator<LLMStreamEvent> {
  const iterator = stream[Symbol.asyncIterator]();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Model stream cancelled"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // The race may already be won by a normal completion; never leak a late rejection.
  void aborted.catch(() => undefined);

  try {
    while (true) {
      const result = await Promise.race([iterator.next(), aborted]);
      if (result.done) return;
      yield result.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    // A generator blocked on a non-cooperative await cannot be interrupted by return();
    // do not await it, or the watchdog itself would hang.
    void iterator.return?.().catch(() => undefined);
  }
}
