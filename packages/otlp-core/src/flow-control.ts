export interface FlowControlOptions {
  /** Max records held per buffer before excess is dropped instead of buffered. */
  maxBufferSize: number;
  /** Max data points accepted per second across all signals. 0 disables the throttle. */
  maxPointsPerSecond: number;
}

/**
 * Backpressure shared by every signal buffer of one client: an intake token
 * bucket, a per-buffer size cap, a 429 pause with exponential backoff, and a
 * throttled warning for whatever gets dropped.
 */
export class FlowControl {
  private static BASE_BACKOFF_MS = 1000;
  private static MAX_BACKOFF_MS = 30000;

  private maxBufferSize: number;

  // Intake throttle (token bucket) — caps points accepted per second.
  private maxPointsPerSecond: number;
  private intakeTokens: number;
  private intakeLastRefill: number = Date.now();

  // 429 backoff — while paused, flushes are deferred instead of hammering.
  private pausedUntil = 0;
  private backoffMs = FlowControl.BASE_BACKOFF_MS;

  // Throttled drop reporting.
  private droppedSinceWarn = 0;
  private lastDropWarn = 0;

  constructor(options: FlowControlOptions) {
    this.maxBufferSize = options.maxBufferSize;
    this.maxPointsPerSecond = options.maxPointsPerSecond;
    this.intakeTokens = options.maxPointsPerSecond;
  }

  /** Change the limits at runtime. A new intake rate refills the bucket. */
  setLimits(options: Partial<FlowControlOptions>): void {
    if (options.maxBufferSize !== undefined) this.maxBufferSize = options.maxBufferSize;

    if (options.maxPointsPerSecond !== undefined) {
      this.maxPointsPerSecond = options.maxPointsPerSecond;
      this.intakeTokens = options.maxPointsPerSecond;
    }
  }

  /** Token-bucket intake check. Returns false when over the per-second cap. */
  private intakeOK(): boolean {
    if (this.maxPointsPerSecond <= 0) return true;
    const now = Date.now();
    const elapsedSec = (now - this.intakeLastRefill) / 1000;

    if (elapsedSec > 0) {
      this.intakeTokens = Math.min(
        this.maxPointsPerSecond,
        this.intakeTokens + elapsedSec * this.maxPointsPerSecond,
      );
      this.intakeLastRefill = now;
    }

    if (this.intakeTokens >= 1) {
      this.intakeTokens -= 1;

      return true;
    }

    return false;
  }

  /** Whether outbound sends are paused due to a recent 429. */
  isPaused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  /** Record a dropped record and emit a single warning at most every 5s. */
  noteDropped(count = 1): void {
    this.droppedSinceWarn += count;
    const now = Date.now();

    if (now - this.lastDropWarn > 5000) {
      console.warn(
        `[abbacchio] dropped ${this.droppedSinceWarn} telemetry records (intake rate limit or buffer cap)`,
      );
      this.droppedSinceWarn = 0;
      this.lastDropWarn = now;
    }
  }

  /** True if the record may be buffered; otherwise it is dropped + counted. */
  admit(bufferLength: number): boolean {
    if (!this.intakeOK() || bufferLength >= this.maxBufferSize) {
      this.noteDropped();

      return false;
    }

    return true;
  }

  /**
   * Put a rate-limited batch back in front of whatever arrived meanwhile,
   * keeping the newest records within maxBufferSize. Once the client is
   * closed the batch is dropped instead, since no timer will retry it.
   */
  requeue<T>(batch: T[], current: T[], closed: boolean): T[] {
    if (closed) {
      this.noteDropped(batch.length);

      return current;
    }

    const merged = batch.concat(current);
    const excess = merged.length - this.maxBufferSize;

    if (excess > 0) {
      this.noteDropped(excess);

      return merged.slice(excess);
    }

    return merged;
  }

  /**
   * Feed back an HTTP response. On 429 it pauses sends, honoring Retry-After
   * when present and otherwise backing off exponentially (capped), and
   * returns true. A success resets the backoff.
   */
  recordResponse(status: number, retryAfter: string | null): boolean {
    if (status === 429) {
      const retryAfterSec = Number(retryAfter);

      const backoff = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : this.backoffMs;

      this.pausedUntil = Date.now() + backoff;
      this.backoffMs = Math.min(this.backoffMs * 2, FlowControl.MAX_BACKOFF_MS);

      return true;
    }

    if (status >= 200 && status < 300) {
      this.backoffMs = FlowControl.BASE_BACKOFF_MS;
    }

    return false;
  }
}
