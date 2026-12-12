// The server while its database is out of reach, behind a proxy the test cuts: requests answer 503 instead of failing,
// realtime documents keep syncing, a document whose store failed is stored once the database is back even while
// devices keep it open, a device that cannot be signed in is told to try again and the outage is logged once, and a
// shutdown during the outage waits for its stores until its deadline instead of failing.

import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { docName, hasEntry, writeEntry } from "@gt/model";
import { buildApp } from "../../src/app.ts";
import { MIGRATION_LOCK_KEY, MigrationsStopped, runMigrations } from "../../src/db/migrate.ts";
import { createPool, isQueryTimeout, withTransaction, type Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import { DATABASE_URL, errorCode, resetDatabase, testConfig, testPool, type Browser } from "./helpers.ts";
import { FAST_REALTIME, inDays, LiveServer, storedDoc, testEntry } from "./live.ts";

/** A TCP proxy in front of PostgreSQL that cuts every connection and refuses new ones, as a database outage does. */
class DatabaseProxy {
  private readonly sockets = new Set<net.Socket>();
  private server: net.Server | null = null;
  private port = 0;

  constructor(private readonly target: URL) {}

  /** The database URL through the proxy. */
  get url(): string {
    const url = new URL(this.target);
    url.hostname = "127.0.0.1";
    url.port = String(this.port);
    return url.toString();
  }

  async resume(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((client) => {
      const upstream = net.connect(Number(this.target.port || 5432), this.target.hostname);
      for (const socket of [client, upstream]) {
        this.sockets.add(socket);
        socket
          .on("error", () => undefined)
          .on("close", () => {
            this.sockets.delete(socket);
            client.destroy();
            upstream.destroy();
          });
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }

  /**
   * Stops passing anything on the connections open now, without closing them, while new connections work: a network
   * path that drops packets, or a failover after which the old address never answers.
   */
  freeze(): void {
    for (const socket of this.sockets) {
      socket.unpipe();
      socket.pause();
    }
  }

  async cut(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const lines: string[] = [];
const logged = (text: string) => lines.some((line) => line.includes(text));

let direct: Db;
let proxy: DatabaseProxy;
let pool: Db;
let server: LiveServer;
let facilitator: Browser;

async function start(realtime: Record<string, unknown> = {}): Promise<LiveServer> {
  return LiveServer.start(pool, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: {
      realtime: { ...FAST_REALTIME, retryStoresMs: 200, ...realtime },
      logStream: { write: (line) => void lines.push(line) },
    },
  });
}

beforeAll(async () => {
  direct = testPool();
  await resetDatabase(direct);
  proxy = new DatabaseProxy(new URL(DATABASE_URL));
  await proxy.resume();
  pool = createPool({ databaseUrl: proxy.url, databaseSsl: false });
  server = await start();
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterEach(async () => {
  await proxy.resume();
  server.destroyDevices();
  lines.length = 0;
});

afterAll(async () => {
  await proxy.resume();
  await server.close();
  await pool.end();
  await proxy.cut();
  await direct.end();
});

/** Whether the stored row of a document holds an entry. */
async function stored(name: string, id: string): Promise<boolean> {
  const doc = await storedDoc(direct, name);
  return doc !== null && hasEntry(doc, id);
}

describe("while the database is out of reach", () => {
  it("answers requests with 503 and a plain message instead of an internal error, and serves again after", async () => {
    await proxy.cut();
    const res = await facilitator.get("/api/workshops");
    expect(res.statusCode).toBe(503);
    expect(errorCode(res)).toBe("unavailable");
    expect(res.json()).toMatchObject({ error: { message: "This can't be done right now. Try again in a minute." } });
    expect(res.headers["retry-after"]).toBe("30");
    expect((await server.app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
    expect(logged("A request could not reach the database")).toBe(true);
    expect(logged("Request failed")).toBe(false);

    await proxy.resume();
    expect((await facilitator.get("/api/workshops")).statusCode).toBe(200);
  });

  it("keeps realtime documents syncing, and stores what changed once the database is back, while devices keep them open", async () => {
    const workshop = await facilitator.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: [{ name: "Ops" }],
    });
    const tableId = workshop.tables[0]!.id;
    const table = docName({ kind: "table", workshopId: workshop.id, tableId });
    const writer = await server.connect(facilitator, workshop.id, [table]);
    const reader = await server.connect(facilitator, workshop.id, [table]);
    const before = testEntry(tableId, "Before the outage");
    writeEntry(writer.doc(table), before);
    await vi.waitUntil(() => stored(table, before.id), { timeout: 5_000, interval: 20 });

    await proxy.cut();
    const during = testEntry(tableId, "During the outage");
    writeEntry(writer.doc(table), during);
    await writer.applied(table);
    // Realtime goes on: the other device gets the note at once.
    await vi.waitUntil(() => hasEntry(reader.doc(table), during.id), { timeout: 5_000, interval: 10 });
    await vi.waitUntil(() => logged("Could not store a realtime document"), { timeout: 5_000, interval: 20 });

    await proxy.resume();
    // Nothing changes the document again: the retry stores it with both devices still connected.
    await vi.waitUntil(() => stored(table, during.id), { timeout: 5_000, interval: 50 });
    expect(writer.socketCloses).toEqual([]);
    expect(reader.socketCloses).toEqual([]);
  });

  it("tells a device it cannot sign in to try again, and logs the outage once rather than at every device", async () => {
    // A server of its own, so no earlier test's lookups are cached or logged.
    const other = await start();
    try {
      const staff = other.browser();
      await staff.signIn("sam@example.com", "Sam Second");
      const workshop = await staff.createWorkshop({
        client: "Acme Freight",
        date: inDays(30),
        tables: [{ name: "Ops" }],
      });
      const table = docName({ kind: "table", workshopId: workshop.id, tableId: workshop.tables[0]!.id });
      // Tokens come from the database too, so the devices get theirs first.
      const devices = [await other.device(staff, workshop.id), await other.device(staff, workshop.id)];

      await proxy.cut();
      for (const device of devices) await expect(device.open(table)).rejects.toThrow("unavailable");
      const warnings = lines.filter((line) => line.includes("Could not check realtime access with the database"));
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(warnings[0]!)).toMatchObject({ failures: 1 });
      expect(logged("Could not authorize a realtime connection")).toBe(false);

      await proxy.resume();
      const device = await other.device(staff, workshop.id);
      await device.open(table);
    } finally {
      await other.close();
    }
  });

  it("lets a shutdown wait out its deadline for the stores, then finish, instead of failing on a hook timeout", async () => {
    // Fastify gives a close hook 10 s by default; this server's realtime shutdown waits up to 10.5 s.
    const other = await start({ shutdownMs: 10_500 });
    const browser = other.browser();
    for (const [key, value] of facilitator.cookies) browser.cookies.set(key, value);
    const workshop = await browser.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: [{ name: "Ops" }],
    });
    const tableId = workshop.tables[0]!.id;
    const table = docName({ kind: "table", workshopId: workshop.id, tableId });
    const device = await other.connect(browser, workshop.id, [table]);

    await proxy.cut();
    const entry = testEntry(tableId, "Said just before the stop");
    writeEntry(device.doc(table), entry);
    await device.applied(table);
    await vi.waitUntil(() => logged("Could not store a realtime document"), { timeout: 5_000, interval: 20 });

    const started = Date.now();
    await expect(other.close()).resolves.toBeUndefined();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(10_000);
    expect(took).toBeLessThan(15_000);
    expect(logged("Realtime documents were not all stored before shutdown")).toBe(true);
    expect(logged("The realtime bridge did not close cleanly")).toBe(false);
    // Stores were tried again and again; each failing document is logged once, not at every try.
    const failures = lines
      .filter((line) => line.includes("Could not store a realtime document"))
      .map((line) => JSON.parse(line) as { doc: string });
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.length).toBe(new Set(failures.map((failure) => failure.doc)).size);
  }, 30_000);
});

describe("a database connection that goes silent", () => {
  /** A pool through the proxy that gives up on a query after a second, where the server's waits 17. */
  const QUERY_TIMEOUT = 1_000;
  let quick: Db;

  beforeAll(() => {
    quick = createPool({ databaseUrl: proxy.url, databaseSsl: false }, undefined, { queryTimeoutMs: QUERY_TIMEOUT });
  });

  afterAll(async () => {
    await quick.end();
  });

  it("fails its query once the query timeout is over, and the next query runs on a new connection", async () => {
    await quick.query("SELECT 1");
    expect(quick.totalCount).toBe(1);
    proxy.freeze();
    const started = Date.now();
    await expect(quick.query("SELECT 1")).rejects.toSatisfy(isQueryTimeout);
    expect(Date.now() - started).toBeLessThan(QUERY_TIMEOUT + 1_000);
    // The pool let go of the silent connection, so nothing else draws it.
    expect(quick.totalCount).toBe(0);
    const { rows } = await quick.query<{ one: number }>("SELECT 1 AS one");
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("ends a transaction without a second wait on it for the rollback", async () => {
    await quick.query("SELECT 1");
    proxy.freeze();
    const started = Date.now();
    await expect(withTransaction(quick, (tx) => tx.query("SELECT 1"))).rejects.toSatisfy(isQueryTimeout);
    // One timeout, for the statement that got no answer: a rollback sent behind it would wait as long again.
    expect(Date.now() - started).toBeLessThan(2 * QUERY_TIMEOUT - 300);
    expect(quick.totalCount).toBe(0);
  });

  it("answers the request that drew it with 503, and the next request is served", async () => {
    // A server whose pool gives up after a second, as the real one does after 17.
    const app = await LiveServer.start(quick, {
      config: testConfig({ LOG_LEVEL: "info" }),
      overrides: { realtime: FAST_REALTIME, logStream: { write: (line) => void lines.push(line) } },
    });
    try {
      const browser = app.browser();
      await browser.signIn("silent@example.com", "Sam Silent");
      expect((await browser.get("/api/workshops")).statusCode).toBe(200);
      proxy.freeze();
      const res = await browser.get("/api/workshops");
      expect(res.statusCode).toBe(503);
      expect(errorCode(res)).toBe("unavailable");
      expect(res.headers["retry-after"]).toBe("30");
      await vi.waitFor(async () => expect((await browser.get("/api/workshops")).statusCode).toBe(200), {
        timeout: 10_000,
        interval: 200,
      });
    } finally {
      await app.close();
    }
  }, 30_000);

  it("does not hold up the server's close while a query still waits on it, and says what was left", async () => {
    // The server with a pool of its own, as it runs: closing the server ends the pool, and a query on a silent
    // connection would hold that until its timeout, 17 seconds on.
    const app = await buildApp(testConfig({ DATABASE_URL: proxy.url, LOG_LEVEL: "info" }), {
      realtime: FAST_REALTIME,
      logStream: { write: (line) => void lines.push(line) },
    });
    let closed = false;
    try {
      await app.ctx.db.query("SELECT 1");
      proxy.freeze();
      const waiting = app.ctx.db.query("SELECT 1").then(
        () => "answered",
        () => "failed",
      );
      const started = Date.now();
      await app.close();
      closed = true;
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(logged("Database connections were still in use at shutdown")).toBe(true);
      // The connection is cut, as the process's exit cuts it: the query that waited on it fails.
      await proxy.cut();
      expect(await waiting).toBe("failed");
    } finally {
      await proxy.cut();
      if (!closed) await app.close();
    }
  }, 30_000);

  it("lets a stop end migrations that wait on it, by cutting the connection once the database has had its time", async () => {
    const LOCK = MIGRATION_LOCK_KEY.toString();
    const lockWaiters = async (): Promise<number> => {
      const { rows } = await direct.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      return rows[0]!.n;
    };
    // Another process is migrating: it holds the lock, on a connection of its own.
    const holder = await direct.connect();
    const stop = new AbortController();
    let run: Promise<string[]> | undefined;
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [LOCK]);
      run = runMigrations(quick, MIGRATIONS_DIR, { signal: stop.signal, graceMs: 100 });
      await vi.waitUntil(async () => (await lockWaiters()) === 1, { timeout: 5_000, interval: 20 });
      proxy.freeze();
      const started = Date.now();
      stop.abort();
      const stuck = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 10_000).unref());
      const stopped = await Promise.race([
        run.then(
          () => "finished",
          (err: unknown) => err,
        ),
        stuck,
      ]);
      expect(stopped).toBeInstanceOf(MigrationsStopped);
      expect(stopped).toMatchObject({ pending: [], phase: "waiting for another process to finish migrating" });
      // The grace, then the two seconds the database has to end the session before the connection is cut.
      expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
    } finally {
      // The database never heard of the stop, and its session waits on: ending the connection ends it.
      await proxy.cut();
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await run?.catch(() => undefined);
    }
  }, 30_000);
});
