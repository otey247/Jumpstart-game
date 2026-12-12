// What a table's notes hold besides the notes themselves (docs/architecture.md, "Moves and deletes"): where a
// moved note came from, where a note is leaving for, that a note was deleted, that a note left for another document,
// and an edit that reached a note only after it had left. None of them is a note, and none holds a note's content,
// except a late edit until the server has applied it.
//
// Every marker's key in the entries map starts with "~", which no id can hold, so every reader, count, export, and
// backup that looks for notes by id passes them by; so do devices that still run a build from before markers.
// Any scribe can write any value under any key: every marker is read through its normalizer here.

import type { EntryDataField } from "./types.ts";
import { isId } from "./ids.ts";
import { ENTRY_DATA_FIELDS } from "./normalize.ts";
import { own } from "./text.ts";

/** One Yjs item: the client that made it and its clock there. An entry's item names one life of that note. */
export type ItemRef = readonly [client: number, clock: number];

/** Where a copy of a note is: its table, and whether among the confidential notes. */
export interface CopyHome {
  tableId: string;
  confidential: boolean;
}

/** A note's copy in one document, in one of its lives. */
export interface EntryOrigin extends CopyHome {
  item: ItemRef;
}

/** On a moved note, under FROM_KEY: the copy it was moved from, and the fields the mover changed as it moved it. */
export interface MoveLink extends EntryOrigin {
  /** The old copy's value of these is older than the moved note's: it is never folded in. */
  own: EntryDataField[];
}

/**
 * In the document a note is moved out of, under a key that names the document it leaves for: the copy that is
 * leaving. A copy's link counts only with this beside the copy it names, so nobody moves a note out of a document
 * they cannot write. Two people who move one note to two places at once each leave their own.
 */
export interface LeaveMark {
  item: ItemRef;
  at: number;
}

/** A note deleted on purpose, in the document it was deleted from. */
export interface DeleteMark {
  item: ItemRef;
  /** The copy the deleted note had been moved from, when it was a moved note. */
  from: EntryOrigin | null;
  at: number;
}

/** A note that left for another document: written once its new copy held everything the old one did. */
export interface Tombstone {
  item: ItemRef;
  /** The copy this one had been moved from, when it was itself a moved note. */
  from: EntryOrigin | null;
  /**
   * What the writer held of the note's fields when it left, as [client, clock] pairs: every value that client set on
   * the note below that clock. A device that holds a value from at or past these knows the writer never saw it.
   */
  seen: number[];
  /** The fields set on this copy after it was written, or by the person who moved it here. */
  own: EntryDataField[];
  /** The documents the note left for, as its leave marks said. */
  to: CopyHome[];
  at: number;
  /**
   * Written by a device that moved the note back into this document while its old copy was still there
   * (tombstoneKey): what that copy held went down to no copy first. The fields set on it, and the values carried
   * over into it, wait beside the tombstone as late fields.
   */
  unsettled: boolean;
}

/** The key of a moved note's map that holds its MoveLink. No entry field starts with "~". */
export const FROM_KEY = "~from";

const DELETED = "~d~";
const LEAVING = "~m~";
const MOVED = "~x~";
const UNSETTLED = "~u~";
const LATE = "~f~";

/** A delete mark's key names the copy that was deleted, as a tombstone's names the copy that left. */
export const deleteMarkKey = (id: string, item: ItemRef): string => `${DELETED}${id}~${item[0]}~${item[1]}`;
export const leaveMarkKey = (id: string, to: CopyHome): string =>
  `${LEAVING}${id}~${to.tableId}~${to.confidential ? 1 : 0}`;
/**
 * A tombstone's key names the copy that left, so each copy of a note that ever left a document has its own: a note
 * that comes back and leaves again keeps both. The server's has one key and a device's (`unsettled`) another, so a
 * device that takes away a copy the server took away already never overwrites what the server wrote of it.
 */
export const tombstoneKey = (id: string, item: ItemRef, unsettled = false): string =>
  `${unsettled ? UNSETTLED : MOVED}${id}~${item[0]}~${item[1]}`;
/**
 * A late field's key names the value it holds, by that value's item in the copy it was set on: every device that
 * speaks for a value writes its own key, and none overwrites what another said.
 */
export const lateKey = (id: string, field: EntryDataField, seen: ItemRef): string =>
  `${LATE}${id}~${field}~${seen[0]}~${seen[1]}`;
/** What every late-field key of one note starts with. */
export const lateKeyPrefix = (id: string): string => `${LATE}${id}~`;

/** The largest marker the server keeps, as JSON, and the most marks and tombstones it keeps in a document. */
export const MARKER_LIMITS = Object.freeze({ bytes: 1_024, perDocument: 1_000 });

/** The most clients a tombstone lists: more people than ever edit one note. */
const MAX_SEEN = 24;
/** The most documents a tombstone says its note left for: one for each move made at the same time. */
const MAX_LEFT_FOR = 4;

export type MarkerKey =
  | { kind: "deleted" | "moved"; id: string; item: ItemRef; unsettled?: boolean }
  | { kind: "leaving"; id: string; to: CopyHome }
  | { kind: "late"; id: string; field: EntryDataField; seen: ItemRef };

const DATA_FIELDS: ReadonlySet<string> = new Set<string>(ENTRY_DATA_FIELDS);

/** Whether a key of the entries map is a marker's, or was meant as one: not a note's. */
export const isMarkerKey = (key: string): boolean => key.startsWith("~");

/** What a marker key says, or null for a key that is no marker's. */
export function parseMarkerKey(key: string): MarkerKey | null {
  if (key.startsWith(DELETED) || key.startsWith(MOVED) || key.startsWith(UNSETTLED)) {
    const kind = key.startsWith(DELETED) ? "deleted" : "moved";
    const unsettled = key.startsWith(UNSETTLED);
    const [id, client, clock, ...rest] = key.slice(3).split("~");
    const item: ItemRef = [Number(client), Number(clock)];
    if (!isId(id) || rest.length || !isCount(item[0]) || !isCount(item[1])) return null;
    // Only the one spelling of a key counts: a second one would be a second marker for the same copy.
    if (key !== (kind === "deleted" ? deleteMarkKey(id, item) : tombstoneKey(id, item, unsettled))) return null;
    return unsettled ? { kind, id, item, unsettled } : { kind, id, item };
  }
  if (key.startsWith(LEAVING)) {
    const [id, tableId, flag, ...rest] = key.slice(LEAVING.length).split("~");
    if (!isId(id) || !isId(tableId) || (flag !== "0" && flag !== "1") || rest.length) return null;
    return { kind: "leaving", id, to: { tableId, confidential: flag === "1" } };
  }
  if (!key.startsWith(LATE)) return null;
  const [id, field, client, clock, ...rest] = key.slice(LATE.length).split("~");
  const seen: ItemRef = [Number(client), Number(clock)];
  if (!isId(id) || field === undefined || !DATA_FIELDS.has(field) || rest.length) return null;
  if (!isCount(seen[0]) || !isCount(seen[1]) || key !== lateKey(id, field as EntryDataField, seen)) return null;
  return { kind: "late", id, field: field as EntryDataField, seen };
}

/** The note a key of the entries map is about: the note's own key, or a marker's. */
export function entryIdOfKey(key: string): string | null {
  if (key.startsWith("~")) return parseMarkerKey(key)?.id ?? null;
  return isId(key) ? key : null;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function itemRef(v: unknown): ItemRef | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const [client, clock] = v as unknown[];
  return isCount(client) && isCount(clock) ? [client, clock] : null;
}

export const sameItem = (a: ItemRef | null, b: ItemRef | null): boolean =>
  a !== null && b !== null && a[0] === b[0] && a[1] === b[1];

export const sameHome = (a: CopyHome, b: CopyHome): boolean =>
  a.tableId === b.tableId && a.confidential === b.confidential;

export const sameOrigin = (a: EntryOrigin, b: EntryOrigin): boolean => sameHome(a, b) && sameItem(a.item, b.item);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function entryOrigin(v: unknown): EntryOrigin | null {
  if (!isObject(v)) return null;
  const tableId = own(v, "t");
  const confidential = own(v, "c");
  const item = itemRef(own(v, "i"));
  if (!isId(tableId) || typeof confidential !== "boolean" || !item) return null;
  return { tableId, confidential, item };
}

const originJson = (o: EntryOrigin): Record<string, unknown> => ({ t: o.tableId, c: o.confidential, i: [...o.item] });

function dataFields(v: unknown): EntryDataField[] {
  return [...new Set(Array.isArray(v) ? v.filter((f): f is EntryDataField => DATA_FIELDS.has(f as string)) : [])];
}

const time = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function normalizeMoveLink(v: unknown): MoveLink | null {
  const origin = entryOrigin(v);
  if (!origin) return null;
  return { ...origin, own: dataFields(own(v as Record<string, unknown>, "o")) };
}

export const moveLinkJson = (link: MoveLink): Record<string, unknown> => ({
  ...originJson(link),
  ...(link.own.length ? { o: [...link.own] } : {}),
});

export function normalizeLeaveMark(v: unknown): LeaveMark | null {
  if (!isObject(v)) return null;
  const item = itemRef(own(v, "i"));
  return item && { item, at: time(own(v, "a")) };
}

export const leaveMarkJson = (mark: LeaveMark): Record<string, unknown> => ({ i: [...mark.item], a: mark.at });

export function normalizeDeleteMark(v: unknown): DeleteMark | null {
  if (!isObject(v)) return null;
  const item = itemRef(own(v, "i"));
  if (!item) return null;
  return { item, from: entryOrigin(own(v, "p")), at: time(own(v, "a")) };
}

export const deleteMarkJson = (mark: DeleteMark): Record<string, unknown> => ({
  i: [...mark.item],
  ...(mark.from ? { p: originJson(mark.from) } : {}),
  a: mark.at,
});

function leftFor(v: unknown): CopyHome[] {
  const out: CopyHome[] = [];
  for (const raw of Array.isArray(v) ? (v.slice(0, MAX_LEFT_FOR) as unknown[]) : []) {
    if (!Array.isArray(raw) || raw.length !== 2) continue;
    const [tableId, confidential] = raw as unknown[];
    if (isId(tableId) && typeof confidential === "boolean") out.push({ tableId, confidential });
  }
  return out;
}

export function normalizeTombstone(v: unknown, unsettled = false): Tombstone | null {
  if (!isObject(v)) return null;
  const item = itemRef(own(v, "i"));
  if (!item) return null;
  const pairs = own(v, "s");
  const seen: number[] = [];
  if (Array.isArray(pairs)) {
    for (let k = 0; k + 1 < pairs.length && k < MAX_SEEN * 2; k += 2) {
      const [client, clock] = [pairs[k] as unknown, pairs[k + 1] as unknown];
      if (isCount(client) && isCount(clock)) seen.push(client, clock);
    }
  }
  return {
    item,
    from: entryOrigin(own(v, "p")),
    seen,
    own: dataFields(own(v, "o")),
    to: leftFor(own(v, "d")),
    at: time(own(v, "a")),
    unsettled,
  };
}

export const tombstoneJson = (tomb: Tombstone): Record<string, unknown> => ({
  i: [...tomb.item],
  ...(tomb.from ? { p: originJson(tomb.from) } : {}),
  s: tomb.seen.slice(0, MAX_SEEN * 2),
  ...(tomb.own.length ? { o: [...tomb.own] } : {}),
  ...(tomb.to.length ? { d: tomb.to.slice(0, MAX_LEFT_FOR).map((h) => [h.tableId, h.confidential]) } : {}),
  a: tomb.at,
});

/** A late field as it is stored: the copy the value was set on, and the value. */
export interface LateField {
  item: ItemRef;
  value: unknown;
  /**
   * The copy held the value as one carried over into it, not as one set on it: it gives way to whatever still
   * flows down from the copies above.
   */
  carried: boolean;
}

export function normalizeLateField(v: unknown): LateField | null {
  if (!isObject(v) || !Object.hasOwn(v, "v")) return null;
  const item = itemRef(own(v, "i"));
  return item && { item, value: own(v, "v"), carried: own(v, "c") === 1 };
}

export const lateFieldJson = (late: LateField): Record<string, unknown> => ({
  i: [...late.item],
  v: late.value,
  ...(late.carried ? { c: 1 } : {}),
});

/** Whether the writer of a tombstone held the value a client set at this clock. */
export function seenHolds(seen: readonly number[], client: number, clock: number): boolean {
  for (let k = 0; k + 1 < seen.length; k += 2) if (seen[k] === client) return clock < seen[k + 1]!;
  return false;
}
