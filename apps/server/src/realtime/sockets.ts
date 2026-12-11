import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * A token bucket: `rate` tokens a second, holding at most `burst`. Each message (or byte) takes tokens; an empty
 * bucket means the sender is over budget.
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
    const wait = this.tokens >= count ? 0 : ((count - this.tokens) / this.rate) * 1000;
    if (wait > maxWaitMs) return null;
    this.tokens -= count;
    return wait;
  }

  /** Whether the bucket holds its whole burst again: a new bucket would be no different. */
  get full(): boolean {
    this.refill();
    return this.tokens >= this.burst;
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }
}

/**
 * The client address of an upgrade request, as Fastify computes `request.ip` with TRUST_PROXY: behind the ingress,
 * the last X-Forwarded-For entry (the one the ingress appended); otherwise the socket's peer.
 */
export function clientAddress(request: IncomingMessage, trustProxy: boolean): string {
  const peer = request.socket.remoteAddress ?? "";
  if (!trustProxy) return peer;
  const header = request.headers["x-forwarded-for"];
  const value = Array.isArray(header) ? header.join(",") : header;
  const last = value
    ?.split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .at(-1);
  return last ?? peer;
}

const STATUS_TEXT: Record<number, string> = {
  403: "Forbidden",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

/** Answers an upgrade request with a bare HTTP status and closes the socket once the answer is written. */
export function refuseUpgrade(socket: Duplex, status: number): void {
  if (socket.destroyed) return;
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
