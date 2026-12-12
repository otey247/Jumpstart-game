// The server process: `node apps/server/dist/server.js` in production, `tsx watch src/main.ts` in development.
// Loads and checks the configuration, migrates the database, serves HTTP, runs the retention job, and shuts down
// cleanly on SIGTERM or SIGINT.
import { buildApp } from "./app.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { runMigrations } from "./db/migrate.ts";
import { loadDotEnv } from "./env.ts";
import { scheduleRetention } from "./jobs/retention.ts";
import { MIGRATIONS_DIR } from "./paths.ts";
import { handleShutdown } from "./shutdown.ts";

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
    const run = runMigrations(app.ctx.db, MIGRATIONS_DIR, shutdown.migrationStop);
    shutdown.migrating(run);
    const applied = await run;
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
