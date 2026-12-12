// Joining a workshop with a code: what the join page sends and reads back, checked before it renders.

import { LIMITS, cleanLine, isId, isRecord, own, type Role } from "@gt/model";
import { ApiError, api, isRole, ymd } from "./api-base.ts";

/** A typed or scanned code, normalized the way the server reads it: no spaces or dashes, upper case. */
export function normalizeJoinCode(v: string): string {
  return v.replace(/[\s-]+/g, "").toUpperCase();
}

/** A normalized code that could be a join code (eight characters from the code alphabet). */
export const isJoinCode = (v: string): boolean => /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(v);

/** "ABCD2345" as "ABCD-2345". */
export const formatJoinCode = (v: string): string => (v.length === 8 ? `${v.slice(0, 4)}-${v.slice(4)}` : v);

export interface JoinPreview {
  workshop: { id: string; title: string; date: string; status: "active" | "archived" };
  role: "scribe" | "participant";
  /** The table a scribe code is for. */
  tableId: string | null;
  tables: Array<{ id: string; name: string }>;
}

export interface Joined {
  workshopId: string;
  role: Role;
}

export const joinApi = {
  async preview(code: string): Promise<JoinPreview> {
    const data = await api("POST", "/api/join/preview", { code });
    const w = isRecord(data) ? own(data, "workshop") : null;
    const id = isRecord(w) ? own(w, "id") : null;
    const role = isRecord(data) ? own(data, "role") : null;
    if (!isRecord(data) || !isRecord(w) || !isId(id) || (role !== "scribe" && role !== "participant")) {
      throw new ApiError(502, "bad_response", "The workshop server sent something unexpected. Try again.");
    }
    const tables: JoinPreview["tables"] = [];
    const list = own(data, "tables");
    for (const t of Array.isArray(list) ? list : []) {
      const tid = isRecord(t) ? own(t, "id") : null;
      if (isRecord(t) && isId(tid) && !tables.some((x) => x.id === tid)) {
        tables.push({ id: tid, name: cleanLine(own(t, "name"), LIMITS.name) });
      }
    }
    const tableId = own(data, "tableId");
    return {
      workshop: {
        id,
        title: cleanLine(own(w, "title"), LIMITS.name),
        date: ymd(own(w, "date")),
        status: own(w, "status") === "archived" ? "archived" : "active",
      },
      role,
      tableId: isId(tableId) ? tableId : null,
      tables,
    };
  },
  async join(code: string, displayName: string, tableId: string | null): Promise<Joined> {
    const body: Record<string, unknown> = { code, displayName };
    if (tableId) body.tableId = tableId;
    const data = await api("POST", "/api/join", body);
    const w = isRecord(data) ? own(data, "workshop") : null;
    const p = isRecord(data) ? own(data, "principal") : null;
    const id = isRecord(w) ? own(w, "id") : null;
    const role = isRecord(p) ? own(p, "role") : null;
    if (!isId(id) || !isRole(role)) {
      throw new ApiError(502, "bad_response", "The workshop server sent something unexpected. Try again.");
    }
    return { workshopId: id, role };
  },
};
