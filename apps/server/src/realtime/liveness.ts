// Which realtime sockets have lost their device (docs/architecture.md, "Realtime"). A device whose network drops
// without closing its socket leaves the socket open on the server, and its presence in the room with it, until
// something notices that nothing comes back. Hocuspocus notices after a minute or two without a message; the server
// pings every socket and cuts one whose device stops answering within seconds. Browsers answer pings from their
// network stack, so a background tab whose timers barely run still answers. A phone on a slow network gets the time
// that the data sent ahead of its ping needs to reach it. The same pongs tell the server how much of what it sent a
// device has taken, which is what its bound on bytes waiting to be sent counts ("What waits to be sent").

/** When the server gives up on a socket. */
export interface LivenessSettings {
  /** How often every socket is checked, and pinged when it owes no answer to an earlier ping. */
  pingIntervalMs: number;
  /**
   * How long a device has to answer once a ping could have reached it. Anything that arrives from it is an answer,
   * so a device that keeps sending is never cut for a pong it has not sent yet.
   */
  answerMs: number;
  /**
   * The speed of the slowest network a device is expected to be on, in bytes a second. A ping sent behind other data
   * reaches the device only after that data, so it is due once that data could have arrived at this speed. A pong
   * shows that everything sent before its ping has arrived.
   */
  slowNetworkBytesPerSecond: number;
}

/**
 * What a check found: the device let its answer time pass (`overdue`), the socket is to be pinged with this payload,
 * or it owes an answer that is not due yet.
 */
export type LivenessVerdict = { readonly kind: "overdue" } | { readonly kind: "waiting" } | PingVerdict;

export interface PingVerdict {
  readonly kind: "ping";
  /** The ping's payload: a pong carries it back, which tells this ping's answer from any other. */
  readonly payload: Uint8Array;
}

const OVERDUE: LivenessVerdict = Object.freeze({ kind: "overdue" });
const WAITING: LivenessVerdict = Object.freeze({ kind: "waiting" });

/** A ping the device has not answered yet. */
interface OutstandingPing {
  readonly seq: number;
  /** The bytes sent to the socket before it. */
  readonly after: number;
  /** When it could have reached the device on a slow network. */
  readonly dueAt: number;
}

const PAYLOAD_BYTES = 4;

/**
 * One socket's signs of life. Times are monotonic milliseconds (`performance.now()`). The server reports what it
 * sends and what arrives, and checks the socket every `pingIntervalMs`.
 */
export class Liveness {
  /** When something last arrived from the device. */
  private heardAt: number;
  /** Bytes sent to the socket so far. */
  private sentBytes = 0;
  /** How many of them the device has confirmed: those sent before the last ping it answered. */
  private confirmedBytes = 0;
  /** When the oldest byte the device has not confirmed was sent; null while it has confirmed everything. */
  private unconfirmedAt: number | null = null;
  /** When the first byte after the outstanding ping was sent; null while there is none. */
  private sentAfterPingAt: number | null = null;
  /** The first `drained` bytes sent would have reached the device by `drainAt`, on a slow network. */
  private drained = 0;
  private drainAt: number;
  private outstanding: OutstandingPing | null = null;
  private seq = 0;

  constructor(
    private readonly settings: LivenessSettings,
    now: number,
  ) {
    this.heardAt = now;
    this.drainAt = now;
  }

  /** Bytes were sent to the socket. */
  sent(bytes: number, now: number): void {
    this.sentBytes += bytes;
    this.unconfirmedAt ??= now;
    if (this.outstanding) this.sentAfterPingAt ??= now;
  }

  /**
   * Bytes sent that the device has not confirmed yet. They wait in the server, in the operating system's buffer for
   * the socket, or on the network: nothing tells these apart until a pong arrives.
   */
  unconfirmed(): number {
    return this.sentBytes - this.confirmedBytes;
  }

  /** How long the oldest byte the device has not confirmed has waited; 0 while it has confirmed everything. */
  unconfirmedFor(now: number): number {
    return this.unconfirmedAt === null ? 0 : now - this.unconfirmedAt;
  }

  /** Whether a ping still waits for its pong: the next ping can go only once it is answered. */
  awaitsPong(): boolean {
    return this.outstanding !== null;
  }

  /** Something arrived from the device: a pong, a message, or part of one. */
  heard(now: number): void {
    this.heardAt = now;
  }

  /** A pong arrived, carrying this payload. Only the outstanding ping's own payload answers it. */
  pong(payload: Uint8Array, now: number): void {
    this.heard(now);
    const ping = this.outstanding;
    if (!ping || payload.byteLength !== PAYLOAD_BYTES) return;
    if (new DataView(payload.buffer, payload.byteOffset, PAYLOAD_BYTES).getUint32(0) !== ping.seq) return;
    // Everything sent before the ping has arrived: only what was sent after it may still be on its way.
    this.drainAt = Math.min(this.drainAt, now + this.transferMs(this.drained - ping.after));
    this.confirmedBytes = ping.after;
    this.unconfirmedAt = this.sentAfterPingAt;
    this.sentAfterPingAt = null;
    this.outstanding = null;
  }

  /**
   * Whether the device let its answer time pass: nothing has arrived from it for `answerMs` since its outstanding
   * ping could have reached it, or since it last sent anything, whichever came later.
   */
  overdue(now: number): boolean {
    const ping = this.outstanding;
    return ping !== null && now > Math.max(this.heardAt, ping.dueAt) + this.settings.answerMs;
  }

  /** The periodic check. */
  check(now: number): LivenessVerdict {
    // Bytes sent since the last check are counted as sent now: they reach a slow device no sooner.
    if (this.sentBytes > this.drained) {
      this.drainAt = Math.max(this.drainAt, now) + this.transferMs(this.sentBytes - this.drained);
      this.drained = this.sentBytes;
    }
    if (this.outstanding) return this.overdue(now) ? OVERDUE : WAITING;
    this.seq = (this.seq + 1) >>> 0;
    const payload = new Uint8Array(PAYLOAD_BYTES);
    new DataView(payload.buffer).setUint32(0, this.seq);
    this.outstanding = { seq: this.seq, after: this.sentBytes, dueAt: Math.max(now, this.drainAt) };
    return { kind: "ping", payload };
  }

  private transferMs(bytes: number): number {
    return (bytes * 1000) / this.settings.slowNetworkBytesPerSecond;
  }
}
