import type { AdminAccessAuditor } from "./access.ts";
import type { OidcService } from "./auth/oidc.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db/pool.ts";
import type { RealtimeBridge } from "./realtime/bridge.ts";

/** What every route needs, handed to each route plugin as its options. */
export interface AppContext {
  config: Config;
  db: Db;
  /** Guarded: hook failures are logged, never thrown into a request. */
  bridge: RealtimeBridge;
  /** Null unless AUTH_MODE=oidc. */
  oidc: OidcService | null;
  adminAccess: AdminAccessAuditor;
}

export interface RouteOptions {
  ctx: AppContext;
}
