import fastifyCookie from "@fastify/cookie";
import fastify, { type FastifyInstance } from "fastify";
import { AdminAccessAuditor } from "./access.ts";
import { OidcService } from "./auth/oidc.ts";
import { installPrincipal } from "./auth/request-principal.ts";
import type { Config } from "./config.ts";
import type { AppContext } from "./context.ts";
import { listMigrations } from "./db/migrate.ts";
import { createPool, type Db } from "./db/pool.ts";
import { installErrorHandler } from "./http/errors.ts";
import { DEFAULT_RATE_LIMITS, installSecurity, trustIngressHop, type RateLimitSettings } from "./http/security.ts";
import { installWebApp } from "./http/static.ts";
import { logController, loggerOptions, type LogStream } from "./logger.ts";
import { MIGRATIONS_DIR } from "./paths.ts";
import { createNoopBridge, guardBridge, type RealtimeBridge } from "./realtime/bridge.ts";
import { StoredDocuments } from "./realtime/documents.ts";
import { RealtimeServer, type RealtimeOverrides } from "./realtime/server.ts";
import { DocumentStore } from "./realtime/store.ts";
import { auditRoutes } from "./routes/audit.ts";
import { authRoutes } from "./routes/auth.ts";
import { backupRoutes } from "./routes/backup.ts";
import { codeRoutes } from "./routes/codes.ts";
import { healthRoutes } from "./routes/health.ts";
import { joinRoutes } from "./routes/join.ts";
import { meRoutes } from "./routes/me.ts";
import { memberRoutes } from "./routes/members.ts";
import { realtimeRoutes } from "./routes/realtime.ts";
import { suggestionRoutes } from "./routes/suggestions.ts";
import { tableRoutes } from "./routes/tables.ts";
import { workshopRoutes } from "./routes/workshops.ts";

declare module "fastify" {
  interface FastifyInstance {
    /** What the routes share: configuration, database, realtime bridge, sign-in. */
    ctx: AppContext;
  }
}

export interface AppOverrides {
  /** A pool owned by the caller. Without one the app creates its own and ends it when the app closes. */
  db?: Db;
  /**
   * Replaces the realtime server with this bridge: the app then serves the API alone, without `/collab`, and REST
   * routes read and write the stored documents directly. Without it the app runs the realtime server.
   */
  bridge?: RealtimeBridge;
  /** Realtime server settings, for tests: shorter debounces and grace periods. */
  realtime?: RealtimeOverrides;
  /** Replaces some rate limits, for tests. */
  rateLimits?: Partial<RateLimitSettings>;
  /** Sends log lines here instead of stdout, for tests. */
  logStream?: LogStream;
  /**
   * Lets OIDC talk to an issuer over plain HTTP: for the integration tests' local mock issuer only. Refused with a
   * production configuration, and nothing in the environment can turn it on.
   */
  oidcAllowInsecureRequests?: boolean;
  /** Where the migrations this build expects live; /readyz compares the database against them. */
  migrationsDir?: string;
}

/** Builds the HTTP server with every route registered, ready for `listen` or `inject`. */
export async function buildApp(config: Config, overrides: AppOverrides = {}): Promise<FastifyInstance> {
  if (overrides.oidcAllowInsecureRequests && config.isProduction) {
    throw new Error("Insecure OIDC requests are a test seam and are refused in production.");
  }
  const app = fastify({
    logger: loggerOptions(config, overrides.logStream),
    logController: logController(),
    trustProxy: config.trustProxy ? trustIngressHop : false,
  });

  const ownsPool = overrides.db === undefined;
  const db = overrides.db ?? createPool(config, app.log);
  const adminAccess = new AdminAccessAuditor(db);
  const realtime = overrides.bridge
    ? null
    : new RealtimeServer({ config, db, adminAccess, log: app.log }, overrides.realtime);
  const bridge = guardBridge(realtime?.bridge ?? overrides.bridge ?? createNoopBridge(), app.log);
  const documents = realtime?.documents ?? new StoredDocuments(new DocumentStore(db, config.retentionDays));
  const oidc =
    config.authMode === "oidc" && config.oidc
      ? new OidcService(config.oidc, config.keys, config.appOrigin, {
          allowInsecureRequests: overrides.oidcAllowInsecureRequests === true,
        })
      : null;
  const ctx: AppContext = { config, db, bridge, oidc, adminAccess, documents, realtime };
  const limits: RateLimitSettings = { ...DEFAULT_RATE_LIMITS, ...overrides.rateLimits };
  app.decorate("ctx", ctx);
  // The HTTP server hands WebSocket upgrades to the realtime server; it refuses every path but /collab.
  if (realtime) app.server.on("upgrade", realtime.handleUpgrade);

  // Realtime connections are upgraded sockets, and the HTTP server waits for every socket to end before any onClose
  // hook runs. So the bridge closes its connections and flushes its stores in preClose, before the server drains,
  // and the pool ends last, once requests in flight are done.
  app.addHook("preClose", async () => {
    try {
      await bridge.close();
    } catch (err) {
      app.log.error({ err }, "The realtime bridge did not close cleanly");
    }
  });
  app.addHook("onClose", async () => {
    if (ownsPool) await db.end();
  });

  try {
    await registerEverything(app, ctx, limits, overrides.migrationsDir ?? MIGRATIONS_DIR);
  } catch (err) {
    // A half-built app never serves; release what it opened.
    await realtime?.close().catch(() => undefined);
    if (ownsPool) await db.end().catch(() => undefined);
    throw err;
  }
  return app;
}

async function registerEverything(
  app: FastifyInstance,
  ctx: AppContext,
  limits: RateLimitSettings,
  migrationsDir: string,
): Promise<void> {
  const { config, db } = ctx;
  installErrorHandler(app);
  // Cookies are not signed: the session token is random and only its hash is stored.
  await app.register(fastifyCookie);
  // Before any route, so every route gets the headers, checks, and rate limits.
  await installSecurity(app, config, limits);
  installPrincipal(app, { config, db });

  const migrations = listMigrations(migrationsDir);
  await app.register(healthRoutes, { ctx, migrations });
  await app.register(authRoutes, { ctx, limits });
  await app.register(joinRoutes, { ctx, limits });
  await app.register(meRoutes, { ctx });
  await app.register(workshopRoutes, { ctx });
  await app.register(tableRoutes, { ctx });
  await app.register(memberRoutes, { ctx });
  await app.register(codeRoutes, { ctx });
  await app.register(realtimeRoutes, { ctx });
  await app.register(suggestionRoutes, { ctx, limits });
  await app.register(backupRoutes, { ctx });
  await app.register(auditRoutes, { ctx });
  await installWebApp(app, config.webDist);
  await app.ready();
}
