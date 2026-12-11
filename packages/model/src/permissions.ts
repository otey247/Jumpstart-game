import { allDocRefs, docName, type DocRef } from "./docs.ts";

export type Role = "facilitator" | "scribe" | "participant";
export type Access = "none" | "read" | "write";

/**
 * What one principal may do in one workshop. The server builds it from the session (staff membership,
 * admin, or guest join code); the client receives the same facts with its realtime token.
 */
export interface Grant {
  workshopId: string;
  role: Role;
  /** Tables this principal may write. Meaningful for scribes; facilitators may write every table. */
  tableIds: string[];
  /** An archived workshop is read-only for everyone. */
  archived: boolean;
}

/**
 * The single permission rule for realtime documents (docs/architecture.md, "Realtime documents").
 * The server enforces it on every document connection; the client uses it to show only what the viewer can do.
 */
export function docAccess(grant: Grant, ref: DocRef): Access {
  if (ref.workshopId !== grant.workshopId) return "none";
  const capped = (a: Access): Access => (grant.archived && a === "write" ? "read" : a);
  const facilitator = grant.role === "facilitator";
  const ownsTable = grant.role === "scribe" && ref.tableId !== undefined && grant.tableIds.includes(ref.tableId);
  switch (ref.kind) {
    case "meta":
    case "live":
      return capped(facilitator ? "write" : "read");
    case "tables":
      return "read"; // only the server writes the tables registry
    case "table":
    case "spotlight":
      return capped(facilitator || ownsTable ? "write" : "read");
    case "private":
      return facilitator || ownsTable ? capped("write") : "none";
    default:
      return "none";
  }
}

export const canRead = (a: Access): boolean => a !== "none";
export const canWrite = (a: Access): boolean => a === "write";

/** Every document of the workshop this principal can open, with its name and access. */
export function readableDocs(
  grant: Grant,
  tableIds: readonly string[],
): Array<{ ref: DocRef; name: string; access: Exclude<Access, "none"> }> {
  const out: Array<{ ref: DocRef; name: string; access: Exclude<Access, "none"> }> = [];
  for (const ref of allDocRefs(grant.workshopId, tableIds)) {
    const access = docAccess(grant, ref);
    if (access !== "none") out.push({ ref, name: docName(ref), access });
  }
  return out;
}

/** Whether this principal may write notes, players, and Spotlight for a table. */
export function canWriteTable(grant: Grant, tableId: string): boolean {
  return canWrite(docAccess(grant, { kind: "table", workshopId: grant.workshopId, tableId }));
}
