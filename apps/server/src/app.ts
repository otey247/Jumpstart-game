import fastifyCookie from "@fastify/cookie";
import fastify, { type FastifyInstance } from "fastify";
import { AdminAccessAuditor } from "./access.ts";
import { OidcService } from "./auth/oidc.ts";
import { installPrincipal } from "./auth/request-principal.ts";
import type { Config } from "./config.ts";
import type { AppContext } from "./context.ts";
import { listMigrations } from "./db/migrate.ts";
import { createPool, endPool, type Db } from "./db/pool.ts";
import { HttpConnections } from "./http/connections.ts";
import { installErrorHandler } from "./http/errors.ts";
import { DEFAULT_RATE_LIMITS, RequestLimits, type RateLimitSettings } from "./http/rate-limits.ts";
import { installSecurity, trustIngressHop } from "./http/security.ts";
import { installWebApp } from "./http/static.ts";
import { defaultWorkGateSettings, WorkGate, type WorkGateSettings } from "./http/work-gate.ts";
import { logController, loggerOptions, type LogStream } from "./logger.ts";
import { MIGRATIONS_DIR } from "./paths.ts";
import { createNoopBridge, guardBridge, type RealtimeBridge } from "./realtime/bridge.ts";
import { StoredDocuments } from "./realtime/documents.ts";
import { DEFAULT_WORKSHOP_BOUNDS, type WorkshopBounds } from "./realtime/bounds.ts";
import { DEFAULT_REALTIME_SETTINGS, RealtimeServer, type RealtimeOverrides } from "./realtime/server.ts";
import { DocumentStore } from "./realtime/store.ts";
import { auditRoutes } from "./routes/audit.ts";
import { authRoutes } from "./routes/auth.ts";
import { backupRoutes } from "./routes/backup.ts";
import { codeRoutes } from "./routes/codes.ts";
import { healthRoutes, type ServingState } from "./routes/health.ts";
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
    /** Marks the server as stopping: /servingz answers 503 from then on. Closing the app does it too. */
    stopServing(): void;
  }
}

/** How long a close waits for the pool to end: a connection that went silent would hold it far longer. */
const POOL_END_MS = 2_000;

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
  /** How much a workshop may hold (realtime/bounds.ts), for tests: lower bounds reach them sooner. */
  bounds?: Partial<WorkshopBounds>;
  /**
   * How much backup work runs at once, and the pace its transfers keep (http/work-gate.ts), for tests: one at a time
   * reaches the limit sooner, and short windows end a transfer that stops sooner.
   */
  backupWork?: Partial<WorkGateSettings>;
  /**
   * How long after a close begins connections may still wait on their clients (http/connections.ts), for tests. By
   * default as long as the realtime server waits for its stores, so the close ends inside the process's deadline.
   */
  drainMs?: number;
  /** Replaces some rate limits, for tests. */
  rateLimits?: Partial<RateLimitSettings>;
  /** The clock the request budgets refill by, for tests. */
  rateLimitClock?: () => number;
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

/** Fastify's limit for one start or close hook: room for the realtime shutdown, and never under Fastify's default. */
export function closeHookTimeoutMs(realtimeShutdownMs: number): number {
  return Math.max(10_000, realtimeShutdownMs + 5_000);
}

/** Builds the HTTP server with every route registered, ready for `listen` or `inject`. */
export async function buildApp(config: Config, overrides: AppOverrides = {}): Promise<FastifyInstance> {
  if (overrides.oidcAllowInsecureRequests && config.isProduction) {
    throw new Error("Insecure OIDC requests are a test seam and are refused in production.");
  }
  const realtimeShutdownMs = overrides.realtime?.shutdownMs ?? DEFAULT_REALTIME_SETTINGS.shutdownMs;
  const app = fastify({
    logger: loggerOptions(config, overrides.logStream),
    logController: logController(),
    trustProxy: config.trustProxy ? trustIngressHop : false,
    // Fastify gives each start and close hook this long. The realtime server's close hook waits up to its shutdownMs
    // for documents to store (a database outage makes it wait it all), so a close never ends early with a timeout
    // and skips the hooks after it.
    pluginTimeout: closeHookTimeoutMs(realtimeShutdownMs),
  });

  const ownsPool = overrides.db === undefined;
  const db = overrides.db ?? createPool(config, app.log);
  const adminAccess = new AdminAccessAuditor(db);
  const bounds: WorkshopBounds = { ...DEFAULT_WORKSHOP_BOUNDS, ...overrides.bounds };
  const realtime = overrides.bridge
    ? null
    : new RealtimeServer({ config, db, adminAccess, log: app.log, bounds }, overrides.realtime);
  const bridge = guardBridge(realtime?.bridge ?? overrides.bridge ?? createNoopBridge(), app.log);
  const documents = realtime?.documents ?? new StoredDocuments(new DocumentStore(db, config.retentionDays), bounds);
  const oidc =
    config.authMode === "oidc" && config.oidc
      ? new OidcService(config.oidc, config.keys, config.appOrigin, {
          allowInsecureRequests: overrides.oidcAllowInsecureRequests === true,
        })
      : null;
  const backupWork = new WorkGate({ ...defaultWorkGateSettings(), ...overrides.backupWork }, app.log);
  const ctx: AppContext = { config, db, bridge, oidc, adminAccess, documents, realtime, bounds, backupWork };
  const limits = new RequestLimits({ ...DEFAULT_RATE_LIMITS, ...overrides.rateLimits }, overrides.rateLimitClock);
  app.decorate("ctx", ctx);
  const serving: ServingState = { stopping: false };
  app.decorate("stopServing", () => {
    serving.stopping = true;
  });
  // The HTTP server hands WebSocket upgrades to the realtime server; it refuses every path but /collab.
  if (realtime) app.server.on("upgrade", realtime.handleUpgrade);

  // The HTTP server waits for every connection to end before any onClose hook runs. Backup work that has not started
  // is refused first. Realtime connections are upgraded sockets, so the bridge closes them and flushes its stores in
  // preClose, before the server drains. Then every connection with no request in flight ends, and the others once
  // their requests are answered: one that never sent a request would otherwise hold the close. Requests have until
  // drainMs after the close began to finish arriving, and answers to finish leaving; requests the server is still
  // working on then finish. The pool ends last, once requests in flight are done.
  const connections = new HttpConnections(app.server, app.log);
  const drainMs = overrides.drainMs ?? realtimeShutdownMs;
  app.addHook("preClose", async () => {
    const drainUntil = Date.now() + drainMs;
    serving.stopping = true;
    backupWork.close();
    try {
      await bridge.close();
    } catch (err) {
      app.log.error({ err }, "The realtime bridge did not close cleanly");
    }
    connections.close(drainUntil - Date.now());
  });
  app.addHook("onClose", async () => {
    if (!ownsPool) return;
    const clients = db.totalCount - db.idleCount;
    if (!(await endPool(db, POOL_END_MS))) {
      app.log.warn({ clients }, "Database connections were still in use at shutdown; they end with the process");
    }
  });

  try {
    await registerEverything(app, ctx, limits, serving, overrides.migrationsDir ?? MIGRATIONS_DIR);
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
  limits: RequestLimits,
  serving: ServingState,
  migrationsDir: string,
): Promise<void> {
  const { config, db } = ctx;
  installErrorHandler(app);
  // Cookies are not signed: the session token is random and only its hash is stored.
  await app.register(fastifyCookie);
  // Before any route, so every route gets the headers, checks, and request budgets.
  await installSecurity(app, config, limits);
  installPrincipal(app, { config, db });

  const migrations = listMigrations(migrationsDir);
  await app.register(healthRoutes, { ctx, migrations, serving });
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
