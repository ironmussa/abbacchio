import type { FlowControl } from './flow-control.js';

type Timer = ReturnType<typeof setTimeout>;

export interface SignalBufferOptions<T> {
  flow: FlowControl;
  /** Read on every add, so a client can change it at runtime. */
  batchSize: () => number;
  /** Sends a batch. Resolves true when the server rate-limited it (429). */
  send: (batch: T[]) => Promise<boolean>;
  /** Arms the flush timer. `retry` marks a reschedule after a 429. */
  armTimer: (fn: () => void, retry: boolean) => Timer;
  /** Once closed, a rate-limited batch is dropped: no timer will retry it. */
  isClosed: () => boolean;
  /** Runs when a batch is full or the timer fires. Defaults to flushing this buffer. */
  onFlushDue?: () => void;
}

/**
 * One signal's buffer (logs, metrics, spans…): admits records through the
 * shared FlowControl, flushes when a batch fills up or the timer fires, and
 * puts a rate-limited batch back for a later retry.
 */
export class SignalBuffer<T> {
  private items: T[] = [];
  private timer: Timer | null = null;
  private readonly options: SignalBufferOptions<T>;

  constructor(options: SignalBufferOptions<T>) {
    this.options = options;
  }

  /** Buffer one record, dropping it when the intake or buffer cap is exceeded. */
  add(item: T): void {
    if (!this.options.flow.admit(this.items.length)) return;
    this.items.push(item);
    this.flushOrSchedule();
  }

  /** Buffer several records; each one is admitted separately. */
  addAll(items: T[]): void {
    for (const item of items) {
      if (this.options.flow.admit(this.items.length)) this.items.push(item);
    }

    this.flushOrSchedule();
  }

  private flushOrSchedule(): void {
    if (this.items.length >= this.options.batchSize()) {
      this.flushDue();
    } else {
      this.schedule(false);
    }
  }

  /** Send the buffered batch. `force` sends even while paused by a 429. */
  async flush(force = false): Promise<void> {
    if (this.items.length === 0) return;

    if (this.options.flow.isPaused() && !force) {
      this.schedule(true);

      return;
    }

    const batch = this.items;
    this.items = [];
    this.cancelTimer();

    if (await this.options.send(batch)) this.retryLater(batch);
  }

  /**
   * Put a rate-limited batch back in front of whatever arrived meanwhile and
   * schedule a retry, unless the client is closed.
   */
  retryLater(batch: T[]): void {
    const closed = this.options.isClosed();
    this.items = this.options.flow.requeue(batch, this.items, closed);

    if (!closed) this.schedule(true);
  }

  cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private flushDue(): void {
    if (this.options.onFlushDue) {
      this.options.onFlushDue();
    } else {
      void this.flush();
    }
  }

  private schedule(retry: boolean): void {
    if (this.timer) return;

    this.timer = this.options.armTimer(() => {
      this.timer = null;
      this.flushDue();
    }, retry);
  }
}
