// What the server does when it is told to stop: SIGTERM from the platform, or SIGINT from a terminal.
import type { FastifyBaseLogger } from "fastify";
import { MigrationsStopped, type MigrationStop } from "./db/migrate.ts";
import type { RetentionSchedule } from "./jobs/retention.ts";

/** The platform stops a container this long after SIGTERM; finish well inside it. */
export const SHUTDOWN_DEADLINE_MS = 25_000;

/** How long a stop lets migrations in progress finish before it ends them, well inside the deadline. */
export const MIGRATION_STOP_GRACE_MS = 20_000;

/** The part of the process a stop uses: where the signals arrive, and how it ends. */
export interface StopHost {
  on(signal: "SIGTERM" | "SIGINT", listener: (signal: NodeJS.Signals) => void): unknown;
  exit(code: number): void;
}

/** The part of the server a stop uses. */
export interface StoppableApp {
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  stopServing(): void;
  close(): Promise<unknown>;
}

/**
 * Registers SIGTERM and SIGINT before the database is migrated, so a stop that arrives while the server is still
 * starting lets the migrations in progress finish, for up to MIGRATION_STOP_GRACE_MS, and exits without listening
 * instead of waiting out the platform's grace period. The migrations and the retention job are attached as they start.
 */
export function handleShutdown(
  app: StoppableApp,
  host: StopHost = process,
): {
  readonly stopping: () => boolean;
  readonly migrationStop: MigrationStop;
  migrating(run: Promise<unknown>): void;
  attach(job: RetentionSchedule): void;
} {
  let stopping = false;
  let migrations: Promise<unknown> | null = null;
  let retention: RetentionSchedule | null = null;
  const stop = new AbortController();
  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, "Shutting down");
    const deadline = setTimeout(() => {
      app.log.error("Shutdown did not finish in time; exiting");
      host.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    // The platform's readiness probe fails from here on, so the ingress sends this replica nothing new.
    app.stopServing();
    stop.abort();
    try {
      // Migrations in progress finish, or end and roll back once their grace is over, while the pool is still open.
      await migrations?.catch((err: unknown) => {
        if (err instanceof MigrationsStopped) {
          app.log.warn(
            { pending: err.pending, phase: err.phase, ms: err.ms },
            "Migrations stopped before they finished; they rolled back",
          );
        } else {
          app.log.warn({ err }, "Migrations failed while the server was stopping");
        }
      });
      // A retention run in progress stops before its next deletion; the stop does not wait long for it.
      await retention?.stop();
      // Closes realtime connections and flushes their stores, stops accepting connections, waits for requests in
      // flight, and closes the pool.
      await app.close();
      host.exit(0);
    } catch (err) {
      app.log.error({ err }, "Shutdown failed");
      host.exit(1);
    }
  };
  host.on("SIGTERM", (signal) => void shutdown(signal));
  host.on("SIGINT", (signal) => void shutdown(signal));
  return {
    stopping: () => stopping,
    migrationStop: { signal: stop.signal, graceMs: MIGRATION_STOP_GRACE_MS },
    migrating(run) {
      migrations = run;
    },
    attach(job) {
      retention = job;
    },
  };
}
