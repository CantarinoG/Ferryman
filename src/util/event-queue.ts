export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export class AbortedError extends Error {
  constructor() {
    super("The request was aborted.");
    this.name = "AbortedError";
  }
}

/** Unbounded FIFO bridging callback-style producers to an awaiting consumer. */
export class EventQueue<T> {
  #items: T[] = [];
  #wake: (() => void) | null = null;

  push(item: T): void {
    this.#items.push(item);
    this.#wake?.();
  }

  /** Next item, waiting up to `timeoutMs`. Rejects on timeout or abort. */
  async take(timeoutMs: number, signal?: AbortSignal, what = "event"): Promise<T> {
    for (;;) {
      if (signal?.aborted) throw new AbortedError();
      const item = this.#items.shift();
      if (item !== undefined) return item;

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new TimeoutError(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}.`));
        }, timeoutMs);
        const onAbort = () => {
          cleanup();
          reject(new AbortedError());
        };
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.#wake = null;
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#wake = () => {
          cleanup();
          resolve();
        };
      });
    }
  }
}
