// Server time for the tab: Date.now() plus an offset measured against GET /api/time. Spotlight timers and the
// room clock run on it, so every device counts down to the same second. One measurement is three round trips; the
// offset is the median of the three, each taken at the midpoint of its round trip.

import { request, type Http } from "./http.ts";

export interface TimeSyncOptions {
  /** Round trips per measurement. */
  samples?: number;
  /** How often to measure again while the tab is open. */
  refreshMs?: number;
  /** A reconnect measures again, but not more often than this. */
  minGapMs?: number;
  /** The device clock. Tests replace it. */
  deviceNow?: () => number;
}

/** The offset from one round trip, or null when the answer is not a time. */
export function offsetOf(sentAt: number, receivedAt: number, serverNow: unknown): number | null {
  if (typeof serverNow !== "number" || !Number.isFinite(serverNow) || receivedAt < sentAt) return null;
  return serverNow - (sentAt + (receivedAt - sentAt) / 2);
}

/** The median of a non-empty list. */
export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export class TimeSync {
  private offset = 0;
  private measured = false;
  /** When the last measurement that got an answer finished, on the device clock. */
  private lastAt = -Infinity;
  /** A reconnect asked for a measurement while one was running. */
  private wanted = false;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly samples: number;
  private readonly refreshMs: number;
  private readonly minGapMs: number;
  private readonly deviceNow: () => number;

  constructor(
    private readonly http: Http,
    opts: TimeSyncOptions = {},
  ) {
    this.samples = opts.samples ?? 3;
    this.refreshMs = opts.refreshMs ?? 5 * 60_000;
    this.minGapMs = opts.minGapMs ?? 30_000;
    this.deviceNow = opts.deviceNow ?? (() => Date.now());
    this.now = this.now.bind(this);
  }

  /** Server time in epoch milliseconds (device time until the first measurement). */
  now(): number {
    return this.deviceNow() + this.offset;
  }

  get hasMeasured(): boolean {
    return this.measured;
  }

  /** Measure now. Never rejects: without an answer the last offset stays. */
  sync(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.measure().then((answered) => {
      this.running = null;
      const again = this.wanted && !answered;
      this.wanted = false;
      // The socket connected while this attempt was on its way to failing: the server is there now.
      if (again) return this.sync();
      return undefined;
    });
    return this.running;
  }

  /**
   * Measure again after a reconnect, unless a measurement got its answer a moment ago. An attempt that got none
   * doesn't count: a page that opened before the network was up measures as soon as it connects.
   */
  resync(): void {
    if (this.deviceNow() - this.lastAt < this.minGapMs) return;
    if (this.running) this.wanted = true;
    else void this.sync();
  }

  /** Measure now and every refresh interval until stop(). */
  start(): Promise<void> {
    if (!this.timer) this.timer = setInterval(() => void this.sync(), this.refreshMs);
    return this.measured ? Promise.resolve() : this.sync();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether the server answered. */
  private async measure(): Promise<boolean> {
    const offsets: number[] = [];
    for (let i = 0; i < this.samples; i += 1) {
      const sentAt = this.deviceNow();
      try {
        const body = await request<{ now?: unknown }>(this.http, "GET", "/api/time");
        const o = offsetOf(sentAt, this.deviceNow(), body?.now);
        if (o !== null) offsets.push(o);
      } catch {
        break;
      }
    }
    if (!offsets.length) return false;
    this.offset = median(offsets);
    this.measured = true;
    this.lastAt = this.deviceNow();
    return true;
  }
}
