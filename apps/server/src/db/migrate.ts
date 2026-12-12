import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "./pool.ts";

export interface Migration {
  /** The file name without .sql, such as 001_init. Recorded in schema_migrations. */
  version: string;
  file: string;
}

const MIGRATION_FILE = /^(\d{3,}_[a-z0-9_]+)\.sql$/;

// Any fixed 64-bit number works; this one is only used for migrations. Every process that migrates takes the same
// lock, so two replicas starting together apply each migration once.
export const MIGRATION_LOCK_KEY = 7_204_416_939_154_011n;

export class MigrationError extends Error {
  constructor(
    readonly file: string,
    cause: unknown,
  ) {
    super(`Migration ${file} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "MigrationError";
  }
}

/** The process stopped before the migrations finished: what they had done rolled back. */
export class MigrationsStopped extends Error {
  constructor() {
    super("The process stopped before the migrations finished; they rolled back.");
    this.name = "MigrationsStopped";
  }
}

/** A stop that may arrive while migrations run. */
export interface MigrationStop {
  /** Aborts when the process is asked to stop. */
  signal: AbortSignal;
  /** How long after that migrations still in progress may finish. */
  graceMs: number;
}

/** The migrations in a directory, in the order they apply. */
export function listMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .map((file) => ({ file, match: MIGRATION_FILE.exec(file) }))
    .filter((entry): entry is { file: string; match: RegExpExecArray } => entry.match !== null)
    .map(({ file, match }) => ({ version: match[1]!, file }))
    .sort((a, b) => a.version.localeCompare(b.version, "en"));
}

async function ensureMigrationsTable(db: Queryable): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

/** Versions recorded as applied, or an empty set before the first migration. */
export async function appliedVersions(db: Queryable): Promise<Set<string>> {
  const exists = await db.query<{ present: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS present");
  if (!exists.rows[0]?.present) return new Set();
  const result = await db.query<{ version: string }>("SELECT version FROM schema_migrations");
  return new Set(result.rows.map((row) => row.version));
}

/** Versions on disk that the database has not applied yet. */
export async function pendingVersions(db: Queryable, migrations: readonly Migration[]): Promise<string[]> {
  const applied = await appliedVersions(db);
  return migrations.filter((m) => !applied.has(m.version)).map((m) => m.version);
}

/**
 * Applies pending migrations in order under an advisory lock. All pending migrations run in one transaction: if any
 * fails, the database stays at the version the running code already works with.
 *
 * Once `stop` fires, migrations still in progress get its grace to finish. Then their session ends in the database:
 * a wait for the lock ends, a migration running rolls back with its transaction, and either lets go of its locks at
 * once, where a process that simply exited would leave the session running on in the database. This rejects with
 * `MigrationsStopped`.
 */
export async function runMigrations(db: Pool, dir: string, stop?: MigrationStop): Promise<string[]> {
  const migrations = listMigrations(dir);
  const client = await db.connect();
  // A session ended on a stop reports its lost connection here as well as to the query that was running.
  client.on("error", () => undefined);
  let ending: StopTimer | null = null;
  try {
    if (stop) ending = await endOnStop(db, client, stop);
    // The pool's statement timeout is sized for requests. A migration can take longer, and so can waiting for another
    // process to finish migrating, so the timeout is lifted on this connection, which is closed afterwards.
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY.toString()]);
    try {
      await ensureMigrationsTable(client);
      const applied = await appliedVersions(client);
      const pending = migrations.filter((m) => !applied.has(m.version));
      if (pending.length === 0) return [];
      await client.query("BEGIN");
      let current = pending[0]!;
      try {
        for (const migration of pending) {
          current = migration;
          const sql = await readFile(join(dir, migration.file), "utf8");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw new MigrationError(current.file, err);
      }
      return pending.map((m) => m.version);
    } finally {
      // Closing the connection below releases the lock too; unlocking first just releases it sooner.
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY.toString()]).catch(() => undefined);
    }
  } catch (err) {
    if (ending?.ended()) throw new MigrationsStopped();
    throw err;
  } finally {
    ending?.cancel();
    // Discarded rather than returned to the pool, so neither the lifted timeout nor the lock can leak into requests.
    client.release(true);
  }
}

interface StopTimer {
  /** Whether the session was ended. */
  ended(): boolean;
  cancel(): void;
}

/** Ends the migration session in the database once `stop` has fired and its grace is over. */
async function endOnStop(db: Pool, client: PoolClient, stop: MigrationStop): Promise<StopTimer> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const pid = rows[0]!.pid;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const end = () => {
    timer = setTimeout(() => {
      ended = true;
      db.query("SELECT pg_terminate_backend($1)", [pid]).catch(() => undefined);
    }, stop.graceMs);
  };
  if (stop.signal.aborted) end();
  else stop.signal.addEventListener("abort", end, { once: true });
  return {
    ended: () => ended,
    cancel() {
      clearTimeout(timer);
      stop.signal.removeEventListener("abort", end);
    },
  };
}
