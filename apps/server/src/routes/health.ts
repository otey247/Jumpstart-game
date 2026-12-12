import type { FastifyPluginAsync } from "fastify";
import { pendingVersions, type Migration } from "../db/migrate.ts";
import type { RouteOptions } from "../context.ts";

export interface HealthOptions extends RouteOptions {
  /** The migrations this build expects, read once at startup. */
  migrations: readonly Migration[];
}

interface Readiness {
  database: "ok" | "unreachable";
  schema: "current" | "pending" | "unknown";
}

/** How long a readiness answer is reused once the check behind it has finished. */
export const READINESS_REUSE_MS = 1_000;
/** How often, at most, failed readiness checks are logged: while the database is down, every probe fails. */
const READINESS_LOG_MS = 60_000;

/**
 * Liveness, readiness, and the server clock. The probes sit outside /api, so no request budget covers them: anyone
 * can call them as often as they like, so readiness checks the database once at a time and shares the answer.
 */
export const healthRoutes: FastifyPluginAsync<HealthOptions> = async (app, { ctx, migrations }) => {
  app.get("/healthz", async () => ({ status: "ok" }));

  let checking: Promise<Readiness> | null = null;
  let checked: { at: number; readiness: Readiness } | null = null;
  const unlogged = { failures: 0, loggedAt: -Infinity };

  async function check(): Promise<Readiness> {
    try {
      const pending = await pendingVersions(ctx.db, migrations);
      return { database: "ok", schema: migrations.length > 0 && pending.length === 0 ? "current" : "pending" };
    } catch (err) {
      unlogged.failures += 1;
      if (Date.now() - unlogged.loggedAt >= READINESS_LOG_MS) {
        app.log.warn({ err, failedChecks: unlogged.failures }, "Readiness check could not reach the database");
        unlogged.failures = 0;
        unlogged.loggedAt = Date.now();
      }
      return { database: "unreachable", schema: "unknown" };
    }
  }

  /** The last answer while it is fresh, else the check under way, else a new one. */
  function readiness(): Promise<Readiness> {
    if (checked && Date.now() - checked.at < READINESS_REUSE_MS) return Promise.resolve(checked.readiness);
    checking ??= check().then((result) => {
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
