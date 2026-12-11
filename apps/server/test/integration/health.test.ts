import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import { resetDatabase, startServer, testPool, type TestServer } from "./helpers.ts";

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
