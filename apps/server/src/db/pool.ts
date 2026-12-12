import pg from "pg";
import type { Client, Pool, PoolClient } from "pg";
import type { Config } from "../config.ts";

export type Db = Pool;
/** Anything that runs a query: the pool, a client inside a transaction, or a connection of its own. */
export type Queryable = Pool | PoolClient | Client;

const DATE_OID = 1082;

// A DATE is a calendar day, not an instant. pg would turn it into a Date at local midnight, which shifts the day in
// some time zones; keep the YYYY-MM-DD text instead. Scoped to this pool rather than set globally.
const types = new pg.TypeOverrides();
types.setTypeParser(DATE_OID, (value: string) => value);

export interface PoolLogger {
  error(obj: object, msg: string): void;
}

/** The database ends a statement that runs longer than this. */
export const STATEMENT_TIMEOUT_MS = 15_000;

/**
 * The client gives up on a query that has had no answer for this long, and its connection is discarded. The database
 * enforces the statement timeout, so it cannot end a query on a connection that went silent: a network path that
 * drops packets, or a failover after which the old address never answers. The kernel gives up on such a connection
 * only after minutes; until then everything that drew it from the pool would wait. Above the statement timeout, so
 * the database's own answer comes first whenever the connection works.
 */
export const QUERY_TIMEOUT_MS = 17_000;

/** node-postgres's error for a query that had no answer within the query timeout. */
const QUERY_TIMED_OUT = "Query read timeout";

/** Whether a query ended because its connection gave no answer in time (QUERY_TIMEOUT_MS). */
export const isQueryTimeout = (err: unknown): boolean => err instanceof Error && err.message === QUERY_TIMED_OUT;

export interface PoolSettings {
  /** Replaces QUERY_TIMEOUT_MS, for tests. */
  queryTimeoutMs?: number;
}

export function createPool(
  config: Pick<Config, "databaseUrl" | "databaseSsl">,
  log?: PoolLogger,
  settings: PoolSettings = {},
): Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    ssl: config.databaseSsl ? { rejectUnauthorized: true } : false,
    types,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: settings.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
    application_name: "ground-truth-live",
  });
  // An idle client can lose its connection (database restart, network blip). Without a listener that would crash
  // the process; the pool replaces the client on next use.
  pool.on("error", (err) => log?.error({ err }, "Database connection error on an idle client"));
  return pool;
}

/**
 * A connection of its own with the pool's settings and no query timeout, for work that may rightly wait longer than
 * any request: migrations, and waiting for another process to finish migrating. The caller ends it.
 */
export function unboundedClient(db: Pool): Client {
  // The pool keeps a password given on its own out of its enumerable options.
  return new pg.Client({ ...db.options, password: db.options.password, query_timeout: undefined });
}

/** Runs `fn` inside a transaction on one client, committing on success and rolling back on any error. */
export async function withTransaction<T>(db: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (isQueryTimeout(err)) {
      // The connection gave no answer: a ROLLBACK would wait behind the query that never came back, as long again.
      // Discarding the connection ends the transaction in the database, if the database still has it.
      broken = err as Error;
      throw err;
    }
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // The connection is likely gone: discard it instead of returning it to the pool. The original error is the one
      // that matters to the caller.
      broken = rollbackError instanceof Error ? rollbackError : new Error("The transaction could not be rolled back");
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Ends the pool, waiting at most `timeoutMs`: a connection that went silent while a query ran on it would otherwise
 * hold the close until that query's timeout. Returns whether the pool ended in time; what is left ends with the
 * process.
 */
export async function endPool(db: Pool, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([db.end().then(() => true as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const pgCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : undefined;

export const isUniqueViolation = (err: unknown): boolean => pgCode(err) === "23505";
