// What this device changed in one document that the server has not confirmed: which notes, and whether the table's
// details or the workshop's details. A recovery copy is built from it, so the copy holds exactly the changes the
// workshop didn't take. The room clock, the banner, and Spotlight play are live state and are not listed.

import * as Y from "yjs";
import { MAP, isId, isRecord, own, type DocRef } from "@gt/model";

export interface Pending {
  /** Notes added, changed, or removed on this device, by id. */
  entries: Set<string>;
  /** The table's players or use case (a table document). */
  table: boolean;
  /** Client, date, session deck, or Challenge card (the workshop document). */
  meta: boolean;
  /**
   * The document was left with unconfirmed changes but no list of them (a device that kept data before the list
   * existed): every note and detail in it counts.
   */
  all: boolean;
}

/** The most notes one list holds; a real document holds far fewer. */
const MAX_IDS = 50_000;
/** How far up a change is followed to the note it belongs to. The app's own writes are one level down. */
const MAX_DEPTH = 32;

export const noPending = (): Pending => ({ entries: new Set(), table: false, meta: false, all: false });

export const hasPending = (p: Pending): boolean => p.all || p.table || p.meta || p.entries.size > 0;

export function clearPending(p: Pending): void {
  p.entries.clear();
  p.table = false;
  p.meta = false;
  p.all = false;
}

/** Whether changes to this kind of document are listed (and so can be kept in a recovery copy). */
export const listsChanges = (kind: DocRef["kind"]): boolean =>
  kind === "meta" || kind === "table" || kind === "private";

/** A shared type as a transaction lists what it changed. */
type Branch = Y.Transaction["changed"] extends Map<infer K, unknown> ? K : never;

/** Add what one transaction of this device changed in a document. Returns whether the list grew. */
export function notePending(p: Pending, ref: DocRef, doc: Y.Doc, tr: Y.Transaction): boolean {
  if (ref.kind === "meta") {
    if (p.meta) return false;
    p.meta = true;
    return true;
  }
  if (ref.kind !== "table" && ref.kind !== "private") return false;
  const entries: Branch = doc.getMap<unknown>(MAP.entries) as unknown as Branch;
  const table: Branch | null = ref.kind === "table" ? (doc.getMap<unknown>(MAP.table) as unknown as Branch) : null;
  let grew = false;
  const add = (id: string | null): void => {
    if (id === null || !isId(id) || p.entries.has(id) || p.entries.size >= MAX_IDS) return;
    p.entries.add(id);
    grew = true;
  };
  for (const [type, keys] of tr.changed) {
    if (type === table) {
      grew = grew || !p.table;
      p.table = true;
    } else if (type === entries) {
      for (const key of keys) add(key);
    } else {
      add(keyUnder(type, entries));
    }
  }
  return grew;
}

/** The key under `top` of the branch that holds `type`, or null when `type` is not inside `top`. */
function keyUnder(type: Branch, top: Branch): string | null {
  let t = type;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const item = t._item;
    if (!item) return null;
    if (item.parent === top) return item.parentSub;
    if (!(item.parent instanceof Y.AbstractType)) return null;
    t = item.parent as Branch;
  }
  return null;
}

/** The list as IndexedDB keeps it: JSON text (y-indexeddb keeps strings, numbers, and dates). */
export function pendingText(p: Pending): string {
  return JSON.stringify({ entries: [...p.entries], table: p.table, meta: p.meta, all: p.all });
}

/** A kept list, checked: anything else reads as nothing kept. */
export function parsePending(text: unknown): Pending | null {
  let v: unknown;
  try {
    v = typeof text === "string" ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  const ids = own(v, "entries");
  const p = noPending();
  if (Array.isArray(ids)) for (const id of ids.slice(0, MAX_IDS)) if (isId(id)) p.entries.add(id);
  p.table = own(v, "table") === true;
  p.meta = own(v, "meta") === true;
  p.all = own(v, "all") === true;
  return p;
}
