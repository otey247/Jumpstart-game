// `npm run migrate -w @gt/server` (or `npm run db:migrate` at the root): applies pending migrations and exits.
// Only DATABASE_URL and DATABASE_SSL are read, so it runs without the application secrets.
import { ConfigError, loadDatabaseConfig } from "../config.ts";
import { loadDotEnv } from "../env.ts";
import { MIGRATIONS_DIR } from "../paths.ts";
import { runMigrations } from "./migrate.ts";
import { createPool } from "./pool.ts";

async function main(): Promise<void> {
  loadDotEnv();
  const pool = createPool(loadDatabaseConfig(process.env));
  try {
    const applied = await runMigrations(pool, MIGRATIONS_DIR);
    process.stdout.write(
      applied.length
        ? `Applied ${applied.length} migration(s): ${applied.join(", ")}\n`
        : "The database is up to date.\n",
    );
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof ConfigError || err instanceof Error ? err.message : err);
  process.exit(1);
});
