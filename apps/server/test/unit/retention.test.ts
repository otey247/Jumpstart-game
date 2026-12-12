// The retention schedule at a stop (docs/architecture.md, "Shutdown"): a run that waits on a database that does not
// answer must not hold up the stop.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import { scheduleRetention, type RetentionResult } from "../../src/jobs/retention.ts";
import { createNoopBridge } from "../../src/realtime/bridge.ts";

const NOTHING: RetentionResult = { workshopsPurged: 0, sessionsDeleted: 0, codesDeleted: 0 };
const STILL_RUNNING = "Retention run still in progress at shutdown; going on without it";

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the retention schedule at a stop", () => {
  it("does not wait for a run the database never answers", async () => {
    vi.useFakeTimers();
    const log = logger();
    let stopping: (() => boolean) | null = null;
    const schedule = scheduleRetention({
      db: {} as Db,
      bridge: createNoopBridge(),
      log,
      firstRunMs: 0,
      stopWaitMs: 2_000,
      run: (_db, _bridge, _now, asked) => {
        stopping = asked ?? null;
        return new Promise<RetentionResult>(() => undefined);
      },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(stopping).not.toBeNull();
    expect(stopping!()).toBe(false);

    let stopped = false;
    const stop = schedule.stop().then(() => (stopped = true));
    // The run is told to stop before its next deletion, and gets a moment to do so.
    expect(stopping!()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await stop;
    expect(log.warn).toHaveBeenCalledWith({ waitedMs: 2_000 }, STILL_RUNNING);
  });

  it("waits for a run that finishes in time, and starts no other", async () => {
    vi.useFakeTimers();
    const log = logger();
    let finish: ((result: RetentionResult) => void) | null = null;
    const run = vi.fn(() => new Promise<RetentionResult>((resolve) => (finish = resolve)));
    const schedule = scheduleRetention({
      db: {} as Db,
      bridge: createNoopBridge(),
      log,
      firstRunMs: 0,
      intervalMs: 10,
      run,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stop = schedule.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false);
    finish!(NOTHING);
    await stop;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("resolves at once when no run is in progress", async () => {
    vi.useFakeTimers();
    const run = vi.fn(() => Promise.resolve(NOTHING));
    const schedule = scheduleRetention({ db: {} as Db, bridge: createNoopBridge(), log: logger(), run });
    await schedule.stop();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(run).not.toHaveBeenCalled();
  });
});
