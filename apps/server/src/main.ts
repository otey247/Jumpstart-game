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

function handleShutdown(app: FastifyInstance, retention: RetentionSchedule): void {
  let stopping = false;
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
      await retention.stop();
      // Closes realtime connections and flushes their stores, stops accepting connections, waits for requests in
      // flight, and closes the pool.
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "Shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGTERM", (signal) => void shutdown(signal));
  process.on("SIGINT", (signal) => void shutdown(signal));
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

  try {
    const applied = await runMigrations(app.ctx.db, MIGRATIONS_DIR);
    if (applied.length) app.log.info({ applied }, "Applied database migrations");
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    app.log.fatal({ err }, "The server could not start");
    await app.close().catch(() => undefined);
    process.exit(1);
  }

  const retention = scheduleRetention({ db: app.ctx.db, bridge: app.ctx.bridge, log: app.log });
  handleShutdown(app, retention);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
