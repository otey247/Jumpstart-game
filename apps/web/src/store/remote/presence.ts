// Presence and Spotlight driving from awareness states. The server writes each state's `user` (its id is the same
// for every device of one person), so states without one, or with one that doesn't check out, are ignored. This
// device's own state never carries `user` (y-protocols keeps the local state), so the caller passes its own entry.

import { AWARENESS_VIEW_RE, LIMITS, cleanLine, isId, isRecord, own, type Role } from "@gt/model";
import type { PresenceEntry } from "../types.ts";

const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];

/** The server's `user` in an awareness state, checked, or null. */
export function awarenessUser(state: unknown): Omit<PresenceEntry, "view"> | null {
  const user = isRecord(state) ? own(state, "user") : undefined;
  if (!isRecord(user)) return null;
  const id = own(user, "id");
  const role = own(user, "role");
  if (!isId(id) || !ROLES.includes(role as Role)) return null;
  const tableId = own(user, "tableId");
  return {
    id,
    name: cleanLine(own(user, "name"), LIMITS.name),
    role: role as Role,
    tableId: isId(tableId) ? tableId : null,
  };
}

/** The awareness view in a state, checked, or null. */
export function awarenessView(state: unknown): string | null {
  const view = isRecord(state) ? own(state, "view") : undefined;
  return typeof view === "string" && AWARENESS_VIEW_RE.test(view) ? view : null;
}

/**
 * Who is connected: this device's person first, then everyone else once, ordered by name. Several devices of
 * one person count once (the lowest client id among them speaks for the view).
 */
export function presenceFrom(
  states: ReadonlyMap<number, unknown>,
  selfClientId: number,
  self: PresenceEntry,
): PresenceEntry[] {
  const others = new Map<string, PresenceEntry>();
  for (const clientId of [...states.keys()].sort((a, b) => a - b)) {
    if (clientId === selfClientId) continue;
    const state = states.get(clientId);
    const user = awarenessUser(state);
    if (!user || user.id === self.id || others.has(user.id)) continue;
    others.set(user.id, { ...user, view: awarenessView(state) });
  }
  const rest = [...others.values()].sort(
    (a, b) => a.name.localeCompare(b.name, "en") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return [self, ...rest];
}

export function samePresence(a: readonly PresenceEntry[], b: readonly PresenceEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    return x.id === y.id && x.name === y.name && x.role === y.role && x.tableId === y.tableId && x.view === y.view;
  });
}

/**
 * Whether another device's state shows a table's Spotlight and its person may write it. A device says it shows a
 * Spotlight only while it may write it. The server names a scribe's table only when there is one: a staff scribe of
 * several tables has none, so such a scribe counts for each table whose Spotlight they say they show.
 */
export function runsSpotlight(state: unknown, tableId: string): boolean {
  if (awarenessView(state) !== "spotlight") return false;
  const user = awarenessUser(state);
  if (!user) return false;
  return user.role === "facilitator" || (user.role === "scribe" && (user.tableId === tableId || user.tableId === null));
}

/**
 * Whether this device drives a table's Spotlight: among the devices showing it that may write it, it has the
 * lowest awareness client id. The caller has checked that this device shows it and may write it.
 */
export function drivesFrom(states: ReadonlyMap<number, unknown>, selfClientId: number, tableId: string): boolean {
  for (const [clientId, state] of states) {
    if (clientId !== selfClientId && clientId < selfClientId && runsSpotlight(state, tableId)) return false;
  }
  return true;
}
