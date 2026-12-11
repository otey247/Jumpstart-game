import { jwtVerify, SignJWT } from "jose";
import type { Role } from "@gt/model";
import type { KeyRing } from "../config.ts";
import { openingKeys } from "../crypto.ts";

export const REALTIME_ISSUER = "ground-truth";
export const REALTIME_AUDIENCE = "collab";
export const REALTIME_TOKEN_TTL_SECONDS = 10 * 60;

/** Claims of a realtime token (docs/architecture.md, "Realtime"). */
export interface RealtimeClaims {
  /** Principal id: "staff:<user id>" or "guest:<session handle>". */
  sub: string;
  /** Session handle, for closing this session's connections when it ends. */
  sid: string;
  wid: string;
  role: Role;
  /**
   * Tables this principal may write, before archiving is applied: every table for facilitators, their own tables
   * for scribes, none for participants. The realtime server checks the workshop's archived state live.
   */
  tables: string[];
}

export interface IssuedToken {
  token: string;
  expiresAt: Date;
}

export async function issueRealtimeToken(
  keys: KeyRing,
  claims: RealtimeClaims,
  now = new Date(),
): Promise<IssuedToken> {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + REALTIME_TOKEN_TTL_SECONDS;
  const token = await new SignJWT({ sid: claims.sid, wid: claims.wid, role: claims.role, tables: claims.tables })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(REALTIME_ISSUER)
    .setAudience(REALTIME_AUDIENCE)
    .setSubject(claims.sub)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(keys.current.token);
  return { token, expiresAt: new Date(exp * 1000) };
}

const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];

/**
 * Verifies a realtime token with the current key, then the previous one during a rotation. Throws when the token is
 * invalid, expired, or not shaped like a realtime token.
 */
export async function verifyRealtimeToken(keys: KeyRing, token: string, now = new Date()): Promise<RealtimeClaims> {
  let lastError: unknown = new Error("No key to verify with");
  for (const key of openingKeys(keys, (k) => k.token)) {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: REALTIME_ISSUER,
        audience: REALTIME_AUDIENCE,
        algorithms: ["HS256"],
        currentDate: now,
        requiredClaims: ["sub", "sid", "wid", "role", "tables", "exp"],
      });
      const { sub, sid, wid, role, tables } = payload;
      const valid =
        typeof sub === "string" &&
        typeof sid === "string" &&
        typeof wid === "string" &&
        ROLES.includes(role as Role) &&
        Array.isArray(tables) &&
        tables.every((t) => typeof t === "string");
      if (!valid) throw new Error("The token claims are not shaped like a realtime token");
      return { sub, sid, wid, role: role as Role, tables: tables as string[] };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
