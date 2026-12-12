import type { FastifyPluginAsync } from "fastify";
import { pendingVersions, type Migration } from "../db/migrate.ts";
import type { RouteOptions } from "../context.ts";

/** Whether the server is stopping: set at SIGTERM, and when the app begins to close. */
export interface ServingState {
  stopping: boolean;
}

export interface HealthOptions extends RouteOptions {
  /** The migrations this build expects, read once at startup. */
  migrations: readonly Migration[];
  serving: ServingState;
  /** How long one readiness check may take before its probe is answered without it, for tests. */
  readinessCheckMs?: number;
}

interface Readiness {
  database: "ok" | "unreachable";
  schema: "current" | "pending" | "unknown";
}

const UNREACHABLE: Readiness = { database: "unreachable", schema: "unknown" };

/** How long a readiness answer is reused once the check behind it has finished. */
export const READINESS_REUSE_MS = 1_000;
/**
 * How long a readiness check may take. A query on a connection that went silent gets no answer until the pool's
 * query timeout; the probe is answered `unreachable` long before, within a monitor's or a platform probe's own limit.
 */
export const READINESS_CHECK_MS = 3_000;
/**
 * Checks that may still be waiting on the database after their probes were answered. Each holds a pool connection
 * until its query ends, so probes must not start one after another without bound; past this, probes are answered
 * `unreachable` at once until one of the checks ends.
 */
const MAX_ABANDONED_CHECKS = 2;
/** How often, at most, failed readiness checks are logged: while the database is down, every probe fails. */
const READINESS_LOG_MS = 60_000;

/**
 * Liveness, readiness, and the server clock. The probes sit outside /api, so no request budget covers them: anyone
 * can call them as often as they like, so readiness checks the database once at a time and shares the answer.
 *
 * - `/healthz`: the process answers. The platform restarts a container that stops answering it.
 * - `/servingz`: the server takes requests: it listens only once migrations are current, and answers 503 from the
 *   moment it is told to stop. The platform's readiness probe uses it, and it never asks the database: the app's
 *   single replica must stay behind the ingress through a database outage, to answer devices itself.
 * - `/readyz`: the database answers and its schema is current, for deploy checks and monitoring.
 */
export const healthRoutes: FastifyPluginAsync<HealthOptions> = async (app, options) => {
  const { ctx, migrations, serving, readinessCheckMs = READINESS_CHECK_MS } = options;
  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/servingz", async (_request, reply) =>
    serving.stopping ? reply.code(503).send({ status: "stopping" }) : { status: "serving" },
  );

  let checking: Promise<Readiness> | null = null;
  let checked: { at: number; readiness: Readiness } | null = null;
  let abandoned = 0;
  const unlogged = { failures: 0, loggedAt: -Infinity };

  function failed(err: unknown): Readiness {
    unlogged.failures += 1;
    if (Date.now() - unlogged.loggedAt >= READINESS_LOG_MS) {
      app.log.warn({ err, failedChecks: unlogged.failures }, "Readiness check could not reach the database");
      unlogged.failures = 0;
      unlogged.loggedAt = Date.now();
    }
    return UNREACHABLE;
  }

  /**
   * One check of the database, answered within readinessCheckMs. A check the database has not answered by then is
   * abandoned: its probes get `unreachable`, and the next probe starts a new check, on another connection.
   */
  function check(): Promise<Readiness> {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const query = pendingVersions(ctx.db, migrations).then(
      (pending): Readiness => ({
        database: "ok",
        schema: migrations.length > 0 && pending.length === 0 ? "current" : "pending",
      }),
      (err: unknown) => (settled ? UNREACHABLE : failed(err)),
    );
    const timedOut = new Promise<Readiness>((resolve) => {
      timer = setTimeout(() => {
        if (settled) return;
        abandoned += 1;
        void query.finally(() => (abandoned -= 1));
        resolve(failed(new Error(`The database did not answer within ${readinessCheckMs} ms`)));
      }, readinessCheckMs);
      timer.unref();
    });
    return Promise.race([query, timedOut]).finally(() => {
      settled = true;
      clearTimeout(timer);
    });
  }

  /** The last answer while it is fresh, else the check under way, else a new one. */
  function readiness(): Promise<Readiness> {
    if (checked && Date.now() - checked.at < READINESS_REUSE_MS) return Promise.resolve(checked.readiness);
    if (checking) return checking;
    if (abandoned >= MAX_ABANDONED_CHECKS) return Promise.resolve(UNREACHABLE);
    checking = check().then((result) => {
      checked = { at: Date.now(), readiness: result };
      checking = null;
      return result;
    });
    return checking;
  }

  app.get("/readyz", async (_request, reply) => {
    const { database, schema } = await readiness();
    const ready = database === "ok" && schema === "current";
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks: { database, schema } });
  });

  // Answered at once and without the database, even while it is down: devices time their round trips to it. So it
  // counts against the address ceiling only, without a session lookup.
  app.get("/api/time", { config: { budget: "address" } }, async () => ({ now: Date.now() }));
};
