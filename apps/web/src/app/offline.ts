// What this device keeps so the app opens without a connection: the last known principal and a summary of each
// workshop the person opened or listed (facilitators and scribes only; participants keep nothing beyond the session
// cookie), and the service worker that keeps the app shell. Signing out clears it all.

import { isSessionId } from "@gt/content";
import { LIMITS, cleanLine, isId, isRecord, own, type Grant, type Role } from "@gt/model";
import { parseMe, type Me } from "../store/remote/me.ts";

const PREFIX = "gt:offline:v1:";
const ME_KEY = `${PREFIX}me`;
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

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function read(key: string): unknown {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage: the app still works online.
  }
}

function remove(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Nothing to do.
  }
}

/** Whether this person's device keeps workshop data: staff, and guest scribes. */
export const keepsData = (me: Me): boolean => me.kind === "staff" || me.role !== "participant";

/** Remember who is signed in, for opening offline. Participants are not remembered. */
export function rememberMe(me: Me | null): void {
  if (!me || !keepsData(me)) {
    remove(ME_KEY);
    return;
  }
  // Stored the way GET /api/me says it, so reading it back goes through the same checks.
  const principal =
    me.kind === "staff"
      ? { kind: "staff", email: me.email, name: me.name, isAdmin: me.isAdmin }
      : { kind: "guest", workshopId: me.workshopId, role: me.role, tableId: me.tableId, displayName: me.displayName };
  write(ME_KEY, { principal, presenceId: me.presenceId });
}

/** The last person signed in on this device, if they keep data here. */
export function cachedMe(): Me | null {
  const me = parseMe(read(ME_KEY)).me;
  return me && keepsData(me) ? me : null;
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

/**
 * The service worker that keeps the app shell for offline use. Production builds only, and never on the
 * development workshop at /dev/local.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (location.pathname.startsWith("/dev/")) return;
  const register = (): void => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // The app works without it; it only opens offline less often.
    });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
