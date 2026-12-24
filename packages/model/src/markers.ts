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

/** On a moved note, under FROM_KEY: the copy it was moved from, and which move that was. */
export interface MoveLink extends EntryOrigin {
  move: ItemRef;
  /** One more than the count of any copy of the note its mover saw: a move stands over the ones it was made after. */
  count: number;
  /**
   * The moves before this one that the note went through, the latest first. Someone who cannot open every document in
   * between knows by them which of the copies they can see this one came from, and where it has been since.
   */
  path: ItemRef[];
  /**
   * The other copies of the note its mover saw, which this one takes the place of too: several people had moved the
   * note at once. Like the first, each counts only with a leave mark of this move beside it.
   */
  also: EntryOrigin[];
}

/**
 * In the document a note is moved out of, under a key that names the copy that is leaving, the document it leaves
 * for and the move. A copy's link counts only with this beside the copy it names, so nobody moves a note out of a
 * document they cannot write. Two people who move one note at once each leave their own, wherever they move it.
 *
 * A move is named by an item of its own in the document it leaves: the device's client id there, and the clock it
 * had. No two moves of a note have the same.
 */
export interface LeaveMark {
  item: ItemRef;
  at: number;
  /** The server says this no longer hides the note: it is not in that document (CopyDeparture). */
  over: boolean;
}

/** A document a copy of a note left for. */
export interface CopyDeparture extends CopyHome {
  move: ItemRef;
  /**
   * The server says the note is no longer there, or never arrived, and is in a public document. Until it does, a
   * reader who cannot open that document shows no other copy of the note: it may have been marked confidential.
   */
  over: boolean;
}

/** A note deleted on purpose, in the document it was deleted from. */
export interface DeleteMark {
  item: ItemRef;
  /** The copy the deleted note had been moved from, when it was a moved note. */
  from: MoveLink | null;
  at: number;
  /** Which life of the note was deleted (LIFE_KEY): the delete takes every copy of that life, or of an earlier one. */
  life: number;
}

/** A copy of a note that is gone while the note lives on: it left for another document, or gave way to another copy. */
export interface Tombstone {
  item: ItemRef;
  /** The copy this one had been moved from, when it was itself a moved note. */
  from: MoveLink | null;
  /**
   * What the writer held of the note's fields when it left, as [client, clock] pairs: every value that client set on
   * the note below that clock. A device that holds a value from at or past these knows the writer never saw it.
   */
  seen: number[];
  /** The documents the note left for, as its leave marks said. */
  to: CopyDeparture[];
  at: number;
  /** Which life of the note the copy was of (LIFE_KEY). */
  life: number;
  /**
   * The highest version of a value the copy held (ydoc.ts, versionOf). Whoever sets a field of the note once this copy
   * is gone goes past it, even before the document that took its values over has reached them.
   */
  version: number;
  /**
   * Written by whoever saw the copy give way to another one in its own document (tombstoneKey), before the server
   * carried on what it held: what it held that the other copy did not waits beside the tombstone as late fields.
   */
  unsettled: boolean;
}

/** The key of a moved note's map that holds its MoveLink. No entry field starts with "~". */
export const FROM_KEY = "~from";

/**
 * The key of a note's map that holds which life of the note it is: a note written again after it was deleted is one
 * life on from the one that was deleted, and a moved note keeps the life of the copy it was moved from. No key is
 * the first life.
 */
export const LIFE_KEY = "~life";

const DELETED = "~d~";
const LEAVING = "~m~";
const MOVED = "~x~";
const UNSETTLED = "~u~";
const LATE = "~f~";

/** A delete mark's key names the copy that was deleted, as a tombstone's names the copy that left. */
export const deleteMarkKey = (id: string, item: ItemRef): string => `${DELETED}${id}~${item[0]}~${item[1]}`;
export const leaveMarkKey = (id: string, item: ItemRef, to: CopyHome, move: ItemRef): string =>
  `${LEAVING}${id}~${to.tableId}~${to.confidential ? 1 : 0}~${item[0]}~${item[1]}~${move[0]}~${move[1]}`;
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
export const MARKER_LIMITS = Object.freeze({ bytes: 2_048, perDocument: 1_000 });

/** The most clients a tombstone lists: more people than ever edit one note. */
const MAX_SEEN = 24;
/** The most documents a tombstone says its note left for; the leave marks of any others stay beside it. */
export const MAX_LEFT_FOR = 4;
/** The most earlier moves a link lists: the latest ones. */
const MAX_PATH = 6;
/** The most other copies a move takes along; the server settles any others with the moved note as it finds them. */
export const MAX_ALSO = 3;
/** The highest life or version read: what no honest note reaches, and far below what JSON holds exactly. */
const MAX_COUNT = 2 ** 31;

export type MarkerKey =
  | { kind: "deleted" | "moved"; id: string; item: ItemRef; unsettled?: boolean }
  | { kind: "leaving"; id: string; item: ItemRef; to: CopyHome; move: ItemRef }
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
    const [id, tableId, flag, client, clock, by, of, ...rest] = key.slice(LEAVING.length).split("~");
    const item: ItemRef = [Number(client), Number(clock)];
    const move: ItemRef = [Number(by), Number(of)];
    if (!isId(id) || !isId(tableId) || (flag !== "0" && flag !== "1") || rest.length) return null;
    const to: CopyHome = { tableId, confidential: flag === "1" };
    if (![...item, ...move].every(isCount) || key !== leaveMarkKey(id, item, to, move)) return null;
    return { kind: "leaving", id, item, to, move };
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

const time = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A stored count (a life, a version) as it reads: 0 for anything that is not one. */
export const readCount = (v: unknown): number => (isCount(v) ? Math.min(v, MAX_COUNT) : 0);

export function normalizeMoveLink(v: unknown): MoveLink | null {
  const origin = entryOrigin(v);
  const move = origin && itemRef(own(v as Record<string, unknown>, "m"));
  if (!origin || !move) return null;
  const raw = own(v as Record<string, unknown>, "u");
  const path = (Array.isArray(raw) ? raw.slice(0, MAX_PATH) : []).map(itemRef).filter((m) => m !== null);
  const others = own(v as Record<string, unknown>, "o");
  const also = (Array.isArray(others) ? others.slice(0, MAX_ALSO) : []).map(entryOrigin).filter((o) => o !== null);
  return { ...origin, move, count: readCount(own(v as Record<string, unknown>, "n")), path, also };
}

export const moveLinkJson = (link: MoveLink): Record<string, unknown> => ({
  ...originJson(link),
  m: [...link.move],
  n: link.count,
  ...(link.path.length ? { u: link.path.slice(0, MAX_PATH).map((m) => [...m]) } : {}),
  ...(link.also.length ? { o: link.also.slice(0, MAX_ALSO).map(originJson) } : {}),
});

export function normalizeLeaveMark(v: unknown): LeaveMark | null {
  if (!isObject(v)) return null;
  const item = itemRef(own(v, "i"));
  return item && { item, at: time(own(v, "a")), over: own(v, "o") === 1 };
}

export const leaveMarkJson = (mark: LeaveMark): Record<string, unknown> => ({
  i: [...mark.item],
  a: mark.at,
  ...(mark.over ? { o: 1 } : {}),
});

export function normalizeDeleteMark(v: unknown): DeleteMark | null {
  if (!isObject(v)) return null;
  const item = itemRef(own(v, "i"));
  if (!item) return null;
  return { item, from: normalizeMoveLink(own(v, "p")), at: time(own(v, "a")), life: readCount(own(v, "l")) };
}

export const deleteMarkJson = (mark: DeleteMark): Record<string, unknown> => ({
  i: [...mark.item],
  ...(mark.from ? { p: moveLinkJson(mark.from) } : {}),
  a: mark.at,
  ...(mark.life ? { l: mark.life } : {}),
});

function leftFor(v: unknown): CopyDeparture[] {
  const out: CopyDeparture[] = [];
  for (const raw of Array.isArray(v) ? (v.slice(0, MAX_LEFT_FOR) as unknown[]) : []) {
    if (!Array.isArray(raw) || raw.length < 4 || raw.length > 5) continue;
    const [tableId, confidential, by, of, over] = raw as unknown[];
    const move = itemRef([by, of]);
    if (move && isId(tableId) && typeof confidential === "boolean")
      out.push({ tableId, confidential, move, over: over === 1 });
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
    from: normalizeMoveLink(own(v, "p")),
    seen,
    to: leftFor(own(v, "d")),
    at: time(own(v, "a")),
    life: readCount(own(v, "l")),
    version: readCount(own(v, "n")),
    unsettled,
  };
}

export const tombstoneJson = (tomb: Tombstone): Record<string, unknown> => ({
  i: [...tomb.item],
  ...(tomb.from ? { p: moveLinkJson(tomb.from) } : {}),
  s: tomb.seen.slice(0, MAX_SEEN * 2),
  ...(tomb.to.length
    ? { d: tomb.to.slice(0, MAX_LEFT_FOR).map((h) => [h.tableId, h.confidential, ...h.move, ...(h.over ? [1] : [])]) }
    : {}),
  a: tomb.at,
  ...(tomb.life ? { l: tomb.life } : {}),
  ...(tomb.version ? { n: tomb.version } : {}),
});

/** A late field as it is stored: the copy the value was set on, and the value. */
export interface LateField {
  item: ItemRef;
  value: unknown;
  /** The value's version (ydoc.ts, versionOf): it goes into the note unless the note holds a later one. */
  version: number;
}

export function normalizeLateField(v: unknown): LateField | null {
  if (!isObject(v) || !Object.hasOwn(v, "v")) return null;
  const item = itemRef(own(v, "i"));
  return item && { item, value: own(v, "v"), version: readCount(own(v, "n")) };
}

export const lateFieldJson = (late: LateField): Record<string, unknown> => ({
  i: [...late.item],
  v: late.value,
  n: late.version,
});

/** Whether the writer of a tombstone held the value a client set at this clock. */
export function seenHolds(seen: readonly number[], client: number, clock: number): boolean {
  for (let k = 0; k + 1 < seen.length; k += 2) if (seen[k] === client) return clock < seen[k + 1]!;
  return false;
}
