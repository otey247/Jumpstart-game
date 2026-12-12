// The server's `Realtime load` line (docs/operations.md, "Queries"): logged while the server holds sockets or
// documents, with counts and timings only, and quiet while it holds nothing.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { docName } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { resetDatabase, testConfig, testPool, type Browser } from "./helpers.ts";
import { FAST_REALTIME, inDays, LiveServer } from "./live.ts";

const lines: string[] = [];
const loadLines = () => lines.filter((line) => line.includes('"msg":"Realtime load"'));
const loads = () => loadLines().map((line) => JSON.parse(line) as Record<string, unknown>);

let db: Db;
let server: LiveServer;
let facilitator: Browser;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: {
      realtime: { ...FAST_REALTIME, loadLogMs: 100 },
      logStream: { write: (line) => void lines.push(line) },
    },
  });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

describe("the realtime load line", () => {
  it("counts sockets, documents, and connections, and times the event loop, with no ids or names", async () => {
    await vi.waitUntil(() => server.realtime.hocuspocus.documents.size === 0, { timeout: 5_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    // Nothing is connected or loaded yet: nothing is logged.
    expect(loads()).toEqual([]);

    const workshop = await facilitator.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: [{ name: "Ops" }],
    });
    const table = docName({ kind: "table", workshopId: workshop.id, tableId: workshop.tables[0]!.id });
    await server.connect(facilitator, workshop.id, [table]);
    await server.connect(facilitator, workshop.id, [table]);
    lines.length = 0;
    await vi.waitUntil(() => loads().length >= 2, { timeout: 5_000, interval: 20 });

    const line = loads().at(-1)!;
    expect(line).toMatchObject({
      level: 30,
      sockets: 2,
      peakSockets: 2,
      droppedSockets: 0,
      busiestAddressSockets: 2,
      sessions: 1,
      connections: 2,
      failedStores: 0,
    });
    expect(line.documents).toBeGreaterThanOrEqual(1);
    expect(line.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(line.rssMb).toBeGreaterThan(0);
    const delay = line.eventLoopDelayMs as Record<string, number>;
    for (const key of ["p50", "p99", "max"]) expect(delay[key]).toBeGreaterThanOrEqual(0);
    expect(delay.p50).toBeLessThanOrEqual(delay.max!);
    for (const text of loadLines()) {
      for (const secret of [workshop.id, table, "Acme Freight", "Fran Facilitator", "fac@example.com", "127.0.0.1"]) {
        expect(text).not.toContain(secret);
      }
    }

    // Once the devices leave and the documents unload, the line stops.
    server.destroyDevices();
    await vi.waitUntil(() => loads().some((load) => load.sockets === 0), { timeout: 5_000, interval: 20 });
    await vi.waitUntil(() => server.realtime.hocuspocus.documents.size === 0, { timeout: 5_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const count = loads().length;
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(loads().length).toBe(count);
  });
});
