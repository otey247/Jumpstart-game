import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.ts";
import { MIGRATION_LOCK_KEY, MigrationsStopped, runMigrations } from "../../src/db/migrate.ts";
import { createPool, type Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import { DATABASE_URL, ORIGIN, RecordingBridge, resetDatabase, testConfig, testPool } from "./helpers.ts";
import { until } from "./live.ts";

let db: Db;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
});

afterAll(async () => {
  await db.end();
});

describe("migrations", () => {
  it("run without the requests' statement timeout, which stays on every other connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-migrations-"));
    try {
      copyFileSync(join(MIGRATIONS_DIR, "001_init.sql"), join(dir, "001_init.sql"));
      writeFileSync(
        join(dir, "002_probe.sql"),
        "CREATE TABLE migration_probe AS SELECT current_setting('statement_timeout') AS value;",
      );
      expect(await runMigrations(db, dir)).toEqual(["002_probe"]);
      const probe = await db.query<{ value: string }>("SELECT value FROM migration_probe");
      expect(probe.rows[0]!.value).toBe("0");
      const pooled = await db.query<{ statement_timeout: string }>("SHOW statement_timeout");
      expect(pooled.rows[0]!.statement_timeout).toBe("15s");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.query("DROP TABLE IF EXISTS migration_probe");
      await db.query("DELETE FROM schema_migrations WHERE version = '002_probe'");
    }
  });

  it("apply each migration once when two processes start together", async () => {
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const other = testPool();
    try {
      const results = await Promise.all([runMigrations(db, MIGRATIONS_DIR), runMigrations(other, MIGRATIONS_DIR)]);
      expect(results.map((applied) => applied.join(",")).sort()).toEqual([
        "",
        "001_init,002_workshop_session,003_document_version,004_document_totals",
      ]);
      const { rows } = await db.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
      expect(rows).toEqual([
        { version: "001_init" },
        { version: "002_workshop_session" },
        { version: "003_document_version" },
        { version: "004_document_totals" },
      ]);
    } finally {
      await other.end();
    }
  });
});

describe("migrations and the pool's query timeout", () => {
  it("wait for another process to finish migrating for longer than any request's query may take", async () => {
    // Requests give up on a query after 17 seconds; this pool after 300 ms.
    const quick = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false }, undefined, { queryTimeoutMs: 300 });
    const holder = await db.connect();
    let run: Promise<string[]> | undefined;
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY.toString()]);
      run = runMigrations(quick, MIGRATIONS_DIR);
      const settled = run.then(
        () => "finished",
        (err: unknown) => err,
      );
      await until(async () => {
        const { rows } = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        return rows[0]!.n === 1;
      });
      // Proving that something does not happen: the wait goes on well past the pool's query timeout.
      const waited = await Promise.race([settled, new Promise((resolve) => setTimeout(() => resolve("waiting"), 900))]);
      expect(waited).toBe("waiting");
      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY.toString()]);
      expect(await run).toEqual([]);
      // The pool keeps its timeout for everything else.
      await expect(quick.query("SELECT pg_sleep(1)")).rejects.toThrow("Query read timeout");
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await run?.catch(() => undefined);
      await quick.end();
    }
  });
});

describe("migrations when the process stops", () => {
  const LOCK = MIGRATION_LOCK_KEY.toString();

  /** Sessions of this database waiting for an advisory lock, as the migrations do while another process migrates. */
  async function lockWaiters(): Promise<number> {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    return rows[0]!.n;
  }

  /** Resolves with what `run` settles with, or "still running" after three seconds. */
  function settledWithin(run: Promise<string[]>): Promise<unknown> {
    const stuck = new Promise((resolve) => setTimeout(() => resolve("still running"), 3_000).unref());
    return Promise.race([
      run.then(
        (applied) => applied,
        (err: unknown) => err,
      ),
      stuck,
    ]);
  }

  it("finish when they can within the stop's grace", async () => {
    const holder = await db.connect();
    const stop = new AbortController();
    let run: Promise<string[]> | undefined;
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [LOCK]);
      run = runMigrations(db, MIGRATIONS_DIR, { signal: stop.signal, graceMs: 10_000 });
      await until(async () => (await lockWaiters()) === 1);
      stop.abort();
      await holder.query("SELECT pg_advisory_unlock($1)", [LOCK]);
      expect(await settledWithin(run)).toEqual([]);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await run?.catch(() => undefined);
    }
  });

  it("stop waiting for another process once the stop's grace is over, and let go of the lock", async () => {
    const holder = await db.connect();
    const stop = new AbortController();
    let run: Promise<string[]> | undefined;
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [LOCK]);
      run = runMigrations(db, MIGRATIONS_DIR, { signal: stop.signal, graceMs: 200 });
      await until(async () => (await lockWaiters()) === 1);
      stop.abort();
      const stopped = await settledWithin(run);
      expect(stopped).toBeInstanceOf(MigrationsStopped);
      // It says what it was doing and what was left to apply, for the log: nothing, on a migrated database.
      expect(stopped).toMatchObject({ pending: [], phase: "waiting for another process to finish migrating" });
      expect((stopped as MigrationsStopped).ms).toBeGreaterThanOrEqual(200);
      // The session ended in the database too, rather than waiting on for a process that has gone.
      await until(async () => (await lockWaiters()) === 0);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await run?.catch(() => undefined);
    }
  });

  it("roll back a migration still running once the stop's grace is over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gt-migrations-"));
    const stop = new AbortController();
    let run: Promise<string[]> | undefined;
    // Matched as a parameter, so the queries that look for the migration never match themselves.
    const slow = "%CREATE TABLE slow_probe%";
    try {
      copyFileSync(join(MIGRATIONS_DIR, "001_init.sql"), join(dir, "001_init.sql"));
      writeFileSync(join(dir, "002_slow.sql"), "CREATE TABLE slow_probe (id int); SELECT pg_sleep(30);");
      run = runMigrations(db, dir, { signal: stop.signal, graceMs: 200 });
      await until(async () => {
        const { rows } = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1",
          [slow],
        );
        return rows[0]!.n === 1;
      });
      stop.abort();
      const stopped = await settledWithin(run);
      expect(stopped).toBeInstanceOf(MigrationsStopped);
      expect(stopped).toMatchObject({ pending: ["002_slow"], phase: "running" });
      const { rows } = await db.query<{ table: string | null }>("SELECT to_regclass('slow_probe')::text AS table");
      expect(rows[0]!.table).toBeNull();
      expect((await db.query("SELECT 1 FROM schema_migrations WHERE version = '002_slow'")).rowCount).toBe(0);
    } finally {
      // Whatever happened above, end the slow migration rather than wait out its sleep.
      await db.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1",
        [slow],
      );
      await run?.catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
      await db.query("DROP TABLE IF EXISTS slow_probe");
      await db.query("DELETE FROM schema_migrations WHERE version = '002_slow'");
    }
  });
});

describe("shutdown", () => {
  it("closes realtime connections first, so open sockets cannot hold it up", async () => {
    // What the realtime server will hold: upgraded sockets, which the HTTP server waits for when it closes.
    const sockets = new Set<Duplex>();
    const bridge = new (class extends RecordingBridge {
      override async close() {
        for (const socket of sockets) socket.destroy();
        await super.close();
      }
    })();
    const app = await buildApp(testConfig(), { db, bridge });
    app.server.on("upgrade", (_request, socket: Duplex) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      sockets.add(socket);
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    const client = connect(port, "127.0.0.1");
    let closing: Promise<string> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("error", reject);
        client.once("data", () => resolve());
        client.write("GET /collab HTTP/1.1\r\nHost: gt.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      });
      expect(sockets.size).toBe(1);
      closing = app.close().then(() => "closed");
      const stuck = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 3_000).unref());
      expect(await Promise.race([closing, stuck])).toBe("closed");
      expect(bridge.of("close")).toHaveLength(1);
    } finally {
      // Whatever happened above, let the server finish closing.
      client.destroy();
      for (const socket of sockets) socket.destroy();
      await (closing ?? app.close());
    }
  });

  /** Resolves with "closed" once the app has closed, or "still waiting" after three seconds. */
  function closeWithin(app: FastifyInstance): { result: Promise<string>; closing: Promise<void> } {
    const closing = app.close();
    const stuck = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 3_000).unref());
    return { result: Promise.race([closing.then(() => "closed"), stuck]), closing };
  }

  /** A raw client connection to the app, returned once the app has accepted it. */
  async function rawConnection(app: FastifyInstance): Promise<Socket> {
    const accepted = once(app.server, "connection");
    const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    socket.setEncoding("utf8");
    await accepted;
    return socket;
  }

  it("ends a connection that never sent a request, as a browser's preconnect does", async () => {
    const app = await buildApp(testConfig(), { db });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = await rawConnection(app);
    const ended = once(socket, "close");
    const { result, closing } = closeWithin(app);
    try {
      expect(await result).toBe("closed");
      await ended;
    } finally {
      socket.destroy();
      await closing;
    }
  });

  it("answers a request in flight when it begins, then ends that connection", async () => {
    const app = await buildApp(testConfig(), { db });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = await rawConnection(app);
    let received = "";
    socket.on("data", (chunk: string) => (received += chunk));
    const body = JSON.stringify({ email: "pat@example.com", name: "Pat" });
    const arrived = once(app.server, "request");
    // The headers and half the body: the request is in flight until the rest arrives.
    socket.write(
      `POST /api/auth/dev HTTP/1.1\r\nHost: gt.test\r\nOrigin: ${ORIGIN}\r\nConnection: keep-alive\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`,
    );
    await arrived;
    const ended = once(socket, "close");
    const { result, closing } = closeWithin(app);
    try {
      socket.write(body.slice(10));
      expect(await result).toBe("closed");
      await ended;
      expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
      expect(received).toContain('"email":"pat@example.com"');
    } finally {
      socket.destroy();
      await closing;
    }
  });

  it("ends a request whose body stops arriving, once requests have had their time", async () => {
    const app = await buildApp(testConfig(), { db, drainMs: 200 });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = await rawConnection(app);
    const arrived = once(app.server, "request");
    // The headers and a little of the body, and nothing more: a slow client, or one that left without closing.
    socket.write(
      `POST /api/auth/dev HTTP/1.1\r\nHost: gt.test\r\nOrigin: ${ORIGIN}\r\n` +
        `Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"email":`,
    );
    await arrived;
    const ended = once(socket, "close");
    const { result, closing } = closeWithin(app);
    try {
      expect(await result).toBe("closed");
      await ended;
    } finally {
      socket.destroy();
      await closing;
    }
  });
});
