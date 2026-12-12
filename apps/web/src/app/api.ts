// The REST calls the pages make, with every answer checked before a page renders it: workshops, members and codes
// here, joining in join-api.ts. The store's own calls (tables, suggestions, realtime tokens) live in the store.

import { isSessionId } from "@gt/content";
import { LIMITS, cleanLine, isId, isRecord, own, type Role } from "@gt/model";
import { ApiError, api, apiHttp, isRole, isoOrNull, ymd } from "./api-base.ts";

export { ApiError, api, apiHttp, setApiHttp } from "./api-base.ts";
export { formatJoinCode, isJoinCode, joinApi, normalizeJoinCode, type JoinPreview, type Joined } from "./join-api.ts";

const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter(isId))] : []);
const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
const wid = (id: string): string => `/api/workshops/${encodeURIComponent(id)}`;

// ---------------------------------------------------------------- workshops

export interface TableDto {
  id: string;
  name: string;
  position: number;
}

export interface WorkshopDto {
  id: string;
  title: string;
  date: string;
  status: "active" | "archived";
  session: string;
  purgeAfter: string | null;
  tables: TableDto[];
  role: Role;
  tableIds: string[];
}

export function parseWorkshop(v: unknown): WorkshopDto | null {
  if (!isRecord(v)) return null;
  const id = own(v, "id");
  const role = own(v, "role");
  if (!isId(id)) return null;
  const tables: TableDto[] = [];
  const list = own(v, "tables");
  for (const t of Array.isArray(list) ? list : []) {
    const tid = isRecord(t) ? own(t, "id") : null;
    if (!isRecord(t) || !isId(tid) || tables.some((x) => x.id === tid)) continue;
    tables.push({ id: tid, name: cleanLine(own(t, "name"), LIMITS.name), position: count(own(t, "position")) });
  }
  tables.sort((a, b) => a.position - b.position);
  const session = own(v, "session");
  return {
    id,
    title: cleanLine(own(v, "title"), LIMITS.name),
    date: ymd(own(v, "date")),
    status: own(v, "status") === "archived" ? "archived" : "active",
    session: isSessionId(session) ? session : "current-state",
    purgeAfter: isoOrNull(own(v, "purgeAfter")),
    tables,
    role: isRole(role) ? role : "participant",
    tableIds: ids(own(v, "tableIds")),
  };
}

function oneWorkshop(data: unknown): WorkshopDto {
  const w = parseWorkshop(isRecord(data) ? own(data, "workshop") : null);
  if (!w) throw new ApiError(502, "bad_response", "The workshop server sent something unexpected. Try again.");
  return w;
}

export interface NewWorkshop {
  client: string;
  date: string;
  session: string;
  tables: string[];
}

export const workshopsApi = {
  async list(): Promise<WorkshopDto[]> {
    const data = await api("GET", "/api/workshops");
    const list = isRecord(data) ? own(data, "workshops") : null;
    const out: WorkshopDto[] = [];
    for (const v of Array.isArray(list) ? list : []) {
      const w = parseWorkshop(v);
      if (w) out.push(w);
    }
    return out;
  },
  async get(id: string): Promise<WorkshopDto> {
    return oneWorkshop(await api("GET", wid(id)));
  },
  async create(init: NewWorkshop): Promise<WorkshopDto> {
    const body: Record<string, unknown> = { client: init.client };
    if (init.date) body.date = init.date;
    if (isSessionId(init.session)) body.session = init.session;
    if (init.tables.length) body.tables = init.tables.map((name) => ({ name }));
    return oneWorkshop(await api("POST", "/api/workshops", body));
  },
  async update(id: string, patch: { status?: "active" | "archived"; purgeAfter?: string }): Promise<WorkshopDto> {
    return oneWorkshop(await api("PATCH", wid(id), patch));
  },
  async remove(id: string): Promise<void> {
    await api("DELETE", wid(id));
  },
  async importBackup(backup: unknown): Promise<WorkshopDto> {
    return oneWorkshop(await api("POST", "/api/workshops/import", backup));
  },
};

// ---------------------------------------------------------------- members

export interface MemberDto {
  email: string;
  name: string;
  role: "facilitator" | "scribe";
  tableIds: string[];
  /** Added by email, not signed in yet. */
  pending: boolean;
}

function parseMember(v: unknown): MemberDto | null {
  if (!isRecord(v)) return null;
  const email = cleanLine(own(v, "email"), 320);
  const role = own(v, "role");
  if (!email || (role !== "facilitator" && role !== "scribe")) return null;
  return {
    email,
    name: cleanLine(own(v, "name"), LIMITS.name),
    role,
    tableIds: ids(own(v, "tableIds")),
    pending: own(v, "pending") === true,
  };
}

const memberPath = (id: string, email?: string): string =>
  email === undefined ? `${wid(id)}/members` : `${wid(id)}/members/${encodeURIComponent(email)}`;

export const membersApi = {
  async list(id: string): Promise<MemberDto[]> {
    const data = await api("GET", memberPath(id));
    const list = isRecord(data) ? own(data, "members") : null;
    const out: MemberDto[] = [];
    for (const v of Array.isArray(list) ? list : []) {
      const m = parseMember(v);
      if (m) out.push(m);
    }
    return out;
  },
  async add(id: string, m: { email: string; role: "facilitator" | "scribe"; tableIds: string[] }): Promise<void> {
    await api("POST", memberPath(id), m.role === "scribe" ? m : { email: m.email, role: m.role });
  },
  async update(id: string, email: string, patch: { role?: "facilitator" | "scribe"; tableIds?: string[] }) {
    await api("PATCH", memberPath(id, email), patch);
  },
  async remove(id: string, email: string): Promise<void> {
    await api("DELETE", memberPath(id, email));
  },
};

// ---------------------------------------------------------------- join codes

export type CodeState = "active" | "expired" | "revoked" | "used_up";

export interface CodeDto {
  id: string;
  kind: "room" | "scribe";
  tableId: string | null;
  label: string;
  /** "XXXX-XXXX", or null when the server can no longer show it. */
  code: string | null;
  joinUrl: string | null;
  expiresAt: string;
  maxUses: number | null;
  uses: number;
  state: CodeState;
}

const CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/;
const STATES: readonly CodeState[] = ["active", "expired", "revoked", "used_up"];

function parseCode(v: unknown, origin: string): CodeDto | null {
  if (!isRecord(v)) return null;
  const id = own(v, "id");
  const kind = own(v, "kind");
  const expiresAt = isoOrNull(own(v, "expiresAt"));
  const state = own(v, "state");
  if (!isId(id) || (kind !== "room" && kind !== "scribe") || !expiresAt) return null;
  const code = own(v, "code");
  const plain = typeof code === "string" && CODE_RE.test(code) ? code : null;
  const tableId = own(v, "tableId");
  const maxUses = own(v, "maxUses");
  return {
    id,
    kind,
    tableId: isId(tableId) ? tableId : null,
    label: cleanLine(own(v, "label"), LIMITS.name),
    code: plain,
    // Built here rather than taken from the answer, so a link always points at this app.
    joinUrl: plain ? `${origin}/join#code=${plain}` : null,
    expiresAt,
    maxUses: typeof maxUses === "number" && Number.isInteger(maxUses) && maxUses > 0 ? maxUses : null,
    uses: count(own(v, "uses")),
    state: STATES.includes(state as CodeState) ? (state as CodeState) : "expired",
  };
}

export interface NewCode {
  kind: "room" | "scribe";
  tableId: string | null;
  /** ISO date-time with an offset. */
  expiresAt: string;
  maxUses: number | null;
  label: string;
}

export const codesApi = {
  async list(id: string): Promise<CodeDto[]> {
    const data = await api("GET", `${wid(id)}/codes`);
    const list = isRecord(data) ? own(data, "codes") : null;
    const out: CodeDto[] = [];
    for (const v of Array.isArray(list) ? list : []) {
      const c = parseCode(v, apiHttp().origin);
      if (c) out.push(c);
    }
    return out;
  },
  async create(id: string, c: NewCode): Promise<CodeDto> {
    const body: Record<string, unknown> = { kind: c.kind, expiresAt: c.expiresAt, maxUses: c.maxUses };
    if (c.kind === "scribe") body.tableId = c.tableId;
    if (c.label) body.label = c.label;
    const data = await api("POST", `${wid(id)}/codes`, body);
    const code = parseCode(isRecord(data) ? own(data, "code") : null, apiHttp().origin);
    if (!code) throw new ApiError(502, "bad_response", "The workshop server sent something unexpected. Try again.");
    return code;
  },
  async revoke(id: string, codeId: string): Promise<void> {
    await api("DELETE", `${wid(id)}/codes/${encodeURIComponent(codeId)}`);
  },
};
