// Who was last signed in on this device, kept so the app opens without a connection (facilitators and scribes
// only), and the storage helpers offline.ts shares. Kept apart from the workshop summaries so the pages that only
// sign in or join stay small.

import { isId, isRecord, own } from "@gt/model";
import { parseMe, type Me } from "../store/remote/me.ts";

export const PREFIX = "gt:offline:v1:";
const ME_KEY = `${PREFIX}me`;
/**
 * Guest scribes whose session ended while this device kept their workshop and no page had it open, by id: the start
 * and join pages turn what the device kept into a recovery copy. Beside the list of copies, so signing out keeps it.
 */
const ENDED_KEY = "gt:recovery:v1:ended";
const MAX_ENDED = 20;

export function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function read(key: string): unknown {
  try {
    const raw = storage()?.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

export function write(key: string, value: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage: the app still works online.
  }
}

export function remove(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Nothing to do.
  }
}

/** Whether this person's device keeps workshop data: staff, and guest scribes. */
export const keepsData = (me: Me): boolean => me.kind === "staff" || me.role !== "participant";

/** A guest whose session ended: whose documents, for which workshop. */
export interface EndedGuest {
  personId: string;
  workshopId: string;
}

/** The guests whose session ended with what this device kept for them not yet in a recovery copy. */
export function endedGuests(): EndedGuest[] {
  const raw = read(ENDED_KEY);
  if (!Array.isArray(raw)) return [];
  const out: EndedGuest[] = [];
  for (const g of raw) {
    if (!isRecord(g)) continue;
    const personId = own(g, "personId");
    const workshopId = own(g, "workshopId");
    if (isId(personId) && isId(workshopId)) out.push({ personId, workshopId });
  }
  return out.slice(-MAX_ENDED);
}

/** Take a guest off the list once what their device kept is in a recovery copy. */
export function forgetEndedGuest(personId: string): void {
  const list = endedGuests();
  const rest = list.filter((g) => g.personId !== personId);
  if (rest.length === list.length) return;
  if (rest.length) write(ENDED_KEY, rest);
  else remove(ENDED_KEY);
}

/** Remember who is signed in, for opening offline. Participants are not remembered. */
export function rememberMe(me: Me | null): void {
  const before = cachedMe();
  // The guest scribe known here is signed in no longer: their session ended with no page open to keep what their
  // device held, and they can't sign in again to send it.
  if (before?.kind === "guest" && before.presenceId !== me?.presenceId) {
    const rest = endedGuests().filter((g) => g.personId !== before.presenceId);
    write(ENDED_KEY, [...rest, { personId: before.presenceId, workshopId: before.workshopId }].slice(-MAX_ENDED));
  }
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
