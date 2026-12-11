export class TimeoutError extends Error {
  readonly code = "TIMEOUT";

  constructor(
    message: string,
    readonly kind: "turn" | "llm-idle" | "tool" = "tool",
  ) {
    super(message);
    this.name = "TimeoutError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isTimeoutError(error: unknown): error is TimeoutError {
  return error instanceof TimeoutError;
}

export interface StreamTimeoutOptions {
  parent: AbortSignal;
  turnTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/**
 * Combines user/turn cancellation with an idle deadline that resets on provider activity.
 * The aborting parent, rather than this wrapper, owns provider request cancellation.
 */
export class StreamTimeoutController {
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private turnTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleActive = false;
  private onParentAbort?: () => void;

  constructor(private readonly options: StreamTimeoutOptions) {
    this.signal = this.controller.signal;
    this.onParentAbort = () => this.controller.abort(options.parent.reason);
    if (options.parent.aborted) this.onParentAbort();
    else options.parent.addEventListener("abort", this.onParentAbort, { once: true });

    if (options.turnTimeoutMs && options.turnTimeoutMs > 0) {
      this.turnTimer = setTimeout(() => {
        this.controller.abort(new TimeoutError("Turn wall-clock deadline exceeded", "turn"));
      }, options.turnTimeoutMs);
      this.turnTimer.unref?.();
    }
  }

  get idleTimedOut(): boolean {
    return isTimeoutError(this.signal.reason) && this.signal.reason.kind === "llm-idle";
  }

  /** Starts a fresh idle window for each model request. */
  startIdle(): void {
    if (!this.options.idleTimeoutMs || this.options.idleTimeoutMs <= 0) return;
    this.idleActive = true;
    this.resetIdle();
  }

  /** Stops the idle window while tools run; the overall turn timer still applies. */
  stopIdle(): void {
    this.idleActive = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  resetIdle(): void {
    if (!this.idleActive) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.controller.abort(
        new TimeoutError(`LLM stream idle for ${this.options.idleTimeoutMs}ms`, "llm-idle"),
      );
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  dispose(): void {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.onParentAbort) this.options.parent.removeEventListener("abort", this.onParentAbort);
  }
}

export interface RunToolOptions {
  parent: AbortSignal;
  timeoutMs?: number;
  graceMs?: number;
  toolName: string;
}

/** Runs approval plus tool execution under one bounded, abortable operation. */
export async function runToolWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: RunToolOptions,
): Promise<T> {
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 0;
  const graceMs = Math.max(0, options.graceMs ?? 2_000);

  return await new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      options.parent.removeEventListener("abort", onParentAbort);
    };
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const timeoutError = () =>
      new TimeoutError(`Tool "${options.toolName}" timed out after ${timeoutMs}ms`, "tool");
    const forceTimeout = (error: TimeoutError) => finish(() => reject(error));

    // Cancellation is cooperative: return an error even when a plugin ignores the signal.
    const abortAndSchedule = (error: TimeoutError) => {
      controller.abort(error);
      if (grace) clearTimeout(grace);
      grace = setTimeout(() => forceTimeout(error), graceMs);
      grace.unref?.();
    };
    function onParentAbort(): void {
      abortAndSchedule(new TimeoutError(`Tool "${options.toolName}" was cancelled`, "tool"));
    }

    options.parent.addEventListener("abort", onParentAbort, { once: true });
    if (options.parent.aborted) onParentAbort();

    if (timeoutMs > 0) {
      timer = setTimeout(() => abortAndSchedule(timeoutError()), timeoutMs);
      timer.unref?.();
    }

    void operation(controller.signal).then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
