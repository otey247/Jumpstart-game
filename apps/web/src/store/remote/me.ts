// Who is signed in on this browser (GET /api/me), checked, and the store principal it makes for one workshop.

import { LIMITS, cleanLine, isId, isRecord, own, type Grant, type Role } from "@gt/model";
import type { Principal } from "../types.ts";

export interface StaffMe {
  kind: "staff";
  /** The id awareness shows for this person: the store's principal id, and the name of their local data. */
  presenceId: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface GuestMe {
  kind: "guest";
  presenceId: string;
  workshopId: string;
  role: Role;
  /** A scribe's table, or the table a participant picked. */
  tableId: string | null;
  displayName: string;
}

export type Me = StaffMe | GuestMe;
export type AuthMode = "dev" | "oidc";

export interface MeAnswer {
  me: Me | null;
  authMode: AuthMode;
}

const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];

/** GET /api/me's answer, checked. A principal that doesn't check out counts as signed out. */
export function parseMe(data: unknown): MeAnswer {
  const authMode: AuthMode = isRecord(data) && own(data, "authMode") === "dev" ? "dev" : "oidc";
  const p = isRecord(data) ? own(data, "principal") : null;
  const presenceId = isRecord(data) ? own(data, "presenceId") : null;
  if (!isRecord(p) || !isId(presenceId)) return { me: null, authMode };
  if (own(p, "kind") === "staff") {
    const email = cleanLine(own(p, "email"), 320);
    if (!email) return { me: null, authMode };
    return {
      me: {
        kind: "staff",
        presenceId,
        email,
        name: cleanLine(own(p, "name"), LIMITS.name),
        isAdmin: own(p, "isAdmin") === true,
      },
      authMode,
    };
  }
  const workshopId = own(p, "workshopId");
  const role = own(p, "role");
  const tableId = own(p, "tableId");
  if (own(p, "kind") !== "guest" || !isId(workshopId) || !ROLES.includes(role as Role)) return { me: null, authMode };
  return {
    me: {
      kind: "guest",
      presenceId,
      workshopId,
      role: role as Role,
      tableId: isId(tableId) ? tableId : null,
      displayName: cleanLine(own(p, "displayName"), LIMITS.name),
    },
    authMode,
  };
}

/** The name people see for this person: a guest's display name, a staff member's name or the start of their email. */
export function displayNameOf(me: Me): string {
  if (me.kind === "guest") return me.displayName || "Guest";
  return me.name || me.email.slice(0, Math.max(0, me.email.indexOf("@"))) || me.email;
}

/** The store principal for one workshop. */
export function principalFor(me: Me, grant: Grant): Principal {
  return {
    id: me.presenceId,
    name: displayNameOf(me),
    role: grant.role,
    tableIds: grant.role === "scribe" ? [...grant.tableIds] : [],
    tableId: me.kind === "guest" ? me.tableId : null,
  };
}

/** The table the server's awareness shows for this person: a guest's table, a staff scribe's only table. */
export function awarenessTableOf(me: Me, grant: Grant): string | null {
  if (me.kind === "guest") return me.tableId;
  return grant.role === "scribe" && grant.tableIds.length === 1 ? grant.tableIds[0]! : null;
}
