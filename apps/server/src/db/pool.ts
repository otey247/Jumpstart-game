import pg from "pg";
import type { Pool, PoolClient } from "pg";
import type { Config } from "../config.ts";

export type Db = Pool;
/** Anything that runs a query: the pool, or a client inside a transaction. */
export type Queryable = Pool | PoolClient;

const DATE_OID = 1082;

// A DATE is a calendar day, not an instant. pg would turn it into a Date at local midnight, which shifts the day in
// some time zones; keep the YYYY-MM-DD text instead. Scoped to this pool rather than set globally.
const types = new pg.TypeOverrides();
types.setTypeParser(DATE_OID, (value: string) => value);

export interface PoolLogger {
  error(obj: object, msg: string): void;
}

export function createPool(config: Pick<Config, "databaseUrl" | "databaseSsl">, log?: PoolLogger): Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    ssl: config.databaseSsl ? { rejectUnauthorized: true } : false,
    types,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    application_name: "ground-truth-live",
  });
  // An idle client can lose its connection (database restart, network blip). Without a listener that would crash
  // the process; the pool replaces the client on next use.
  pool.on("error", (err) => log?.error({ err }, "Database connection error on an idle client"));
  return pool;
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

const pgCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null && "code" in err && typeof err.code === "string" ? err.code : undefined;

export const isUniqueViolation = (err: unknown): boolean => pgCode(err) === "23505";
