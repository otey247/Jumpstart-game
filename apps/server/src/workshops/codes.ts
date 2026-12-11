import type { KeyRing } from "../config.ts";
import { formatJoinCode, joinCodeLookupKeys, openJoinCode } from "../crypto.ts";
import type { Queryable } from "../db/pool.ts";
import { gone, notFound, type HttpError } from "../http/errors.ts";

export type CodeKind = "room" | "scribe";
export type CodeState = "active" | "expired" | "revoked" | "used_up";

export interface CodeRow {
  id: string;
  workshop_id: string;
  kind: CodeKind;
  table_id: string | null;
  code_enc: Buffer;
  label: string | null;
  expires_at: Date;
  max_uses: number | null;
  uses: number;
  revoked_at: Date | null;
  created_at: Date;
}

export const CODE_COLUMNS =
  "id, workshop_id, kind, table_id, code_enc, label, expires_at, max_uses, uses, revoked_at, created_at";

/** The guest role a code grants. */
export const roleForKind = (kind: CodeKind) => (kind === "scribe" ? "scribe" : "participant");

/** Why a code can or cannot be used now. Revocation wins over expiry, and expiry over the use cap. */
export function codeState(
  row: Pick<CodeRow, "revoked_at" | "expires_at" | "max_uses" | "uses">,
  now = new Date(),
): CodeState {
  if (row.revoked_at) return "revoked";
  if (row.expires_at.getTime() <= now.getTime()) return "expired";
  if (row.max_uses !== null && row.uses >= row.max_uses) return "used_up";
  return "active";
}

export interface CodeDto {
  id: string;
  kind: CodeKind;
  /** The scribe code's table; null for room codes. */
  tableId: string | null;
  label: string | null;
  /** XXXX-XXXX. Null only if the code was sealed under a secret that is no longer configured. */
  code: string | null;
  /** `${APP_ORIGIN}/join#code=XXXX-XXXX`: the code rides in the fragment, which browsers never send to servers. */
  joinUrl: string | null;
  expiresAt: string;
  maxUses: number | null;
  uses: number;
  revokedAt: string | null;
  createdAt: string;
  state: CodeState;
}

export const joinUrl = (appOrigin: string, normalized: string): string =>
  `${appOrigin}/join#code=${formatJoinCode(normalized)}`;

export function codeDto(row: CodeRow, ring: KeyRing, appOrigin: string, now = new Date()): CodeDto {
  const plain = openJoinCode(ring, row.id, row.code_enc);
  return {
    id: row.id,
    kind: row.kind,
    tableId: row.table_id,
    label: row.label,
    code: plain ? formatJoinCode(plain) : null,
    joinUrl: plain ? joinUrl(appOrigin, plain) : null,
    expiresAt: row.expires_at.toISOString(),
    maxUses: row.max_uses,
    uses: row.uses,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    state: codeState(row, now),
  };
}

/** Finds a code by its normalized text, under the current secret and, during a rotation, the previous one. */
export async function findCode(db: Queryable, ring: KeyRing, normalized: string): Promise<CodeRow | null> {
  const { rows } = await db.query<CodeRow>(
    `SELECT ${CODE_COLUMNS} FROM join_codes WHERE code_hmac = ANY($1::bytea[]) ORDER BY created_at DESC LIMIT 1`,
    [joinCodeLookupKeys(ring, normalized)],
  );
  return rows[0] ?? null;
}

export const codeNotFound = () =>
  notFound("We couldn't find that code. Check it with the facilitator and try again.", "code_not_found");

/** The error for a code that exists but cannot be used. */
export function unusableCode(state: Exclude<CodeState, "active">): HttpError {
  switch (state) {
    case "revoked":
      return gone("code_revoked", "This code was turned off. Ask the facilitator for a new one.");
    case "expired":
      return gone("code_expired", "This code has expired. Ask the facilitator for a new one.");
    case "used_up":
      return gone(
        "code_used_up",
        "This code has been used as many times as allowed. Ask the facilitator for a new one.",
      );
  }
}
