// The server process: `node apps/server/dist/server.js` in production, `tsx watch src/main.ts` in development.
// Loads and checks the configuration, migrates the database, serves HTTP, runs the retention job, and shuts down
// cleanly on SIGTERM or SIGINT.
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { runMigrations } from "./db/migrate.ts";
import { loadDotEnv } from "./env.ts";
import { scheduleRetention, type RetentionSchedule } from "./jobs/retention.ts";
import { MIGRATIONS_DIR } from "./paths.ts";

/** The platform stops a container this long after SIGTERM; finish well inside it. */
const SHUTDOWN_DEADLINE_MS = 25_000;

function readConfig(): Config {
  loadDotEnv();
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

/**
 * Registers SIGTERM and SIGINT before the database is migrated, so a stop that arrives while the server is still
 * starting ends the process at once instead of waiting out the platform's grace period. The retention job is attached
 * once it runs.
 */
function handleShutdown(app: FastifyInstance): {
  readonly stopping: () => boolean;
  attach(job: RetentionSchedule): void;
} {
  let stopping = false;
  let retention: RetentionSchedule | null = null;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, "Shutting down");
    const deadline = setTimeout(() => {
      app.log.error("Shutdown did not finish in time; exiting");
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    try {
      await retention?.stop();
      // Closes realtime connections and flushes their stores, stops accepting connections, waits for requests in
      // flight, and closes the pool. A migration still running holds its client until it finishes.
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "Shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGTERM", (signal) => void shutdown(signal));
  process.on("SIGINT", (signal) => void shutdown(signal));
  return {
    stopping: () => stopping,
    attach(job) {
      retention = job;
    },
  };
}

async function main(): Promise<void> {
  const config = readConfig();
  const app = await buildApp(config);
  process.on("uncaughtException", (err) => {
    app.log.fatal({ err }, "Uncaught exception");
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    app.log.fatal({ err }, "Unhandled promise rejection");
    process.exit(1);
  });

  const shutdown = handleShutdown(app);

  try {
    const applied = await runMigrations(app.ctx.db, MIGRATIONS_DIR);
    if (applied.length) app.log.info({ applied }, "Applied database migrations");
    // A stop during startup is already closing the app and exits the process when it is done.
    if (shutdown.stopping()) return;
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    if (shutdown.stopping()) return;
    app.log.fatal({ err }, "The server could not start");
    await app.close().catch(() => undefined);
    process.exit(1);
  }
  if (shutdown.stopping()) return;

  shutdown.attach(scheduleRetention({ db: app.ctx.db, bridge: app.ctx.bridge, log: app.log }));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
