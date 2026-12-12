// When the realtime server gives up on a socket whose device stopped answering (src/realtime/liveness.ts), on a
// clock the test moves. The server checks every socket every `pingIntervalMs`; what the device sends arrives in
// between, in time order.

import { describe, expect, it } from "vitest";
import { Liveness, type LivenessSettings, type LivenessVerdict } from "../../src/realtime/liveness.ts";
import { DEFAULT_REALTIME_SETTINGS } from "../../src/realtime/server.ts";
import { byteLengthOf } from "../../src/realtime/sockets.ts";

const SETTINGS: LivenessSettings = { pingIntervalMs: 2_000, answerMs: 5_000, slowNetworkBytesPerSecond: 16_384 };

/** How the device treats a ping sent at `pingAt`: answers it that many milliseconds later, or never (null). */
type Device = (pingAt: number) => number | null;

/** One socket, opened at 0 and checked on schedule; the test plays its device. */
class Socket {
  /** When the last check ran. */
  now = 0;
  readonly checks: Array<{ at: number; verdict: LivenessVerdict["kind"] }> = [];
  readonly pings: Array<{ at: number; payload: Uint8Array }> = [];
  readonly liveness: Liveness;
  /** What the device sent that has not arrived yet, by when it arrives. */
  private arrivals: Array<{ at: number; arrive: () => void }> = [];

  constructor(
    readonly settings: LivenessSettings = SETTINGS,
    private readonly device: Device = () => 50,
  ) {
    this.liveness = new Liveness(settings, 0);
  }

  /** Something other than a pong arrives from the device at `at`. */
  heardAt(at: number): void {
    this.arrive(at, () => this.liveness.heard(at));
  }

  /** A pong with this payload arrives at `at`. */
  pongAt(at: number, payload: Uint8Array): void {
    this.arrive(at, () => this.liveness.pong(payload, at));
  }

  /** Runs the next check, once what arrives before it has arrived. */
  check(): LivenessVerdict["kind"] {
    const at = this.now + this.settings.pingIntervalMs;
    const due = this.arrivals.filter((a) => a.at <= at).sort((a, b) => a.at - b.at);
    this.arrivals = this.arrivals.filter((a) => a.at > at);
    for (const a of due) a.arrive();
    this.now = at;
    const verdict = this.liveness.check(at);
    this.checks.push({ at, verdict: verdict.kind });
    if (verdict.kind === "ping") {
      this.pings.push({ at, payload: verdict.payload });
      const delay = this.device(at);
      if (delay !== null) this.pongAt(at + delay, verdict.payload);
    }
    return verdict.kind;
  }

  /** Runs the checks due up to `untilMs`; returns when the socket was cut, or null if it never was. */
  cutAt(untilMs: number): number | null {
    while (this.now + this.settings.pingIntervalMs <= untilMs) {
      if (this.check() === "overdue") return this.now;
    }
    return null;
  }

  private arrive(at: number, arrive: () => void): void {
    this.arrivals.push({ at, arrive });
  }
}

/** A device that answers pings sent before `droppedAt`, `rtt` milliseconds later, and nothing after. */
const dropsAt =
  (droppedAt: number, rtt = 50): Device =>
  (pingAt) =>
    pingAt + rtt < droppedAt ? rtt : null;

describe("socket liveness", () => {
  it("keeps a device that answers each ping, and pings it at every check", () => {
    const socket = new Socket(SETTINGS, () => 300);
    expect(socket.cutAt(120_000)).toBeNull();
    expect(socket.pings).toHaveLength(60);
  });

  it("cuts a device that stops answering at the first check past its answer time", () => {
    const socket = new Socket(SETTINGS, dropsAt(11_000));
    // The ping of the check at 12 s goes unanswered: it could reach the device at once, so it had until 17 s.
    expect(socket.cutAt(60_000)).toBe(18_000);
    expect(socket.checks.slice(-4).map((c) => c.verdict)).toEqual(["ping", "waiting", "waiting", "overdue"]);
  });

  it("waits for an outstanding ping instead of sending another", () => {
    const socket = new Socket(SETTINGS, () => 3_000);
    expect(socket.check()).toBe("ping");
    expect(socket.check()).toBe("waiting");
    expect(socket.check()).toBe("ping");
    expect(socket.pings.map((p) => p.at)).toEqual([2_000, 6_000]);
  });

  it("counts anything from the device as an answer, so one that keeps sending is kept without its pongs", () => {
    const socket = new Socket(SETTINGS, () => null);
    for (let at = 1_500; at <= 61_500; at += 2_000) socket.heardAt(at);
    expect(socket.cutAt(60_000)).toBeNull();
    expect(socket.pings).toHaveLength(1);
    // Once it falls silent too, it has the answer time from the last thing it sent: until 66.5 s.
    expect(socket.cutAt(120_000)).toBe(68_000);
  });

  it("gives a device whose ping waits behind data the time that data takes on a slow network", () => {
    const socket = new Socket(SETTINGS, dropsAt(3_000));
    expect(socket.check()).toBe("ping");
    // 20 seconds of data at 16 KiB a second go out before the next ping, which can reach the device at 24 s.
    socket.liveness.sent(20 * 16_384, socket.now);
    expect(socket.check()).toBe("ping");
    expect(socket.cutAt(4_000 + 20_000 + SETTINGS.answerMs)).toBeNull();
    expect(socket.cutAt(120_000)).toBe(30_000);
  });

  it("takes a pong as proof that what was sent before its ping arrived", () => {
    const socket = new Socket(SETTINGS, dropsAt(3_000, 200));
    socket.liveness.sent(60 * 16_384, socket.now);
    // A fast device answers at once, though a slow network would still be busy for a minute: the next ping can
    // reach it at once too.
    expect(socket.check()).toBe("ping");
    expect(socket.check()).toBe("ping");
    expect(socket.cutAt(120_000)).toBe(10_000);
  });

  it("still counts what was sent after the answered ping", () => {
    const socket = new Socket(SETTINGS, dropsAt(5_000, 2_100));
    expect(socket.check()).toBe("ping");
    // Sent after the ping at 2 s, counted at the check at 4 s: it can reach a slow device by 14 s.
    socket.liveness.sent(10 * 16_384, socket.now);
    expect(socket.check()).toBe("waiting");
    // The pong at 4.1 s shows that nothing sent before its ping is still on its way, but this is.
    expect(socket.check()).toBe("ping");
    expect(socket.pings.at(-1)?.at).toBe(6_000);
    expect(socket.cutAt(120_000)).toBe(20_000);
  });

  it("takes only the outstanding ping's own payload as its answer", () => {
    const socket = new Socket(SETTINGS, () => null);
    expect(socket.check()).toBe("ping");
    socket.pongAt(2_100, Uint8Array.of(0, 0, 0, 99));
    socket.pongAt(2_100, Uint8Array.of(1));
    // Neither answers it: no new ping, and it is cut at the first check 5 seconds after it last heard from the device.
    expect(socket.check()).toBe("waiting");
    expect(socket.cutAt(60_000)).toBe(8_000);
  });

  it("tells at any moment whether an answer is overdue, so a late pong still counts", () => {
    const socket = new Socket(SETTINGS, () => null);
    expect(socket.liveness.overdue(60_000)).toBe(false);
    expect(socket.check()).toBe("ping");
    expect(socket.liveness.overdue(7_000)).toBe(false);
    expect(socket.liveness.overdue(7_001)).toBe(true);
    // The pong arrived in time, but a busy server reads it only now.
    socket.liveness.pong(socket.pings[0]!.payload, 9_000);
    expect(socket.liveness.overdue(9_001)).toBe(false);
    expect(socket.liveness.overdue(60_000)).toBe(false);
  });
});

describe("the default liveness settings", () => {
  const defaults: LivenessSettings = {
    pingIntervalMs: DEFAULT_REALTIME_SETTINGS.pingIntervalMs,
    answerMs: DEFAULT_REALTIME_SETTINGS.answerMs,
    slowNetworkBytesPerSecond: DEFAULT_REALTIME_SETTINGS.slowNetworkBytesPerSecond,
  };

  it("cut a device 6 to 8 seconds after its network drops, wherever the drop falls between checks", () => {
    const rtt = 100;
    const after: number[] = [];
    for (let droppedAt = 10_000; droppedAt < 12_000; droppedAt += 50) {
      const cut = new Socket(defaults, dropsAt(droppedAt, rtt)).cutAt(60_000);
      expect(cut).not.toBeNull();
      after.push(cut! - droppedAt);
    }
    expect(Math.min(...after)).toBeGreaterThanOrEqual(6_000 - rtt);
    expect(Math.max(...after)).toBeLessThanOrEqual(8_000);
  });

  it("keep a device that takes the whole answer time to answer every ping", () => {
    const socket = new Socket(defaults, () => defaults.answerMs);
    expect(socket.cutAt(300_000)).toBeNull();
    expect(socket.pings.length).toBeGreaterThan(40);
  });

  it("give a device on a 128 kbit/s network the time a heavy table takes to reach it", () => {
    expect(defaults.slowNetworkBytesPerSecond * 8).toBe(131_072);
    // A heavy table's documents are about 400 KB: about 24 seconds at that speed, plus the answer time.
    const socket = new Socket(defaults, () => null);
    socket.liveness.sent(400_000, socket.now);
    expect(socket.check()).toBe("ping");
    expect(socket.cutAt(2_000 + 24_000 + defaults.answerMs)).toBeNull();
  });
});

describe("what a device has not confirmed", () => {
  const pingOf = (verdict: LivenessVerdict): Uint8Array => {
    if (verdict.kind !== "ping") throw new Error(`expected a ping, got ${verdict.kind}`);
    return verdict.payload;
  };

  it("is everything sent until a pong arrives, and then only what was sent after that pong's ping", () => {
    const liveness = new Liveness(SETTINGS, 0);
    expect(liveness.unconfirmed()).toBe(0);
    expect(liveness.unconfirmedFor(50)).toBe(0);
    liveness.sent(1_000, 100);
    liveness.sent(500, 300);
    expect(liveness.unconfirmed()).toBe(1_500);
    expect(liveness.unconfirmedFor(1_000)).toBe(900);
    expect(liveness.awaitsPong()).toBe(false);

    const first = pingOf(liveness.check(1_000));
    expect(liveness.awaitsPong()).toBe(true);
    liveness.sent(200, 1_200);
    liveness.sent(50, 1_300);
    liveness.pong(first, 1_400);
    expect(liveness.awaitsPong()).toBe(false);
    // The pong confirms the 1,500 bytes sent before its ping. The 250 sent after it have waited since 1,200.
    expect(liveness.unconfirmed()).toBe(250);
    expect(liveness.unconfirmedFor(2_000)).toBe(800);

    liveness.pong(pingOf(liveness.check(2_000)), 2_050);
    expect(liveness.unconfirmed()).toBe(0);
    expect(liveness.unconfirmedFor(5_000)).toBe(0);
  });

  it("stays unconfirmed for a device that answers nothing, or another ping's pong", () => {
    const liveness = new Liveness(SETTINGS, 0);
    liveness.sent(4_000, 10);
    const ping = pingOf(liveness.check(20));
    const other = new Uint8Array(ping);
    other[3] = other[3]! ^ 1;
    liveness.pong(other, 30);
    liveness.pong(new Uint8Array(0), 40);
    expect(liveness.unconfirmed()).toBe(4_000);
    expect(liveness.unconfirmedFor(60_010)).toBe(60_000);
    expect(liveness.awaitsPong()).toBe(true);
  });
});

describe("message sizes", () => {
  it("count the bytes a message holds, as sent", () => {
    expect(byteLengthOf("é€")).toBe(5);
    expect(byteLengthOf(new Uint8Array(7))).toBe(7);
    expect(byteLengthOf(new Uint16Array(3))).toBe(6);
    expect(byteLengthOf(new ArrayBuffer(9))).toBe(9);
    expect(byteLengthOf(new Blob(["abc"]))).toBe(3);
  });
});
