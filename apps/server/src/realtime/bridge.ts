import { dict, own, type Role } from "@gt/model";

/** The facts the realtime layer needs to seed a new workshop's documents. */
export interface CreatedWorkshop {
  id: string;
  client: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Session deck id: current-state, use-cases, deep-dive, or full. */
  session: string;
  /** ISO timestamp. */
  createdAt: string;
}

export interface TableRecord {
  id: string;
  name: string;
  position: number;
}

export interface PresenceCounts {
  facilitator: number;
  scribe: number;
  participant: number;
}

/** Connection counts from the realtime server's own view of open connections. */
export interface PresenceSnapshot {
  total: number;
  byRole: PresenceCounts;
  /** Table id → counts of the sessions attached to that table. Keyed by ids from outside: no prototype. */
  byTable: Record<string, PresenceCounts>;
}

/**
 * The seam between the REST API and the realtime server (Hocuspocus). The REST routes call these hooks after their
 * database change has committed. Implementations must not assume the change can be undone: log and recover instead.
 * The routes log a failed hook and still answer the request, because the database is the source of truth for
 * workshops, tables, members, codes, and sessions.
 */
export interface RealtimeBridge {
  /** A workshop was created with these tables: seed its meta and tables documents. */
  onWorkshopCreated(workshop: CreatedWorkshop, tables: readonly TableRecord[]): Promise<void>;
  /**
   * Tables were added, renamed, reordered, or removed: rewrite the `ws:<wid>:tables` registry. Read the current list
   * from the database (listTables in src/workshops/queries.ts) rather than trusting the order of calls.
   */
  onTablesChanged(workshopId: string): Promise<void>;
  /**
   * A table was deleted: close every connection to its three documents and unload them without storing. Its document
   * rows are already deleted; the route deletes them once more after this hook, in case a store raced the deletion.
   * `stored` holds those rows as they were deleted, by document name: a note that had just been moved to the table
   * went with it, and the copy it was moved out of must not stay behind in another table (dedupe.ts).
   */
  onTableDeleted(workshopId: string, tableId: string, stored?: ReadonlyMap<string, Uint8Array>): Promise<void>;
  /** A workshop was deleted or purged: close every connection to it and unload its documents without storing. */
  onWorkshopDeleted(workshopId: string): Promise<void>;
  /** A workshop was archived or reactivated: reconnect its connections so access is computed again. */
  onWorkshopStatusChanged(workshopId: string, archived: boolean): Promise<void>;
  /** A staff member's role or tables changed, or they were removed: reconnect that user's connections to the workshop. */
  onMemberAccessChanged(workshopId: string, userId: string): Promise<void>;
  /** These sessions ended (sign-out, code revoked, table deleted, expiry): close their connections now. */
  onSessionsEnded(sessionHandles: readonly string[]): Promise<void>;
  /** Current connection counts for a workshop. */
  presence(workshopId: string): Promise<PresenceSnapshot>;
  /**
   * Flush pending document stores and close every realtime connection. Called once when the server starts to shut
   * down, before it waits for open sockets to end: a WebSocket left open here would hold the shutdown until its
   * deadline. The database pool is still open during this call.
   */
  close(): Promise<void>;
}

const zeroCounts = (): PresenceCounts => ({ facilitator: 0, scribe: 0, participant: 0 });

export const emptyPresence = (): PresenceSnapshot => ({
  total: 0,
  byRole: zeroCounts(),
  byTable: dict<PresenceCounts>(),
});

/**
 * Adds one session to a snapshot, attached to the given tables; for implementations that build presence from their
 * connection list.
 */
export function countConnection(snapshot: PresenceSnapshot, role: Role, tableIds: readonly string[]): void {
  snapshot.total += 1;
  snapshot.byRole[role] += 1;
  for (const tableId of new Set(tableIds)) {
    const counts = own(snapshot.byTable, tableId) ?? (snapshot.byTable[tableId] = zeroCounts());
    counts[role] += 1;
  }
}

/** The bridge used until the realtime server is attached: every hook does nothing and nobody is connected. */
export function createNoopBridge(): RealtimeBridge {
  const done = async () => undefined;
  return {
    onWorkshopCreated: done,
    onTablesChanged: done,
    onTableDeleted: done,
    onWorkshopDeleted: done,
    onWorkshopStatusChanged: done,
    onMemberAccessChanged: done,
    onSessionsEnded: done,
    presence: async () => emptyPresence(),
    close: done,
  };
}

type HookName = Exclude<keyof RealtimeBridge, "presence" | "close">;

export interface BridgeLogger {
  error(obj: object, msg: string): void;
}

/**
 * Wraps a bridge so a failing hook is logged instead of failing the request that triggered it. `presence` and
 * `close` pass through unchanged: their callers handle errors themselves. Calls with nothing to do are skipped.
 */
export function guardBridge(bridge: RealtimeBridge, log: BridgeLogger): RealtimeBridge {
  const guard =
    <K extends HookName>(name: K) =>
    async (...args: Parameters<RealtimeBridge[K]>): Promise<void> => {
      try {
        await (bridge[name] as (...a: Parameters<RealtimeBridge[K]>) => Promise<void>)(...args);
      } catch (err) {
        log.error({ err, hook: name }, "Realtime hook failed");
      }
    };
  const sessionsEnded = guard("onSessionsEnded");
  return {
    onWorkshopCreated: guard("onWorkshopCreated"),
    onTablesChanged: guard("onTablesChanged"),
    onTableDeleted: guard("onTableDeleted"),
    onWorkshopDeleted: guard("onWorkshopDeleted"),
    onWorkshopStatusChanged: guard("onWorkshopStatusChanged"),
    onMemberAccessChanged: guard("onMemberAccessChanged"),
    onSessionsEnded: async (handles) => (handles.length ? sessionsEnded(handles) : undefined),
    presence: (workshopId) => bridge.presence(workshopId),
    close: () => bridge.close(),
  };
}
