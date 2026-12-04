import type { AgentEvent } from "./types.js";

export type EventListener<TEvent = AgentEvent> = (event: TEvent) => void | Promise<void>;

/**
 * Strongly-typed event bus supporting both push subscribers and AsyncIterable streams
 * so TUI, plugins, and future GUI/Web adapters share one transport-agnostic contract.
 */
export class AgentEventBus {
  private readonly listeners = new Set<EventListener<AgentEvent>>();

  subscribe(listener: EventListener<AgentEvent>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        const maybePromise = listener(event);
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
          (maybePromise as Promise<void>).catch(() => {
            // Isolate subscriber errors so core loop never crashes
          });
        }
      } catch {
        // Isolate synchronous subscriber errors
      }
    }
  }

  async emitAsync(event: AgentEvent): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /**
   * Creates an AsyncIterable view over emitted events until closed or aborted.
   */
  stream(signal?: AbortSignal): AsyncIterable<AgentEvent> {
    const queue: AgentEvent[] = [];
    let notify: (() => void) | null = null;
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      notify?.();
      notify = null;
    };

    const unsubscribe = this.subscribe((event) => {
      if (closed) return;
      queue.push(event);
      notify?.();
      notify = null;
    });

    if (signal) {
      if (signal.aborted) {
        close();
      } else {
        signal.addEventListener("abort", close, { once: true });
      }
    }

    return {
      [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
            const nextEvent = queue.shift();
            if (nextEvent !== undefined) {
              return { value: nextEvent, done: false };
            }
            return { value: undefined, done: true };
          },
          async return(): Promise<IteratorResult<AgentEvent>> {
            close();
            return { value: undefined, done: true };
          },
        };
      },
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}
