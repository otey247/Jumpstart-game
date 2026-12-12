// The server while its database is out of reach, behind a proxy the test cuts: requests answer 503 instead of failing,
// realtime documents keep syncing, a document whose store failed is stored once the database is back even while
// devices keep it open, a device that cannot be signed in is told to try again and the outage is logged once, and a
// shutdown during the outage waits for its stores until its deadline instead of failing.

import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { docName, hasEntry, writeEntry } from "@gt/model";
import { createPool, type Db } from "../../src/db/pool.ts";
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
