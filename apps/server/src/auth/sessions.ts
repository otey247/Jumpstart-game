import { newSessionToken, sessionHandle, sessionIdHash } from "../crypto.ts";
import type { Queryable } from "../db/pool.ts";
import { guestPrincipalId, staffPrincipalId, type GuestRole, type Principal } from "./principal.ts";

/** Staff sessions last 12 hours from the last activity. */
export const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;
/** Activity is recorded at most this often, so a busy client does not write on every request. */
export const SESSION_TOUCH_MS = 5 * 60 * 1000;

export interface NewSession {
  /** The cookie value. Returned once and never stored. */
  token: string;
  idHash: Buffer;
  handle: string;
  expiresAt: Date;
}

function mint(expiresAt: Date): NewSession {
  const token = newSessionToken();
  const idHash = sessionIdHash(token);
  return { token, idHash, handle: sessionHandle(idHash), expiresAt };
}

export async function createStaffSession(db: Queryable, userId: string, now = new Date()): Promise<NewSession> {
  const session = mint(new Date(now.getTime() + STAFF_SESSION_MS));
  await db.query(
    `INSERT INTO sessions (id_hash, kind, user_id, created_at, last_seen_at, expires_at)
     VALUES ($1, 'staff', $2, $3, $3, $4)`,
    [session.idHash, userId, now, session.expiresAt],
  );
  return session;
}

export interface GuestSessionInput {
  workshopId: string;
  role: GuestRole;
  tableId: string | null;
  displayName: string;
  joinCodeId: string;
  /** A guest session ends with its code. */
  expiresAt: Date;
}

export async function createGuestSession(db: Queryable, input: GuestSessionInput): Promise<NewSession> {
  const session = mint(input.expiresAt);
  await db.query(
    `INSERT INTO sessions (id_hash, kind, workshop_id, role, table_id, display_name, join_code_id, expires_at)
     VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7)`,
    [session.idHash, input.workshopId, input.role, input.tableId, input.displayName, input.joinCodeId, input.expiresAt],
  );
  return session;
}

interface SessionRow {
  id_hash: Buffer;
  kind: "staff" | "guest";
  user_id: string | null;
  workshop_id: string | null;
  role: GuestRole | null;
  table_id: string | null;
  display_name: string | null;
  join_code_id: string | null;
  last_seen_at: Date;
  expires_at: Date;
  email: string | null;
  name: string | null;
  is_admin: boolean | null;
}

export interface LoadedSession {
  principal: Principal;
  lastSeenAt: Date;
}

/**
 * The live session for a hash, or null. A guest session also needs its code to be unrevoked: revoking deletes the
 * sessions too, and this check closes the gap if a deletion ever failed.
 */
export async function loadSession(db: Queryable, idHash: Buffer): Promise<LoadedSession | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT s.id_hash, s.kind, s.user_id, s.workshop_id, s.role, s.table_id, s.display_name, s.join_code_id,
            s.last_seen_at, s.expires_at, u.email, u.name, u.is_admin
       FROM sessions s
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN join_codes c ON c.id = s.join_code_id
      WHERE s.id_hash = $1
        AND s.expires_at > now()
        AND (s.kind = 'staff' OR (c.id IS NOT NULL AND c.revoked_at IS NULL))`,
    [idHash],
  );
  const row = rows[0];
  if (!row) return null;
  const handle = sessionHandle(row.id_hash);
  const base = { sessionHandle: handle, sessionIdHash: row.id_hash, expiresAt: row.expires_at };
  if (row.kind === "staff") {
    if (!row.user_id || row.email === null) return null;
    return {
      lastSeenAt: row.last_seen_at,
      principal: {
        ...base,
        kind: "staff",
        id: staffPrincipalId(row.user_id),
        userId: row.user_id,
        email: row.email,
        name: row.name ?? "",
        isAdmin: row.is_admin === true,
      },
    };
  }
  if (!row.workshop_id || !row.role || !row.join_code_id) return null;
  return {
    lastSeenAt: row.last_seen_at,
    principal: {
      ...base,
      kind: "guest",
      id: guestPrincipalId(handle),
      workshopId: row.workshop_id,
      role: row.role,
      tableId: row.table_id,
      displayName: row.display_name ?? "",
      joinCodeId: row.join_code_id,
    },
  };
}

/** Records activity on a staff session and slides its expiry. Returns the new expiry, or null if it was gone. */
export async function touchStaffSession(db: Queryable, idHash: Buffer, now = new Date()): Promise<Date | null> {
  const expiresAt = new Date(now.getTime() + STAFF_SESSION_MS);
  const result = await db.query(
    `UPDATE sessions SET last_seen_at = $2, expires_at = $3
      WHERE id_hash = $1 AND kind = 'staff' AND expires_at > $2`,
    [idHash, now, expiresAt],
  );
  return result.rowCount ? expiresAt : null;
}

/** Deletes one session. Returns its handle if it existed. */
export async function deleteSession(db: Queryable, idHash: Buffer): Promise<string | null> {
  const { rows } = await db.query<{ id_hash: Buffer }>("DELETE FROM sessions WHERE id_hash = $1 RETURNING id_hash", [
    idHash,
  ]);
  return rows[0] ? sessionHandle(rows[0].id_hash) : null;
}

/** Turns deleted rows into session handles for RealtimeBridge.onSessionsEnded. */
export const handlesOf = (rows: ReadonlyArray<{ id_hash: Buffer }>): string[] =>
  rows.map((r) => sessionHandle(r.id_hash));
