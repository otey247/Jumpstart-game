import type { AuditActor } from "../audit.ts";

interface SessionFacts {
  /** Names the session without authenticating as it (see sessionHandle in crypto.ts). */
  sessionHandle: string;
  sessionIdHash: Buffer;
  expiresAt: Date;
}

/** A staff user signed in with OIDC or, in development, the dev sign-in. */
export interface StaffPrincipal extends SessionFacts {
  kind: "staff";
  /** "staff:<user id>". */
  id: string;
  userId: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export type GuestRole = "scribe" | "participant";

/** A scribe or participant who joined one workshop with a code. */
export interface GuestPrincipal extends SessionFacts {
  kind: "guest";
  /** "guest:<session handle>". */
  id: string;
  workshopId: string;
  role: GuestRole;
  /** A scribe's table, or the table a participant chose (null until they choose). */
  tableId: string | null;
  displayName: string;
  joinCodeId: string;
}

export type Principal = StaffPrincipal | GuestPrincipal;

export const staffPrincipalId = (userId: string) => `staff:${userId}`;
export const guestPrincipalId = (handle: string) => `guest:${handle}`;

/** The principal as the API shows it. Session internals stay on the server. */
export type PrincipalDto =
  | { kind: "staff"; id: string; userId: string; email: string; name: string; isAdmin: boolean }
  | {
      kind: "guest";
      id: string;
      workshopId: string;
      role: GuestRole;
      tableId: string | null;
      displayName: string;
      expiresAt: string;
    };

export function principalDto(principal: Principal | null): PrincipalDto | null {
  if (!principal) return null;
  if (principal.kind === "staff") {
    const { id, userId, email, name, isAdmin } = principal;
    return { kind: "staff", id, userId, email, name, isAdmin };
  }
  const { id, workshopId, role, tableId, displayName, expiresAt } = principal;
  return { kind: "guest", id, workshopId, role, tableId, displayName, expiresAt: expiresAt.toISOString() };
}

export function auditActor(principal: Principal): AuditActor {
  return principal.kind === "staff"
    ? { kind: "staff", userId: principal.userId, email: principal.email }
    : { kind: "guest", joinCodeId: principal.joinCodeId, role: principal.role };
}
