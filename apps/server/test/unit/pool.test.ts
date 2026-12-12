// The pool's client-side bounds (apps/server/src/db/pool.ts): a connection that gives no answer is discarded without
// another wait on it, and closing the pool never waits on one.

import type { Pool, PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endClient } from "../../src/db/migrate.ts";
import {
  createPool,
  endPool,
  isQueryTimeout,
  QUERY_TIMEOUT_MS,
  STATEMENT_TIMEOUT_MS,
  unboundedClient,
  withTransaction,
} from "../../src/db/pool.ts";
import { isDatabaseUnreachable } from "../../src/http/errors.ts";

/** node-postgres's error for a query that had no answer within the query timeout. */
const readTimeout = () => new Error("Query read timeout");

/** A pool with one client that records its queries and how it was released. */
function fakePool(answer: (text: string) => Promise<unknown>) {
  const queries: string[] = [];
  const released: Array<Error | boolean | undefined> = [];
  const client = {
    query: (text: string) => {
      queries.push(text);
      return answer(text);
    },
    release: (err?: Error | boolean) => void released.push(err),
  } as unknown as PoolClient;
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  return { pool, queries, released };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the query timeout", () => {
  it("is above the statement timeout, so the database's own answer comes first on a working connection", () => {
    expect(QUERY_TIMEOUT_MS).toBeGreaterThan(STATEMENT_TIMEOUT_MS);
    // And leaves a stop room to end what waited on a silent connection, inside its 20 seconds for requests.
    expect(QUERY_TIMEOUT_MS).toBeLessThan(20_000);
  });

  it("bounds every query of the request and job pool unless a test shortens it, and none of a migration's", async () => {
    // Nothing connects until a query is asked, so no database is needed to read what each connection would get.
    const config = { databaseUrl: "postgres://gt:gt@127.0.0.1:1/none", databaseSsl: false };
    const pool = createPool(config);
    const quick = createPool(config, undefined, { queryTimeoutMs: 50 });
    try {
      expect(pool.options.query_timeout).toBe(QUERY_TIMEOUT_MS);
      expect(pool.options.statement_timeout).toBe(STATEMENT_TIMEOUT_MS);
      expect(quick.options.query_timeout).toBe(50);
      const own = unboundedClient(pool) as unknown as { connectionParameters: { query_timeout?: number } };
      expect(own.connectionParameters.query_timeout).toBeFalsy();
    } finally {
      await pool.end();
      await quick.end();
    }
  });

  it("is told apart from other errors, and answered like a database out of reach", () => {
    expect(isQueryTimeout(readTimeout())).toBe(true);
    expect(isQueryTimeout(new Error("canceling statement due to statement timeout"))).toBe(false);
    expect(isQueryTimeout("Query read timeout")).toBe(false);
    expect(isDatabaseUnreachable(readTimeout())).toBe(true);
  });
});

describe("withTransaction", () => {
  it("discards a connection that gave no answer, without a rollback that would wait on it as long again", async () => {
    const timedOut = readTimeout();
    const { pool, queries, released } = fakePool((text) =>
      text === "BEGIN" ? Promise.resolve({ rows: [] }) : Promise.reject(timedOut),
    );
    await expect(withTransaction(pool, (tx) => tx.query("SELECT 1"))).rejects.toBe(timedOut);
    expect(queries).toEqual(["BEGIN", "SELECT 1"]);
    expect(released).toEqual([timedOut]);
  });

  it("discards it when the commit gets no answer", async () => {
    const timedOut = readTimeout();
    const { pool, queries, released } = fakePool((text) =>
      text === "COMMIT" ? Promise.reject(timedOut) : Promise.resolve({ rows: [] }),
    );
    await expect(withTransaction(pool, async () => "done")).rejects.toBe(timedOut);
    expect(queries).toEqual(["BEGIN", "COMMIT"]);
    expect(released).toEqual([timedOut]);
  });

  it("rolls back on any other error and keeps the connection", async () => {
    const failed = new Error("duplicate key value violates unique constraint");
    const { pool, queries, released } = fakePool(() => Promise.resolve({ rows: [] }));
    await expect(
      withTransaction(pool, () => {
        throw failed;
      }),
    ).rejects.toBe(failed);
    expect(queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(released).toEqual([undefined]);
  });

  it("discards a connection whose rollback fails", async () => {
    const failed = new Error("the request failed");
    const { pool, released } = fakePool((text) =>
      text === "ROLLBACK" ? Promise.reject(new Error("Connection terminated")) : Promise.resolve({ rows: [] }),
    );
    await expect(
      withTransaction(pool, () => {
        throw failed;
      }),
    ).rejects.toBe(failed);
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
  });
});

describe("endPool", () => {
  it("gives up on a pool that does not end in time", async () => {
    vi.useFakeTimers();
    const pool = { end: () => new Promise<void>(() => undefined) } as unknown as Pool;
    let ended: boolean | null = null;
    const ending = endPool(pool, 2_000).then((result) => (ended = result));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(ended).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    await ending;
    expect(ended).toBe(false);
  });

  it("says when the pool ended", async () => {
    const pool = { end: () => Promise.resolve() } as unknown as Pool;
    expect(await endPool(pool, 2_000)).toBe(true);
  });
});

describe("the migration connection", () => {
  it("is let go of when the database gives its goodbye no answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A connection that went silent after its last query: the goodbye is sent, and nothing ever comes back.
    const silent = { end: () => new Promise<void>(() => undefined) };
    let closed = false;
    const closing = endClient(silent).then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await closing;
    expect(closed).toBe(true);
  });

  it("closes at once when the database answers, and when the connection had already failed", async () => {
    await expect(endClient({ end: () => Promise.resolve() })).resolves.toBeUndefined();
    await expect(endClient({ end: () => Promise.reject(new Error("Connection terminated")) })).resolves.toBeUndefined();
  });
});
