import type { Queryable } from "../db/pool.ts";

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  is_admin: boolean;
}

const RETURNING = "RETURNING id, email, name, is_admin";
const toUser = (row: UserRow): UserRecord => ({ id: row.id, email: row.email, name: row.name, isAdmin: row.is_admin });

export interface OidcUserInput {
  issuer: string;
  subject: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

/**
 * Finds or creates the user for an identity-provider account, keyed by issuer and subject. The email, name, and
 * admin flag are refreshed on every sign-in, so ADMIN_EMAILS changes take effect at the next sign-in.
 *
 * A user row without an identity (made by the development sign-in) is claimed by email. A row that already belongs
 * to another identity is never rebound: the insert fails on the email index and sign-in is refused, because a
 * matching email alone is not proof that two provider accounts are the same person.
 */
export async function upsertOidcUser(db: Queryable, input: OidcUserInput): Promise<UserRecord> {
  const params = [input.issuer, input.subject, input.email, input.name, input.isAdmin];
  const known = await db.query<UserRow>(
    `UPDATE users SET email = $3, name = $4, is_admin = $5, last_login_at = now()
      WHERE oidc_issuer = $1 AND oidc_subject = $2 ${RETURNING}`,
    params,
  );
  if (known.rows[0]) return toUser(known.rows[0]);
  const claimed = await db.query<UserRow>(
    `UPDATE users SET oidc_issuer = $1, oidc_subject = $2, name = $4, is_admin = $5, last_login_at = now()
      WHERE lower(email) = lower($3) AND oidc_issuer IS NULL ${RETURNING}`,
    params,
  );
  if (claimed.rows[0]) return toUser(claimed.rows[0]);
  const created = await db.query<UserRow>(
    `INSERT INTO users (oidc_issuer, oidc_subject, email, name, is_admin, last_login_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (oidc_issuer, oidc_subject)
       DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name, is_admin = EXCLUDED.is_admin, last_login_at = now()
     ${RETURNING}`,
    params,
  );
  return toUser(created.rows[0]!);
}

export interface DevUserInput {
  email: string;
  /** Kept as is when omitted for a returning user; defaults to the email's local part for a new one. */
  name: string | null;
  isAdmin: boolean;
}

/** Finds or creates a user by email, for the development sign-in. */
export async function upsertDevUser(db: Queryable, input: DevUserInput): Promise<UserRecord> {
  const fallbackName = input.email.slice(0, input.email.indexOf("@"));
  const { rows } = await db.query<UserRow>(
    `INSERT INTO users (email, name, is_admin, last_login_at)
     VALUES ($1, COALESCE($2, $3), $4, now())
     ON CONFLICT ((lower(email)))
       DO UPDATE SET name = COALESCE($2, users.name), is_admin = EXCLUDED.is_admin, last_login_at = now()
     ${RETURNING}`,
    [input.email, input.name, fallbackName, input.isAdmin],
  );
  return toUser(rows[0]!);
}

/** Binds memberships that were added for this email before the person first signed in. Returns how many. */
export async function bindPendingMemberships(db: Queryable, userId: string, email: string): Promise<number> {
  const result = await db.query("UPDATE workshop_members SET user_id = $1 WHERE email = $2 AND user_id IS NULL", [
    userId,
    email,
  ]);
  return result.rowCount ?? 0;
}
