import type { AdminAccessAuditor } from "./access.ts";
import type { OidcService } from "./auth/oidc.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db/pool.ts";
import type { WorkGate } from "./http/work-gate.ts";
import type { RealtimeBridge } from "./realtime/bridge.ts";
import type { DocumentService } from "./realtime/documents.ts";
import type { WorkshopBounds } from "./realtime/bounds.ts";
import type { RealtimeServer } from "./realtime/server.ts";

/** What every route needs, handed to each route plugin as its options. */
export interface AppContext {
  config: Config;
  db: Db;
  /** Guarded: hook failures are logged, never thrown into a request. */
  bridge: RealtimeBridge;
  /** Null unless AUTH_MODE=oidc. */
  oidc: OidcService | null;
  adminAccess: AdminAccessAuditor;
  /** Server-side reads and writes of realtime documents: live through the realtime server, else the stored rows. */
  documents: DocumentService;
  /** The realtime server, or null when the app runs with another bridge (tests of the API alone). */
  realtime: RealtimeServer | null;
  /** How much a workshop may hold: devices' changes, imports, and merges all stay within it. */
  bounds: WorkshopBounds;
  /** Turns for exports, imports, and merges, which each hold a whole workshop in memory: a few at a time. */
  backupWork: WorkGate;
}

export interface RouteOptions {
  ctx: AppContext;
}
