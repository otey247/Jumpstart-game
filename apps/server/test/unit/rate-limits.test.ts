import { describe, expect, it } from "vitest";
import {
  addressKey,
  Buckets,
  DEFAULT_RATE_LIMITS,
  EARNED_FAILURES_MAX,
  FailedLookups,
  GUARDED_FAILURES,
} from "../../src/http/rate-limits.ts";
import { TokenBucket } from "../../src/token-bucket.ts";

describe("address keys", () => {
  it("keep IPv4 addresses and count IPv6 per /64", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::");
    expect(addressKey("2001:DB8:1:2::9")).toBe("2001:db8:1:2::");
    expect(addressKey("2001:db8:1:3::9")).toBe("2001:db8:1:3::");
    expect(addressKey("not an address")).toBe("not an address");
  });

  it("drop the port a proxy may write after an address", () => {
    expect(addressKey("203.0.113.7:51234")).toBe("203.0.113.7");
    expect(addressKey("203.0.113.7:443")).toBe(addressKey("203.0.113.7:51235"));
    expect(addressKey("[2001:db8:1:2::9]:443")).toBe("2001:db8:1:2::");
    expect(addressKey("[::ffff:203.0.113.7]:80")).toBe("203.0.113.7");
    // Without brackets, the last group of an IPv6 address is not a port.
    expect(addressKey("2001:db8:1:2::443")).toBe("2001:db8:1:2::");
  });
});

describe("request buckets", () => {
  it("allow a burst of max, then refill at max per window", () => {
    let now = 0;
    const buckets = new Buckets({ max: 3, timeWindow: 3_000 }, () => now);
    for (let i = 0; i < 3; i += 1) expect(buckets.take("a")).toBe(0);
    expect(buckets.take("a")).toBe(1_000);
    expect(buckets.take("b")).toBe(0);
    now = 999;
    expect(buckets.take("a")).toBeGreaterThan(0);
    now = 1_000;
    expect(buckets.take("a")).toBe(0);
  });

  it("forget keys whose budget is whole again once many keys are held", () => {
    let now = 0;
    const buckets = new Buckets({ max: 10, timeWindow: 1_000 }, () => now);
    for (let i = 0; i < 10_000; i += 1) buckets.take(`old-${i}`);
    expect(buckets.size).toBe(10_000);
    now = 5_000;
    buckets.take("new");
    expect(buckets.size).toBe(1);
  });

  it("hold the honest traffic of a day for a room in the session and address budgets", () => {
    // A participant's device over a day: eight requests to join, four after each of three reconnects, then three
    // clock requests every five minutes and a suggestion every ten minutes.
    let now = 0;
    const session = new Buckets(DEFAULT_RATE_LIMITS.session, () => now);
    let refused = 0;
    const send = (count: number) => {
      for (let i = 0; i < count; i += 1) if (session.take("device") > 0) refused += 1;
    };
    send(8);
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      now = minute * 60_000;
      send(3);
      if (minute % 10 === 0) send(1);
      if (minute % 240 === 0) send(4);
    }
    expect(refused).toBe(0);
  });
});

describe("token buckets", () => {
  it("say how long until tokens are back, without taking any", () => {
    let now = 0;
    const bucket = new TokenBucket(2, 4, () => now);
    expect(bucket.take(4)).toBe(true);
    expect(bucket.waitFor(1)).toBe(500);
    expect(bucket.waitFor(1)).toBe(500);
    now = 500;
    expect(bucket.waitFor(1)).toBe(0);
  });
});

describe("failed code lookups", () => {
  const rule = { max: 3, timeWindow: 1_000 };

  it("block an address after the limit until its window ends", () => {
    let now = 0;
    const failures = new FailedLookups(rule, 1_000, () => now);
    expect(failures.blockedFor("a")).toBe(0);
    failures.recordFailure("a");
    failures.recordFailure("a");
    expect(failures.blockedFor("a")).toBe(0);
    now = 400;
    failures.recordFailure("a");
    expect(failures.blockedFor("a")).toBe(600);
    expect(failures.blockedFor("b")).toBe(0);
    now = 1_000;
    expect(failures.blockedFor("a")).toBe(0);
    failures.recordFailure("a");
    expect(failures.blockedFor("a")).toBe(0);
  });

  it("allow an address one more failure for each successful join, up to a cap", () => {
    let now = 0;
    const failures = new FailedLookups(rule, 1_000_000, () => now);
    for (let i = 0; i < 5; i += 1) failures.recordJoin("room");
    for (let i = 0; i < 7; i += 1) failures.recordFailure("room");
    expect(failures.blockedFor("room")).toBe(0);
    failures.recordFailure("room");
    expect(failures.blockedFor("room")).toBe(1_000);

    for (let i = 0; i < EARNED_FAILURES_MAX + 50; i += 1) failures.recordJoin("busy");
    for (let i = 0; i < 3 + EARNED_FAILURES_MAX; i += 1) failures.recordFailure("busy");
    expect(failures.blockedFor("busy")).toBe(1_000);
    now = 1_000;
    expect(failures.blockedFor("busy")).toBe(0);
  });

  it("cut every address to a few failures, plus one for each join, while failures across the server are high", () => {
    let now = 0;
    const raised: number[] = [];
    const failures = new FailedLookups(
      { max: 10, timeWindow: 1_000 },
      12,
      () => now,
      (count) => raised.push(count),
    );
    failures.recordJoin("room");
    for (const key of ["a", "b", "c"]) for (let i = 0; i < GUARDED_FAILURES; i += 1) failures.recordFailure(key);
    expect(failures.guarded).toBe(false);
    expect(failures.blockedFor("a")).toBe(0);
    for (let i = 0; i < 3; i += 1) failures.recordFailure("room");
    expect(failures.guarded).toBe(true);
    expect(raised).toEqual([12]);
    // Each address that has used its few failures is blocked; the room's one join buys it one more.
    for (const key of ["a", "b", "c"]) expect(failures.blockedFor(key)).toBeGreaterThan(0);
    expect(failures.blockedFor("room")).toBe(0);
    failures.recordFailure("room");
    expect(failures.blockedFor("room")).toBeGreaterThan(0);
    // An address that has not tried yet gets its few tries, and a join earns it one more.
    for (let i = 0; i < GUARDED_FAILURES; i += 1) {
      expect(failures.blockedFor("f")).toBe(0);
      failures.recordFailure("f");
    }
    expect(failures.blockedFor("f")).toBeGreaterThan(0);
    failures.recordJoin("f");
    expect(failures.blockedFor("f")).toBe(0);
    failures.recordFailure("f");
    expect(failures.blockedFor("f")).toBeGreaterThan(0);
    expect(raised).toEqual([12]);

    // The guard lasts a window after the last failure that kept it up, then lifts.
    now = 999;
    expect(failures.guarded).toBe(true);
    now = 1_000;
    expect(failures.guarded).toBe(false);
    expect(failures.blockedFor("f")).toBe(0);
  });

  it("never allow more under the guard than without it", () => {
    const failures = new FailedLookups({ max: 1, timeWindow: 1_000 }, 1, () => 0);
    failures.recordFailure("a");
    expect(failures.guarded).toBe(true);
    expect(failures.blockedFor("a")).toBeGreaterThan(0);
  });

  it("sweep expired windows once many addresses have failed", () => {
    let now = 0;
    const failures = new FailedLookups({ max: 1, timeWindow: 10 }, 1_000_000, () => now);
    for (let i = 0; i < 10_000; i += 1) failures.recordFailure(`old-${i}`);
    now = 100;
    failures.recordFailure("new");
    const windows = (failures as unknown as { windows: Map<string, unknown> }).windows;
    expect([...windows.keys()]).toEqual(["new"]);
  });

  it("keep a bounded number of windows however many addresses fail at once, dropping the oldest", () => {
    const now = 0;
    const failures = new FailedLookups(
      { max: 2, timeWindow: 60_000 },
      1_000_000,
      () => now,
      () => undefined,
      100,
    );
    failures.recordFailure("guesser");
    failures.recordFailure("guesser");
    expect(failures.blockedFor("guesser")).toBeGreaterThan(0);
    for (let i = 0; i < 99; i += 1) failures.recordFailure(`flood-${i}`);
    expect(failures.size).toBe(100);
    expect(failures.blockedFor("guesser")).toBeGreaterThan(0);
    for (let i = 99; i < 10_000; i += 1) failures.recordFailure(`flood-${i}`);
    expect(failures.size).toBeLessThanOrEqual(100);
    expect(failures.size).toBeGreaterThanOrEqual(90);
    // The oldest went first: the guesser starts again with a new address's allowance, no more.
    expect(failures.blockedFor("guesser")).toBe(0);
    failures.recordFailure("guesser");
    failures.recordFailure("guesser");
    expect(failures.blockedFor("guesser")).toBeGreaterThan(0);
  });
});
