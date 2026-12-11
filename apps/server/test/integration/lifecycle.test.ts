import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.ts";
import { runMigrations } from "../../src/db/migrate.ts";
import type { Db } from "../../src/db/pool.ts";
import { MIGRATIONS_DIR } from "../../src/paths.ts";
import { RecordingBridge, resetDatabase, testConfig, testPool } from "./helpers.ts";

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
        "001_init,002_workshop_session,003_document_version",
      ]);
      const { rows } = await db.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
      expect(rows).toEqual([
        { version: "001_init" },
        { version: "002_workshop_session" },
        { version: "003_document_version" },
      ]);
    } finally {
      await other.end();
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
});
