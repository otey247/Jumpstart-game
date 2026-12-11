import type { Queryable } from "./db/pool.ts";

/**
 * Actions recorded in audit_events (docs/architecture.md, "Audit"). Imports (new workshops and merges) and exports
 * record counts only. Suggestions are not audited: like notes, they are workshop content.
 */
export type AuditAction =
  | "signin"
  | "workshop.created"
  | "workshop.imported"
  | "workshop.exported"
  | "workshop.archived"
  | "workshop.reactivated"
  | "workshop.retention_changed"
  | "workshop.deleted"
  | "workshop.purged"
  | "member.added"
  | "member.changed"
  | "member.removed"
  | "code.created"
  | "code.revoked"
  | "guest.joined"
  | "table.added"
  | "table.removed"
  | "admin.access";

/**
 * Detail is limited to ids, kinds, counts, flags, and dates. Never put note text, names people typed, join codes,
 * tokens, or cookies here: audit events outlive the workshop they describe.
 */
export type AuditDetail = Record<string, string | number | boolean | null | string[]>;

export type AuditActor =
  | { kind: "staff"; userId: string; email: string }
  | { kind: "guest"; joinCodeId: string; role: "scribe" | "participant" }
  | { kind: "system" };

export interface AuditEvent {
  action: AuditAction;
  actor: AuditActor;
  workshopId?: string | null;
  detail?: AuditDetail;
}

function actorColumns(actor: AuditActor): [kind: string, id: string | null, label: string | null] {
  switch (actor.kind) {
    case "staff":
      return ["staff", actor.userId, actor.email];
    case "guest":
      // A guest's display name is typed by the guest, so it is never recorded; the role and code id identify them.
      return ["guest", actor.joinCodeId, actor.role];
    case "system":
      return ["system", null, "Ground Truth live"];
  }
}

export async function writeAudit(db: Queryable, event: AuditEvent): Promise<void> {
  const [kind, id, label] = actorColumns(event.actor);
  await db.query(
    `INSERT INTO audit_events (workshop_id, actor_kind, actor_id, actor_label, action, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.workshopId ?? null, kind, id, label, event.action, JSON.stringify(event.detail ?? {})],
  );
}
