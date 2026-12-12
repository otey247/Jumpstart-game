import { HOSTED_WORKSHOP_LIMITS, type Role } from "@gt/model";
import type { Queryable } from "../db/pool.ts";
import type { TableRecord } from "../realtime/bridge.ts";

export type WorkshopStatus = "active" | "archived";
export type MemberRole = "facilitator" | "scribe";

/** The session decks of the game, in the companion's order; the first is the default. */
export const SESSION_IDS = ["current-state", "use-cases", "deep-dive", "full"] as const;
export type SessionId = (typeof SESSION_IDS)[number];

/** A workshop may hold at most this many tables. Hosted views quote the same number (HOSTED_WORKSHOP_LIMITS). */
export const MAX_TABLES = HOSTED_WORKSHOP_LIMITS.tables;

/** Data can be kept at most this long after the workshop date. */
export const MAX_RETENTION_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface WorkshopRow {
  id: string;
  title: string;
  /** YYYY-MM-DD. */
  date: string;
  status: WorkshopStatus;
  /** The session deck, mirrored from the meta document. */
  session: SessionId;
  purge_after: Date;
  /** True once a facilitator chose the deletion date; until then it follows the workshop date. */
  purge_after_set: boolean;
  created_at: Date;
  updated_at: Date;
}

export const WORKSHOP_COLUMNS =
  "id, title, date, status, session, purge_after, purge_after_set, created_at, updated_at";

export const isSessionId = (value: unknown): value is SessionId => SESSION_IDS.includes(value as SessionId);

/** Midnight UTC at the start of a calendar day. */
export const startOfDay = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

/** When a workshop's data is deleted: `days` after the workshop date. */
export const purgeAfterFor = (date: string, days: number): Date => new Date(startOfDay(date).getTime() + days * DAY_MS);

/** Today's calendar date in UTC, YYYY-MM-DD. */
export const todayUtc = (now = new Date()): string => now.toISOString().slice(0, 10);

/**
 * Locks a workshop row until the transaction ends and returns its status, or null if it is gone. Changes to a
 * workshop's tables and members take this lock first, so checks such as "the last facilitator" or "the next position"
 * cannot race.
 */
export async function lockWorkshop(tx: Queryable, workshopId: string): Promise<WorkshopStatus | null> {
  const { rows } = await tx.query<{ status: WorkshopStatus }>("SELECT status FROM workshops WHERE id = $1 FOR UPDATE", [
    workshopId,
  ]);
  return rows[0]?.status ?? null;
}

/**
 * Reads a workshop and holds a share lock on it until the transaction ends. Deleting a workshop or a table locks the
 * workshop first (lockWorkshop) and then its codes and sessions. Writers that add codes or sessions take this lock
 * first too, so the two wait for each other in the same order instead of deadlocking, and never interleave. The
 * lock does not block ordinary updates of the workshop row.
 */
export async function getWorkshopShared(tx: Queryable, workshopId: string): Promise<WorkshopRow | null> {
  const { rows } = await tx.query<WorkshopRow>(
    `SELECT ${WORKSHOP_COLUMNS} FROM workshops WHERE id = $1 FOR KEY SHARE`,
    [workshopId],
  );
  return rows[0] ?? null;
}

/**
 * Reads a workshop and locks its row against writers that take this lock or lockWorkshop, until the transaction ends.
 * It does not wait for getWorkshopShared, so joins and document stores go on meanwhile. A check that counts rows and
 * then adds one, such as the cap on live codes, takes it so that two requests cannot both pass the check.
 */
export async function getWorkshopForUpdate(tx: Queryable, workshopId: string): Promise<WorkshopRow | null> {
  const { rows } = await tx.query<WorkshopRow>(
    `SELECT ${WORKSHOP_COLUMNS} FROM workshops WHERE id = $1 FOR NO KEY UPDATE`,
    [workshopId],
  );
  return rows[0] ?? null;
}

export async function getWorkshop(db: Queryable, workshopId: string): Promise<WorkshopRow | null> {
  const { rows } = await db.query<WorkshopRow>(`SELECT ${WORKSHOP_COLUMNS} FROM workshops WHERE id = $1`, [workshopId]);
  return rows[0] ?? null;
}

/** The workshop's tables in display order. The realtime bridge rebuilds the tables registry from this. */
export async function listTables(db: Queryable, workshopId: string): Promise<TableRecord[]> {
  const { rows } = await db.query<TableRecord>(
    "SELECT id, name, position FROM workshop_tables WHERE workshop_id = $1 ORDER BY position, id",
    [workshopId],
  );
  return rows;
}

export interface Membership {
  role: MemberRole;
  tableIds: string[];
}

/**
 * A staff user's membership in a workshop. Memberships are bound to the user at sign-in; a row still pending for
 * their email (added after they signed in elsewhere) counts too.
 */
export async function getMembership(
  db: Queryable,
  workshopId: string,
  userId: string,
  email: string,
): Promise<Membership | null> {
  const { rows } = await db.query<{ role: MemberRole; table_ids: string[] }>(
    `SELECT role, table_ids FROM workshop_members
      WHERE workshop_id = $1 AND (user_id = $2 OR (user_id IS NULL AND email = $3))
      ORDER BY role = 'facilitator' DESC
      LIMIT 1`,
    [workshopId, userId, email],
  );
  const row = rows[0];
  return row ? { role: row.role, tableIds: row.table_ids } : null;
}

/** What the API returns for one workshop: the summary plus the caller's own access. */
export interface WorkshopDto {
  id: string;
  title: string;
  date: string;
  status: WorkshopStatus;
  session: SessionId;
  purgeAfter: string;
  createdAt: string;
  updatedAt: string;
  tables: TableRecord[];
  /** The caller's role in this workshop. */
  role: Role;
  /** Tables the caller may write as a scribe (empty for facilitators, who may write every table, and participants). */
  tableIds: string[];
  /** For guests: the scribe's table, or the table a participant chose. Null for staff. */
  tableId: string | null;
  /** True when the caller is an administrator acting without a membership. */
  viaAdmin: boolean;
}

export interface CallerAccess {
  role: Role;
  tableIds: string[];
  tableId: string | null;
  viaAdmin: boolean;
}

export function workshopDto(row: WorkshopRow, tables: TableRecord[], access: CallerAccess): WorkshopDto {
  return {
    id: row.id,
    title: row.title,
    date: row.date,
    status: row.status,
    session: row.session,
    purgeAfter: row.purge_after.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    tables,
    ...access,
  };
}
