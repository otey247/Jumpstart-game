import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import { resetDatabase, startServer, testConfig, testPool, type TestServer } from "./helpers.ts";

let db: Db;
let server: TestServer;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db);
});

afterAll(async () => {
  await server.close();
  await db.end();
});

describe("health probes", () => {
  it("report liveness without touching the database", async () => {
    const res = await server.app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("report ready when the database is reachable and fully migrated", async () => {
    const res = await server.app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ready", checks: { database: "ok", schema: "current" } });
  });

  it("report not ready while migrations are pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-migrations-"));
    copyFileSync(join(MIGRATIONS_DIR, "001_init.sql"), join(dir, "001_init.sql"));
    writeFileSync(join(dir, "002_next.sql"), "SELECT 1;");
    const ahead = await startServer(db, { overrides: { migrationsDir: dir } });
    try {
      const res = await ahead.app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", checks: { database: "ok", schema: "pending" } });
    } finally {
      await ahead.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("report not ready when the database cannot be reached", async () => {
    const unreachable = createPool({ databaseUrl: "postgres://gt:gt@127.0.0.1:1/gt_test", databaseSsl: false });
    const offline = await startServer(unreachable);
    try {
      const res = await offline.app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", checks: { database: "unreachable", schema: "unknown" } });
      expect((await offline.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    } finally {
      await offline.close();
      await unreachable.end();
    }
  });
});

describe("the probe the platform takes traffic by", () => {
  it("answers 503 once the server is told to stop, while it still answers everything else", async () => {
    const stopping = await startServer(db);
    try {
      expect((await stopping.app.inject({ method: "GET", url: "/servingz" })).statusCode).toBe(200);
      // What a SIGTERM does first, before migrations in progress, the retention job and the close itself.
      stopping.app.stopServing();
      const res = await stopping.app.inject({ method: "GET", url: "/servingz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "stopping" });
      expect((await stopping.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
      expect((await stopping.app.inject({ method: "GET", url: "/api/time" })).statusCode).toBe(200);
    } finally {
      await stopping.close();
    }
  });
});

/** A pool that counts the queries that read the migrations table. */
function countingMigrationReads(pool: Db): { db: Db; count: () => number } {
  let count = 0;
  const db = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (...args: unknown[]) => {
          if (typeof args[0] === "string" && args[0].includes("schema_migrations")) count += 1;
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db, count: () => count };
}

describe("readiness under a flood of probes", () => {
  it("checks the database once for every probe that arrives together", async () => {
    const counting = countingMigrationReads(db);
    const probed = await startServer(counting.db);
    try {
      const before = counting.count();
      const answers = await Promise.all(
        Array.from({ length: 50 }, () => probed.app.inject({ method: "GET", url: "/readyz" })),
      );
      expect(answers.map((res) => res.statusCode)).toEqual(Array.from({ length: 50 }, () => 200));
      // One check reads the migrations table twice: whether it exists, then its versions.
      expect(counting.count() - before).toBe(2);
      // An answer is reused for a moment after it arrives.
      expect((await probed.app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
      expect(counting.count() - before).toBeLessThanOrEqual(4);
    } finally {
      await probed.close();
    }
  });

  it("logs a database it cannot reach once, however many probes fail", async () => {
    const logs: string[] = [];
    const unreachable = createPool({ databaseUrl: "postgres://gt:gt@127.0.0.1:1/gt_test", databaseSsl: false });
    const offline = await startServer(unreachable, {
      config: testConfig({ LOG_LEVEL: "info" }),
      overrides: { logStream: { write: (line: string) => void logs.push(line) } },
    });
    try {
      for (let round = 0; round < 3; round += 1) {
        const answers = await Promise.all(
          Array.from({ length: 20 }, () => offline.app.inject({ method: "GET", url: "/readyz" })),
        );
        expect(answers.every((res) => res.statusCode === 503)).toBe(true);
      }
      expect(logs.filter((line) => line.includes("Readiness check could not reach the database"))).toHaveLength(1);
    } finally {
      await offline.close();
      await unreachable.end();
    }
  });
});

describe("server time", () => {
  it("gives the server clock in epoch milliseconds", async () => {
    const before = Date.now();
    const res = await server.app.inject({ method: "GET", url: "/api/time" });
    const { now } = res.json() as { now: number };
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});
