import type { FastifyPluginAsync } from "fastify";
import { pendingVersions, type Migration } from "../db/migrate.ts";
import type { RouteOptions } from "../context.ts";

export interface HealthOptions extends RouteOptions {
  /** The migrations this build expects, read once at startup. */
  migrations: readonly Migration[];
}

/** Liveness, readiness, and the server clock. Probes are exempt from rate limits. */
export const healthRoutes: FastifyPluginAsync<HealthOptions> = async (app, { ctx, migrations }) => {
  const probe = { config: { rateLimit: false as const } };

  app.get("/healthz", probe, async () => ({ status: "ok" }));

  app.get("/readyz", probe, async (request, reply) => {
    let database: "ok" | "unreachable" = "ok";
    let schema: "current" | "pending" | "unknown" = "unknown";
    try {
      const pending = await pendingVersions(ctx.db, migrations);
      schema = migrations.length > 0 && pending.length === 0 ? "current" : "pending";
    } catch (err) {
      database = "unreachable";
      request.log.warn({ err }, "Readiness check could not reach the database");
    }
    const ready = database === "ok" && schema === "current";
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks: { database, schema } });
  });

  app.get("/api/time", async () => ({ now: Date.now() }));
};
