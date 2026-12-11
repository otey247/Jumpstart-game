import { isId, type Grant } from "@gt/model";
import type { FastifyRequest } from "fastify";
import { writeAudit } from "./audit.ts";
import { requirePrincipal } from "./auth/guards.ts";
import type { Principal, StaffPrincipal } from "./auth/principal.ts";
import type { Queryable } from "./db/pool.ts";
import { forbidden, notFound } from "./http/errors.ts";
import {
  getMembership,
  getWorkshop,
  type Membership,
  type WorkshopRow,
  type WorkshopStatus,
} from "./workshops/queries.ts";

export interface GrantResult {
  grant: Grant;
  /** True when an administrator acts as a facilitator without being a member. */
  viaAdmin: boolean;
}

/**
 * The single rule for who may do what in a workshop, as a pure function of the facts:
 * - a guest acts in the workshop their code was for, with their session's role; scribes write their table and
 *   participants write none;
 * - an administrator acts as a facilitator on every workshop, whatever their membership; without one, the caller
 *   audits it (viaAdmin);
 * - another staff member acts with their membership's role, and a scribe membership lists the tables they write;
 * - anyone else has no grant. An archived workshop is read-only for everyone, which docAccess applies.
 */
export function grantFor(
  principal: Principal,
  workshop: { id: string; status: WorkshopStatus },
  membership: Membership | null,
): GrantResult | null {
  const base = { workshopId: workshop.id, archived: workshop.status === "archived" };
  if (principal.kind === "guest") {
    if (principal.workshopId !== workshop.id) return null;
    const tableIds = principal.role === "scribe" && principal.tableId ? [principal.tableId] : [];
    return { grant: { ...base, role: principal.role, tableIds }, viaAdmin: false };
  }
  if (principal.isAdmin)
    return { grant: { ...base, role: "facilitator", tableIds: [] }, viaAdmin: membership === null };
  if (membership) {
    const tableIds = membership.role === "scribe" ? [...membership.tableIds] : [];
    return { grant: { ...base, role: membership.role, tableIds }, viaAdmin: false };
  }
  return null;
}

const HOUR_MS = 60 * 60 * 1000;
const PRUNE_AT = 1000;

/**
 * Records an administrator's access to a workshop they are not a member of, at most once per session, workshop, and
 * hour. The record of recent entries is kept in memory: the server runs as a single replica.
 */
export class AdminAccessAuditor {
  private readonly lastRecorded = new Map<string, number>();

  constructor(
    private readonly db: Queryable,
    private readonly now: () => number = Date.now,
  ) {}

  async record(principal: StaffPrincipal, workshopId: string): Promise<void> {
    const key = `${principal.sessionHandle}:${workshopId}`;
    const now = this.now();
    const last = this.lastRecorded.get(key);
    if (last !== undefined && now - last < HOUR_MS) return;
    // Marked before the write so concurrent requests do not both record it.
    this.lastRecorded.set(key, now);
    this.prune(now);
    try {
      await writeAudit(this.db, {
        action: "admin.access",
        actor: { kind: "staff", userId: principal.userId, email: principal.email },
        workshopId,
      });
    } catch (err) {
      this.lastRecorded.delete(key);
      throw err;
    }
  }

  private prune(now: number): void {
    if (this.lastRecorded.size < PRUNE_AT) return;
    for (const [key, at] of this.lastRecorded) if (now - at >= HOUR_MS) this.lastRecorded.delete(key);
  }
}

export interface AccessDeps {
  db: Queryable;
  adminAccess: AdminAccessAuditor;
}

export interface WorkshopAccess extends GrantResult {
  workshop: WorkshopRow;
}

/** Resolves a principal's grant for a workshop from the database, auditing administrator access. */
export async function resolveGrant(
  deps: AccessDeps,
  principal: Principal,
  workshopId: string,
): Promise<WorkshopAccess | null> {
  if (!isId(workshopId)) return null;
  const workshop = await getWorkshop(deps.db, workshopId);
  if (!workshop) return null;
  const membership =
    principal.kind === "staff" ? await getMembership(deps.db, workshopId, principal.userId, principal.email) : null;
  const result = grantFor(principal, workshop, membership);
  if (!result) return null;
  if (result.viaAdmin && principal.kind === "staff") await deps.adminAccess.record(principal, workshopId);
  return { workshop, ...result };
}

export const workshopNotFound = () =>
  notFound(
    "We couldn't find that workshop. Check the link, or ask the facilitator for a new one.",
    "workshop_not_found",
  );

/**
 * The caller's access to a workshop, or the error the route should return.
 *
 * Callers who cannot see a workshop get 404, exactly as if it did not exist, so whether a workshop exists never leaks
 * to people outside it. Callers who can see it but lack the role an action needs get 403, which tells them nothing
 * they did not already know. Requests without a session get 401.
 */
export async function requireWorkshopAccess(
  deps: AccessDeps,
  request: FastifyRequest,
  workshopId: string,
  need: "member" | "facilitator" = "member",
): Promise<WorkshopAccess & { principal: Principal }> {
  const principal = await requirePrincipal(request);
  const access = await resolveGrant(deps, principal, workshopId);
  if (!access) throw workshopNotFound();
  if (need === "facilitator" && access.grant.role !== "facilitator") {
    throw forbidden("Only the workshop's facilitators can do this.", "facilitator_only");
  }
  return { principal, ...access };
}
