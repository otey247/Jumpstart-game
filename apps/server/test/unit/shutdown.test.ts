// A stop (apps/server/src/shutdown.ts): the platform is told to send nothing new before the stop waits for anything,
// and what a stop cut short is logged for what it was.

import { describe, expect, it, vi } from "vitest";
import { MigrationsStopped } from "../../src/db/migrate.ts";
import type { RetentionSchedule } from "../../src/jobs/retention.ts";
import { handleShutdown, MIGRATION_STOP_GRACE_MS, type StopHost } from "../../src/shutdown.ts";

/** A process that records what it was asked, and a server that records the order it was stopped in. */
function stage() {
  const order: string[] = [];
  const listeners = new Map<string, (signal: NodeJS.Signals) => void>();
  const exited: number[] = [];
  let done: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => (done = resolve));
  const host: StopHost = {
    on: (signal, listener) => listeners.set(signal, listener),
    exit: (code) => {
      exited.push(code);
      order.push(`exit ${code}`);
      done();
    },
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const app = {
    log,
    stopServing: () => void order.push("serving stopped"),
    close: () => {
      order.push("closed");
      return Promise.resolve();
    },
  };
  return {
    order,
    exited,
    ended,
    log,
    shutdown: handleShutdown(app, host),
    signal: (signal: "SIGTERM" | "SIGINT") => listeners.get(signal)!(signal),
  };
}

/** A retention job with a run in progress: its stop waits until the run is let go. */
function retentionInProgress(order: string[]): { job: RetentionSchedule; finish: () => void } {
  let finish: () => void = () => undefined;
  const running = new Promise<void>((resolve) => (finish = resolve));
  const job = {
    stop: () => {
      order.push("retention asked to stop");
      return running;
    },
  } as unknown as RetentionSchedule;
  return { job, finish };
}

describe("a stop", () => {
  it("has the platform send nothing new from the signal on, before it waits for a retention run", async () => {
    const s = stage();
    const retention = retentionInProgress(s.order);
    s.shutdown.attach(retention.job);
    expect(s.shutdown.stopping()).toBe(false);
    expect(s.shutdown.migrationStop.signal.aborted).toBe(false);

    s.signal("SIGTERM");
    await vi.waitFor(() => expect(s.order).toContain("retention asked to stop"));
    expect(s.order, "while the run finishes, the probe already fails").toEqual([
      "serving stopped",
      "retention asked to stop",
    ]);
    expect(s.shutdown.stopping()).toBe(true);
    expect(s.shutdown.migrationStop.signal.aborted).toBe(true);
    expect(s.shutdown.migrationStop.graceMs).toBe(MIGRATION_STOP_GRACE_MS);

    retention.finish();
    await s.ended;
    expect(s.order).toEqual(["serving stopped", "retention asked to stop", "closed", "exit 0"]);
    expect(s.log.warn).not.toHaveBeenCalled();
    expect(s.log.error).not.toHaveBeenCalled();
  });

  it("stops once, whatever signals follow the first", async () => {
    const s = stage();
    s.signal("SIGINT");
    s.signal("SIGTERM");
    s.signal("SIGINT");
    await s.ended;
    expect(s.order).toEqual(["serving stopped", "closed", "exit 0"]);
    expect(s.exited).toEqual([0]);
    expect(s.log.info).toHaveBeenCalledTimes(1);
    expect(s.log.info).toHaveBeenCalledWith({ signal: "SIGINT" }, "Shutting down");
  });

  it("logs migrations it ended as stopped, with what was left, and exits 0", async () => {
    const s = stage();
    const run = Promise.reject(new MigrationsStopped(["003_document_version"], "running", 20_150));
    run.catch(() => undefined);
    s.shutdown.migrating(run);
    s.signal("SIGTERM");
    await s.ended;
    expect(s.log.warn.mock.calls).toEqual([
      [
        { pending: ["003_document_version"], phase: "running", ms: 20_150 },
        "Migrations stopped before they finished; they rolled back",
      ],
    ]);
    expect(s.order).toEqual(["serving stopped", "closed", "exit 0"]);
  });

  it("logs migrations that failed for another reason as failed, and still closes", async () => {
    const s = stage();
    const failure = new Error("the database refused");
    const run = Promise.reject(failure);
    run.catch(() => undefined);
    s.shutdown.migrating(run);
    s.signal("SIGTERM");
    await s.ended;
    expect(s.log.warn.mock.calls).toEqual([[{ err: failure }, "Migrations failed while the server was stopping"]]);
    expect(s.order).toEqual(["serving stopped", "closed", "exit 0"]);
  });

  it("exits 1 when the close fails", async () => {
    const s = stage();
    const failure = new Error("the pool would not end");
    s.shutdown.attach({ stop: () => Promise.reject(failure) } as unknown as RetentionSchedule);
    s.signal("SIGTERM");
    await s.ended;
    expect(s.log.error).toHaveBeenCalledWith({ err: failure }, "Shutdown failed");
    expect(s.exited).toEqual([1]);
  });
});
