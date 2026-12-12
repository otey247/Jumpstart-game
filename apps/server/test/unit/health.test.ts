// The probes (apps/server/src/routes/health.ts): readiness answers within its bound whatever the database does and
// recovers on its own, and the probe the platform takes traffic by never asks the database.

import fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../src/context.ts";
import type { Db } from "../../src/db/pool.ts";
import { healthRoutes, READINESS_REUSE_MS, type ServingState } from "../../src/routes/health.ts";

const CHECK_MS = 50;
const MIGRATIONS = [{ version: "001_init", file: "001_init.sql" }];

/** A database that answers the readiness queries, or leaves each query it is asked without an answer. */
class FakeDatabase {
  answers = true;
  /** Queries asked and not answered yet. */
  readonly waiting: Array<(rows: unknown[]) => void> = [];
  asked = 0;

  readonly db = {
    query: (text: string) => {
      this.asked += 1;
      const rows = text.includes("to_regclass") ? [{ present: true }] : [{ version: "001_init" }];
      if (this.answers) return Promise.resolve({ rows });
      return new Promise((resolve) => this.waiting.push(() => resolve({ rows })));
    },
  } as unknown as Db;
}

let app: FastifyInstance | null = null;

async function start(database: FakeDatabase, serving: ServingState = { stopping: false }): Promise<FastifyInstance> {
  app = fastify();
  await app.register(healthRoutes, {
    ctx: { db: database.db } as AppContext,
    migrations: MIGRATIONS,
    serving,
    readinessCheckMs: CHECK_MS,
  });
  await app.ready();
  return app;
}

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = null;
});

describe("/readyz", () => {
  it("answers ready when the database answers", async () => {
    const server = await start(new FakeDatabase());
    const res = await server.inject("/readyz");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ready", checks: { database: "ok", schema: "current" } });
  });

  it("answers within its bound when the database gives no answer, and is ready again once it does", async () => {
    const database = new FakeDatabase();
    database.answers = false;
    const server = await start(database);
    const started = Date.now();
    const res = await server.inject("/readyz");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: "not_ready", checks: { database: "unreachable", schema: "unknown" } });
    expect(Date.now() - started).toBeLessThan(1_000);

    // The query that got no answer still waits. New connections work again: the next check is on one of them.
    expect(database.waiting).toHaveLength(1);
    database.answers = true;
    await vi.waitFor(async () => expect((await server.inject("/readyz")).statusCode).toBe(200), {
      timeout: READINESS_REUSE_MS + 2_000,
      interval: 100,
    });
  });

  it("starts no check after two that the database has not answered, until one of them ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const database = new FakeDatabase();
    database.answers = false;
    const server = await start(database);
    const probe = async (): Promise<number> => {
      const res = server.inject("/readyz");
      await vi.advanceTimersByTimeAsync(CHECK_MS + 1);
      const { statusCode } = await res;
      // Past the time an answer is reused.
      await vi.advanceTimersByTimeAsync(READINESS_REUSE_MS);
      return statusCode;
    };
    expect(await probe()).toBe(503);
    expect(await probe()).toBe(503);
    expect(database.asked).toBe(2);
    // Each check that waits holds a connection of the pool: probes must not take them all.
    for (let n = 0; n < 5; n += 1) expect(await probe()).toBe(503);
    expect(database.asked).toBe(2);

    // One of the checks ends, as the pool's query timeout ends it: the next probe checks again.
    database.answers = true;
    database.waiting.shift()!([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await probe()).toBe(200);
  });
});

describe("/servingz", () => {
  it("answers without the database, and 503 from the moment the server is told to stop", async () => {
    const database = new FakeDatabase();
    database.answers = false;
    const serving: ServingState = { stopping: false };
    const server = await start(database, serving);
    const before = await server.inject("/servingz");
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({ status: "serving" });
    expect(database.asked).toBe(0);

    serving.stopping = true;
    const after = await server.inject("/servingz");
    expect(after.statusCode).toBe(503);
    expect(after.json()).toEqual({ status: "stopping" });
    // Liveness is another question: the process still answers.
    expect((await server.inject("/healthz")).statusCode).toBe(200);
  });
});
