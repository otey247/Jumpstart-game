// A smoke test of the production bundle: it starts, reports itself live and ready, refuses a realtime connection from
// another origin and accepts one from its own, and stops cleanly and at once on SIGTERM, even with a connection open
// that never sent a request. A SIGTERM while it migrates lets the migration finish, then ends it without listening;
// one whose migration still waits for another process once the grace is over ends the migration's database session
// and says in its log what was left to apply. Database connections that go silent fail what drew them within the
// query timeout, readiness answers and recovers, the probe the platform takes traffic by keeps answering, and a
// stop still closes devices with 1012 and exits 0.
//
//   node --import tsx load/smoke.ts [--no-build] [--port 18392] [--database postgres://...]
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import WebSocket from "ws";
import { buildServer, REPO_ROOT } from "./build-server.ts";
import { sleep, until } from "./lib.ts";
import { TcpProxy } from "./proxy.ts";
import { ApiClient } from "./seed.ts";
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

/** How long a stop lets migrations in progress finish (MIGRATION_STOP_GRACE_MS in apps/server/src/shutdown.ts). */
const MIGRATION_GRACE_MS = 20_000;
/** The server's own deadline for a stop (SHUTDOWN_DEADLINE_MS in apps/server/src/shutdown.ts), after which it exits 1. */
const SHUTDOWN_DEADLINE_MS = 25_000;

/** The advisory lock every process that migrates takes (MIGRATION_LOCK_KEY in apps/server/src/db/migrate.ts). */
const MIGRATION_LOCK_KEY = "7204416939154011";
const MIGRATIONS_STOPPED = "Migrations stopped before they finished; they rolled back";

/** The versions this build migrates to, as apps/server/src/db/migrate.ts lists them. */
function migrationVersions(): string[] {
  return readdirSync(join(REPO_ROOT, "apps/server/migrations"))
    .filter((file) => /^\d{3,}_[a-z0-9_]+\.sql$/.test(file))
    .map((file) => file.slice(0, -".sql".length))
    .sort();
}

/**
 * Starts a second server while its migration step cannot go on, so it is still waiting when SIGTERM arrives. The
 * stop has to wait for the migration, then end the process with code 0 before it listens.
 *
 * Within the grace, another connection holds `schema_migrations` of the migrated database and lets go a second
 * after the stop: the migration finishes, and nothing is logged about it.
 *
 * With `pastGrace`, the database is empty and another connection holds the lock every migrating process takes, as a
 * process that is migrating does, until the server has gone. Once the grace is over, the stop has to end the
 * migration's session in the database while it can still reach it, so no session is left there waiting to migrate
 * after the process; say in its log what was left to apply; and exit with code 0 before its deadline, with nothing
 * applied.
 */
async function stopWhileMigrating(
  options: ServerProcess["options"],
  databaseUrl: string,
  pastGrace = false,
): Promise<[string, boolean, string]> {
  const name = pastGrace
    ? "SIGTERM while migrations wait past their grace ends their session, logs what was left, then exits 0 without listening"
    : "SIGTERM while migrating lets the migration finish, then exits 0 without listening";
  if (pastGrace) await resetDatabase(databaseUrl);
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
    if (pastGrace) {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    } else {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
    }
    migrating.launch();
    await until(
      async () => {
        if (!migrating.running) throw new Error("The migrating server exited before the stop");
        return (await waitingSessions()) > 0;
      },
      30_000,
      "the migration to wait",
    );
    const stopping = migrating.stop("SIGTERM");
    // Proving that something does not happen: the process is still there a second after the stop.
    await sleep(1_000);
    const waited = migrating.running;
    if (!pastGrace) await holder.query("ROLLBACK");
    const stopped = await stopping;
    const left = pastGrace ? await waitingSessions() : 0;
    let applied = "";
    if (pastGrace) {
      const { rows } = await watcher.query<{ present: boolean }>(
        "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
      );
      applied = rows[0]!.present ? "the schema changed; " : "nothing applied; ";
      await holder.query("SELECT pg_advisory_unlock_all()");
    }
    const warned = migrating.log.warned.filter((entry) => !String(entry.msg).includes("No web app build found"));
    const warnings = warned.map((entry) => String(entry.msg));
    // Within the grace nothing is logged about the migration. Past it, one line says what was left to apply.
    const line = warned.find((entry) => entry.msg === MIGRATIONS_STOPPED);
    const logged = pastGrace
      ? warnings.length === 1 &&
        JSON.stringify(line?.pending) === JSON.stringify(migrationVersions()) &&
        line?.phase === "waiting for another process to finish migrating" &&
        typeof line.ms === "number" &&
        line.ms >= MIGRATION_GRACE_MS - 500 &&
        applied === "nothing applied; "
      : warnings.length === 0;
    const inTime = !pastGrace || (stopped.ms >= MIGRATION_GRACE_MS - 500 && stopped.ms < SHUTDOWN_DEADLINE_MS);
    return [
      name,
      waited && inTime && left === 0 && stopped.code === 0 && migrating.log.listening === 0 && logged,
      `${waited ? "waited for" : "did not wait for"} the migration; exit ${stopped.code} ${stopped.ms} ms after the ` +
        `stop; ${pastGrace ? `${left} sessions left waiting; ${applied}` : ""}listened ${migrating.log.listening} ` +
        `times; warnings: ${warnings.join("; ") || "none"}` +
        (line ? ` (pending ${JSON.stringify(line.pending)}, ${String(line.phase)}, ${String(line.ms)} ms)` : ""),
    ];
  } finally {
    await holder.end().catch(() => undefined);
    await watcher.end().catch(() => undefined);
    if (migrating.running) await migrating.stop("SIGKILL");
  }
}

/** The pool's client-side limit for a query (QUERY_TIMEOUT_MS in apps/server/src/db/pool.ts). */
const QUERY_TIMEOUT_MS = 17_000;
/** How long one readiness check may take (READINESS_CHECK_MS in apps/server/src/routes/health.ts). */
const READINESS_CHECK_MS = 3_000;
/** How long one readiness answer serves the probes that follow (READINESS_REUSE_MS, same file). */
const READINESS_REUSE_MS = 1_000;
/** The pool closes a connection nothing has used for this long (idleTimeoutMillis in apps/server/src/db/pool.ts). */
const POOL_IDLE_MS = 30_000;

type Checked = [string, boolean, string];

/** A request's status and how long its answer took; status 0 when none came within `timeoutMs`. */
async function timed(url: string, timeoutMs: number, headers?: Record<string, string>) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    return { status: res.status, ms: Date.now() - started };
  } catch {
    return { status: 0, ms: Date.now() - started };
  }
}

/**
 * Runs the server behind a proxy to the database, and stops the proxy from passing anything on the connections the
 * server holds, without closing them, while new connections work: a network path that drops packets, or a failover
 * after which the old address never answers. The database cannot end a query it never received, and the kernel
 * gives up on such a connection only after minutes.
 */
async function silentDatabase(
  options: ServerProcess["options"],
  databaseUrl: string,
  proxyPort: number,
): Promise<Checked[]> {
  const results: Checked[] = [];
  const target = new URL(databaseUrl);
  const proxy = new TcpProxy(proxyPort, Number(target.port || 5432), target.hostname);
  const through = new URL(databaseUrl);
  through.hostname = "127.0.0.1";
  through.port = String(proxyPort);
  const server = new ServerProcess({ ...options, databaseUrl: through.toString() });
  let device: WebSocket | undefined;
  try {
    await proxy.start();
    await server.start();
    const staff = new ApiClient(server.base, server.origin);
    await staff.call("POST", "/api/auth/dev", { email: "smoke@example.com", name: "Smoke Test" });
    // Several requests at once, so the pool holds several connections.
    await Promise.all(Array.from({ length: 6 }, () => staff.call("GET", "/api/workshops")));
    device = new WebSocket(`${server.base.replace(/^http/, "ws")}/collab`, { origin: server.origin });
    device.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      device!.once("open", () => resolve());
      device!.once("error", reject);
    });
    let deviceClose = 0;
    device.once("close", (code) => (deviceClose = code));

    proxy.freeze();
    const frozenAt = Date.now();
    // An answer from before serves probes for a second (READINESS_REUSE_MS), so the probe asks until one says 503.
    const probeReady = async () => {
      let slowest = 0;
      for (;;) {
        const answer = await timed(`${server.base}/readyz`, QUERY_TIMEOUT_MS + 10_000);
        slowest = Math.max(slowest, answer.ms);
        const after = Date.now() - frozenAt;
        if (answer.status !== 200 || after > QUERY_TIMEOUT_MS) return { status: answer.status, after, slowest };
        await sleep(100);
      }
    };
    const [ready, serving, request] = await Promise.all([
      probeReady(),
      timed(`${server.base}/servingz`, 5_000),
      timed(`${server.base}/api/workshops`, QUERY_TIMEOUT_MS + 10_000, staff.headers()),
    ]);
    results.push([
      "/readyz answers 503 within its bound when the database's connections go silent",
      ready.status === 503 &&
        ready.slowest < READINESS_CHECK_MS + 1_500 &&
        ready.after < READINESS_REUSE_MS + READINESS_CHECK_MS + 1_500,
      `answered ${ready.status || "nothing"} ${ready.after} ms after they went silent; its slowest answer took ${ready.slowest} ms`,
    ]);
    results.push([
      "/servingz, which the platform takes traffic by, keeps answering 200",
      serving.status === 200 && serving.ms < 1_000,
      `answered ${serving.status || "nothing"} in ${serving.ms} ms`,
    ]);
    results.push([
      "a request that drew a silent connection is answered 503 once the query timeout is over",
      request.status === 503 && request.ms < QUERY_TIMEOUT_MS + 3_000,
      `answered ${request.status || "nothing"} in ${request.ms} ms`,
    ]);
    // Readiness comes back on its own: silent connections fail what draws them, and the idle ones are closed.
    let readyAgainMs: number | null = null;
    const giveUpAt = frozenAt + POOL_IDLE_MS + QUERY_TIMEOUT_MS + 10_000;
    while (readyAgainMs === null && Date.now() < giveUpAt) {
      if ((await timed(`${server.base}/readyz`, 5_000)).status === 200) readyAgainMs = Date.now() - frozenAt;
      else await sleep(1_000);
    }
    const after = await timed(`${server.base}/api/workshops`, 5_000, staff.headers());
    results.push([
      "/readyz is ready again without a restart, and requests are served",
      readyAgainMs !== null && after.status === 200,
      `${readyAgainMs === null ? "never ready" : `ready ${readyAgainMs} ms after the connections went silent`}; ` +
        `a request then answered ${after.status || "nothing"} in ${after.ms} ms`,
    ]);

    // A stop while a request waits on a silent connection: devices are told at once, and the exit is clean.
    await Promise.all(Array.from({ length: 6 }, () => staff.call("GET", "/api/workshops")));
    proxy.freeze();
    const waiting = timed(`${server.base}/api/workshops`, SHUTDOWN_DEADLINE_MS + 5_000, staff.headers());
    await sleep(500);
    const stopped = await server.stop("SIGTERM");
    await waiting;
    const errors = server.log.warned.filter((entry) => typeof entry.level === "number" && entry.level >= 50);
    results.push([
      "SIGTERM with a request waiting on a silent connection closes devices with 1012 and exits 0 within its deadline",
      stopped.code === 0 && stopped.ms < SHUTDOWN_DEADLINE_MS && deviceClose === 1012 && errors.length === 0,
      `exit ${stopped.code} in ${stopped.ms} ms; the device's socket closed with ${deviceClose || "nothing"}; ` +
        `errors logged: ${errors.map((entry) => String(entry.msg)).join("; ") || "none"}`,
    ]);
  } catch (err) {
    results.push(["connections to the database that go silent", false, err instanceof Error ? err.message : "failed"]);
  } finally {
    device?.terminate();
    if (server.running) await server.stop("SIGKILL");
    await proxy.stop();
  }
  return results;
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "18392" },
      // The proxy between the server and the database listens on the next port.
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
    for (const result of await silentDatabase(server.options, values.database, Number(values.port) + 1)) {
      check(...result);
    }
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
