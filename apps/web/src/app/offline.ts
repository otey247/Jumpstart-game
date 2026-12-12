// What this device keeps so the app opens without a connection: the last known principal and a summary of each
// workshop the person opened or listed (facilitators and scribes only; participants keep nothing beyond the session
// cookie). The service worker that keeps the app itself is registered from service-worker.ts. Signing out clears it
// all.

import { isSessionId } from "@gt/content";
import { LIMITS, cleanLine, isId, isRecord, own, type Grant, type Role } from "@gt/model";
import type { Me } from "../store/remote/me.ts";
import { PREFIX, keepsData, read, remove, storage, write } from "./offline-me.ts";

export { cachedMe, keepsData, rememberMe } from "./offline-me.ts";

const workshopsKey = (presenceId: string): string => `${PREFIX}workshops:${presenceId}`;
/** Preferences the companion keeps per workshop and person (docs/architecture.md). */
export const PREFS_PREFIX = "gt:ui:v1:";
const MAX_WORKSHOPS = 100;
const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];

/** One workshop as the home page lists it and an offline open needs it. */
export interface CachedWorkshop {
  id: string;
  title: string;
  /** YYYY-MM-DD, or "" when unknown. */
  date: string;
  session: string;
  status: "active" | "archived";
  /** ISO date-time, or null. */
  purgeAfter: string | null;
  tables: number;
  role: Role;
  tableIds: string[];
}

function parseCached(v: unknown): CachedWorkshop | null {
  if (!isRecord(v)) return null;
  const id = own(v, "id");
  const role = own(v, "role");
  if (!isId(id) || !ROLES.includes(role as Role)) return null;
  const date = own(v, "date");
  const session = own(v, "session");
  const purgeAfter = own(v, "purgeAfter");
  const tables = own(v, "tables");
  const tableIds = own(v, "tableIds");
  return {
    id,
    title: cleanLine(own(v, "title"), LIMITS.name),
    date: typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
    session: isSessionId(session) ? session : "current-state",
    status: own(v, "status") === "archived" ? "archived" : "active",
    purgeAfter: typeof purgeAfter === "string" && Number.isFinite(Date.parse(purgeAfter)) ? purgeAfter : null,
    tables: typeof tables === "number" && Number.isInteger(tables) && tables >= 0 ? Math.min(tables, 50) : 0,
    role: role as Role,
    tableIds: Array.isArray(tableIds) ? [...new Set(tableIds.filter(isId))] : [],
  };
}

/** The workshops this person last listed or opened on this device. */
export function cachedWorkshops(me: Me): CachedWorkshop[] {
  const list = read(workshopsKey(me.presenceId));
  if (!Array.isArray(list)) return [];
  const out: CachedWorkshop[] = [];
  const seen = new Set<string>();
  for (const v of list) {
    const w = parseCached(v);
    if (w && !seen.has(w.id)) {
      seen.add(w.id);
      out.push(w);
    }
  }
  return out;
}

/** Keep the workshop list as the server last sent it. */
export function rememberWorkshops(me: Me, list: readonly CachedWorkshop[]): void {
  if (!keepsData(me)) return;
  write(workshopsKey(me.presenceId), list.slice(0, MAX_WORKSHOPS));
}

/** Add or update one workshop. */
export function rememberWorkshop(me: Me, w: CachedWorkshop): void {
  if (!keepsData(me)) return;
  const rest = cachedWorkshops(me).filter((x) => x.id !== w.id);
  write(workshopsKey(me.presenceId), [w, ...rest].slice(0, MAX_WORKSHOPS));
}

/** Forget one workshop (deleted, or access lost). */
export function forgetWorkshop(me: Me, workshopId: string): void {
  const list = cachedWorkshops(me);
  if (!list.some((w) => w.id === workshopId)) return;
  write(
    workshopsKey(me.presenceId),
    list.filter((w) => w.id !== workshopId),
  );
}

/** The grant this person last had for a workshop: what an offline open goes by. */
export function cachedGrant(me: Me, workshopId: string): Grant | null {
  const w = cachedWorkshops(me).find((x) => x.id === workshopId);
  if (!w || w.role === "participant") return null;
  return { workshopId, role: w.role, tableIds: [...w.tableIds], archived: w.status === "archived" };
}

/** Remove every cached principal and workshop summary, and every companion preference, from this device. */
export function clearDeviceStorage(): void {
  const s = storage();
  if (!s) return;
  const keys: string[] = [];
  try {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && (k.startsWith(PREFIX) || k.startsWith(PREFS_PREFIX))) keys.push(k);
    }
  } catch {
    return;
  }
  for (const k of keys) remove(k);
}
