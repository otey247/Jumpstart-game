// A smoke test of the production bundle: it starts, reports itself live and ready, refuses a realtime connection from
// another origin and accepts one from its own, and stops cleanly and at once on SIGTERM, even with a connection open
// that never sent a request. A SIGTERM while it migrates lets the migration finish, then ends it without listening;
// one whose migration still waits for another process once the grace is over ends the migration's database session.
//
//   node --import tsx load/smoke.ts [--no-build] [--port 18392] [--database postgres://...]
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import WebSocket from "ws";
import { buildServer } from "./build-server.ts";
import { sleep, until } from "./lib.ts";
import { resetDatabase, ServerProcess } from "./server.ts";

/** A connection that never sends a request, as a browser's speculative preconnect does. */
function silentConnection(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => {
      // The server ends it when it stops.
      socket.off("error", reject).on("error", () => undefined);
      resolve(socket);
    });
  });
}

/** Opens a realtime socket with an Origin header and reports how the server answered the upgrade. */
function upgrade(url: string, origin: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { origin });
    ws.once("open", () => {
      ws.close();
      resolve("open");
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(String(res.statusCode));
      ws.terminate();
    });
    ws.once("error", (err) => resolve(`error: ${err.message}`));
  });
}

/** How long a stop lets migrations in progress finish (MIGRATION_STOP_GRACE_MS in apps/server/src/main.ts). */
const MIGRATION_GRACE_MS = 20_000;
/** The server's own deadline for a stop (SHUTDOWN_DEADLINE_MS in apps/server/src/main.ts), after which it exits 1. */
const SHUTDOWN_DEADLINE_MS = 25_000;

/**
 * Starts a second server on the migrated database while another connection holds `schema_migrations`, so its
 * migration step is still waiting when SIGTERM arrives. The stop has to wait for the migration, then end the process
 * with code 0 before it listens. With `pastGrace`, the other connection holds on until the process has gone: once the
 * grace is over, the stop has to end the migration's session in the database while it can still reach it, so no
 * session is left there waiting to migrate after the process, and exit with code 0 before its deadline.
 */
async function stopWhileMigrating(
  options: ServerProcess["options"],
  databaseUrl: string,
  pastGrace = false,
): Promise<[string, boolean, string]> {
  const name = pastGrace
    ? "SIGTERM while migrations wait past their grace ends their session, then exits 0 without listening"
    : "SIGTERM while migrating lets the migration finish, then exits 0 without listening";
  const migrating = new ServerProcess(options);
  const holder = new pg.Client({ connectionString: databaseUrl });
  // A transaction sees pg_stat_activity as it was at its first look, so the holder cannot watch for the wait itself.
  const watcher = new pg.Client({ connectionString: databaseUrl });
  await holder.connect();
  await watcher.connect();
  const waitingSessions = async (): Promise<number> => {
    const { rows } = await watcher.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    return rows[0]!.waiting;
  };
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
    migrating.launch();
    await until(
      async () => {
        if (!migrating.running) throw new Error("The migrating server exited before the stop");
        return (await waitingSessions()) > 0;
      },
      30_000,
      "the migration to wait for schema_migrations",
    );
    const stopping = migrating.stop("SIGTERM");
    // Proving that something does not happen: the process is still there a second after the stop.
    await sleep(1_000);
    const waited = migrating.running;
    if (!pastGrace) await holder.query("ROLLBACK");
    const stopped = await stopping;
    const left = pastGrace ? await waitingSessions() : 0;
    if (pastGrace) await holder.query("ROLLBACK");
    const warnings = Object.keys(migrating.log.warnings).filter((msg) => !msg.includes("No web app build found"));
    const inTime = !pastGrace || (stopped.ms >= MIGRATION_GRACE_MS - 500 && stopped.ms < SHUTDOWN_DEADLINE_MS);
    return [
      name,
      waited && inTime && left === 0 && stopped.code === 0 && migrating.log.listening === 0 && warnings.length === 0,
      `${waited ? "waited for" : "did not wait for"} the migration; exit ${stopped.code} ${stopped.ms} ms after the ` +
        `stop; ${pastGrace ? `${left} sessions left waiting; ` : ""}listened ${migrating.log.listening} times; ` +
        `warnings: ${warnings.join("; ") || "none"}`,
    ];
  } finally {
    await holder.end().catch(() => undefined);
    await watcher.end().catch(() => undefined);
    if (migrating.running) await migrating.stop("SIGKILL");
  }
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "18392" },
      database: { type: "string", default: process.env.LOAD_DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_load" },
      scratch: { type: "string", default: join(tmpdir(), "gt-smoke") },
      "no-build": { type: "boolean", default: false },
    },
  });
  if (!values["no-build"]) await buildServer();
  await resetDatabase(values.database);
  const server = new ServerProcess({
    port: Number(values.port),
    databaseUrl: values.database,
    cwd: values.scratch,
    secret: randomBytes(32).toString("base64"),
  });
  const results: Array<[string, boolean, string]> = [];
  const check = (name: string, pass: boolean, detail: string) => results.push([name, pass, detail]);
  let silent: Socket | undefined;
  try {
    const started = Date.now();
    await server.start();
    check("starts and migrates an empty database", true, `ready in ${Date.now() - started} ms`);
    const health = await fetch(`${server.base}/healthz`);
    check("/healthz answers 200", health.status === 200, `answered ${health.status}`);
    const ready = await fetch(`${server.base}/readyz`);
    const body = (await ready.json()) as { checks?: unknown };
    check("/readyz answers 200", ready.status === 200, `answered ${ready.status} ${JSON.stringify(body.checks)}`);
    const collab = `${server.base.replace(/^http/, "ws")}/collab`;
    const foreign = await upgrade(collab, "https://elsewhere.example");
    check("/collab refuses another origin", foreign === "403", `upgrade answered ${foreign}`);
    const own = await upgrade(collab, server.origin);
    check("/collab accepts the app's origin", own === "open", `upgrade answered ${own}`);
    // Nothing realtime is pending, so nothing should hold the stop: not even a connection that sends nothing.
    silent = await silentConnection(Number(values.port));
    const stopped = await server.stop("SIGTERM");
    check(
      "SIGTERM stops it cleanly within 2 seconds, with a silent connection open",
      stopped.code === 0 && stopped.ms < 2_000,
      `exit ${stopped.code} in ${stopped.ms} ms`,
    );
    check(...(await stopWhileMigrating(server.options, values.database)));
    check(...(await stopWhileMigrating(server.options, values.database, true)));
  } finally {
    silent?.destroy();
    if (server.running) await server.stop("SIGKILL");
  }
  const warnings = Object.entries(server.log.warnings).filter(([msg]) => !msg.includes("No web app build found"));
  check("logs no warning or error", warnings.length === 0, warnings.map(([m, n]) => `${m} ${n}`).join("; ") || "none");
  for (const [name, pass, detail] of results) process.stdout.write(`${pass ? "pass" : "FAIL"}  ${name}: ${detail}\n`);
  return results.every(([, pass]) => pass);
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
