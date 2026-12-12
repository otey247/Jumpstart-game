// The duplicate cleaner while the database is out of reach: it backs off and logs rarely, then settles once the
// database answers again.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import { DEDUPE_MAX_RETRY_MS, DuplicateCleaner } from "../../src/realtime/dedupe.ts";

const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });

describe("the duplicate cleaner during a database outage", () => {
  let down: boolean;
  let queries: number;
  let warnings: Array<{ failures?: unknown }>;
  let cleaner: DuplicateCleaner;

  beforeEach(() => {
    vi.useFakeTimers();
    down = true;
    queries = 0;
    warnings = [];
    const db = {
      query: async () => {
        queries += 1;
        if (down) throw refused;
        return { rows: [] };
      },
    } as unknown as Db;
    cleaner = new DuplicateCleaner(
      {
        db,
        liveDoc: () => null,
        write: async () => true,
        settling: () => false,
        warn: (obj) => void warnings.push(obj as { failures?: unknown }),
      },
      { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 },
    );
  });

  afterEach(() => {
    cleaner.stop();
    vi.useRealTimers();
  });

  it("waits longer after each failed check and logs one a minute, not one a retry", async () => {
    cleaner.note("ws_1", ["e_1", "e_2"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // 1 s, 2 s, 4 s ... up to a minute between checks: 6 checks in the first 63.5 s, then one a minute.
    expect(queries).toBeGreaterThanOrEqual(14);
    expect(queries).toBeLessThanOrEqual(16);
    expect(warnings.length).toBeGreaterThanOrEqual(9);
    expect(warnings.length).toBeLessThanOrEqual(11);
    expect(warnings[0]!.failures).toBe(1);
    expect(cleaner.idle).toBe(false);

    down = false;
    await vi.advanceTimersByTimeAsync(DEDUPE_MAX_RETRY_MS);
    expect(cleaner.idle).toBe(true);
  });

  it("checks at its usual pace again once a check works", async () => {
    cleaner.note("ws_1", ["e_1"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(queries).toBe(1);
    down = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleaner.idle).toBe(true);

    const before = queries;
    cleaner.note("ws_1", ["e_3"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(queries).toBe(before + 1);
    expect(cleaner.idle).toBe(true);
  });
});
