import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client, Pool } from "pg";
import { unboundedClient, type Queryable } from "./pool.ts";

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

/** What migrations were doing when a stop ended them. */
export type MigrationPhase = "starting" | "waiting for another process to finish migrating" | "running";

/** The process stopped before the migrations finished: what they had done rolled back. */
export class MigrationsStopped extends Error {
  constructor(
    /** The versions still to apply, as last read; null when the stop came before they were read. */
    readonly pending: readonly string[] | null,
    readonly phase: MigrationPhase,
    /** How long the migrations had run or waited. */
    readonly ms: number,
  ) {
    super("The process stopped before the migrations finished; they rolled back.");
    this.name = "MigrationsStopped";
  }
}

/** How long a stop waits for the database to end the migration session before it cuts the connection itself. */
const STOP_CUT_MS = 2_000;

/** How long the migration connection may take to close once the work is done. */
const CLIENT_END_MS = 2_000;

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
 * They run on a connection of their own, without the pool's query timeout: a migration, or waiting for another
 * process to finish migrating, may rightly take longer than any request.
 *
 * Once `stop` fires, migrations still in progress get its grace to finish. Then their session ends in the database:
 * a wait for the lock ends, a migration running rolls back with its transaction, and either lets go of its locks at
 * once, where a process that simply exited would leave the session running on in the database. This rejects with
 * `MigrationsStopped`, which says what was still to apply.
 */
export async function runMigrations(db: Pool, dir: string, stop?: MigrationStop): Promise<string[]> {
  const migrations = listMigrations(dir);
  const startedAt = Date.now();
  let pending: Migration[] | null = null;
  let phase: MigrationPhase = "starting";
  const client = unboundedClient(db);
  // A session ended on a stop reports its lost connection here as well as to the query that was running.
  client.on("error", () => undefined);
  let ending: StopTimer | null = null;
  try {
    await client.connect();
    if (stop) ending = await endOnStop(db, client, stop);
    // The pool's statement timeout is sized for requests. A migration can take longer, and so can waiting for another
    // process to finish migrating, so the timeout is lifted on this connection, which is closed afterwards.
    await client.query("SET statement_timeout = 0");
    // Read before the wait for the lock as well as under it, so a stop during the wait can say what was left.
    const before = await appliedVersions(client);
    pending = migrations.filter((m) => !before.has(m.version));
    phase = "waiting for another process to finish migrating";
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY.toString()]);
    phase = "running";
    try {
      await ensureMigrationsTable(client);
      const applied = await appliedVersions(client);
      pending = migrations.filter((m) => !applied.has(m.version));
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
    if (ending?.ended()) {
      throw new MigrationsStopped(pending?.map((m) => m.version) ?? null, phase, Date.now() - startedAt);
    }
    throw err;
  } finally {
    ending?.cancel();
    // Closed rather than kept, so neither the lifted timeout nor the lock can leak into requests.
    await endClient(client);
  }
}

/** Closes the migration connection, without waiting long for a database that no longer answers. */
export async function endClient(client: Pick<Client, "end">): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CLIENT_END_MS);
    timer.unref();
  });
  try {
    await Promise.race([client.end().catch(() => undefined), waited]);
  } finally {
    clearTimeout(timer);
  }
}

interface StopTimer {
  /** Whether the session was ended. */
  ended(): boolean;
  cancel(): void;
}

/**
 * Ends the migration session in the database once `stop` has fired and its grace is over. A database that no longer
 * answers cannot end it: the connection is then cut from this side, so the stop goes on, and the database rolls the
 * session back when it notices.
 */
async function endOnStop(db: Pool, client: Client, stop: MigrationStop): Promise<StopTimer> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const pid = rows[0]!.pid;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const end = () => {
    timer = setTimeout(() => {
      ended = true;
      db.query("SELECT pg_terminate_backend($1)", [pid]).catch(() => undefined);
      timer = setTimeout(() => void client.end().catch(() => undefined), STOP_CUT_MS);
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
