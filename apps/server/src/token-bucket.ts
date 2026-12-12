/**
 * A token bucket: `rate` tokens a second, holding at most `burst`. Each message, byte, or request takes tokens; an
 * empty bucket means the sender is over budget.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly rate: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.last = now();
  }

  take(count = 1): boolean {
    this.refill();
    if (this.tokens < count) return false;
    this.tokens -= count;
    return true;
  }

  /**
   * Takes `count` tokens now or later: returns how many milliseconds the caller waits for them, the bucket going
   * into debt meanwhile, so that work reserved later waits longer, in order. Null, taking nothing, when the wait
   * would be longer than `maxWaitMs`.
   */
  reserve(count: number, maxWaitMs: number): number | null {
    this.refill();
    const wait = this.waitMs(count);
    if (wait > maxWaitMs) return null;
    this.tokens -= count;
    return wait;
  }

  /** Milliseconds until the bucket holds `count` tokens, without taking any. */
  waitFor(count = 1): number {
    this.refill();
    return this.waitMs(count);
  }

  /** Whether the bucket holds its whole burst again: a new bucket would be no different. */
  get full(): boolean {
    this.refill();
    return this.tokens >= this.burst;
  }

  private waitMs(count: number): number {
    return this.tokens >= count ? 0 : ((count - this.tokens) / this.rate) * 1000;
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }
}
