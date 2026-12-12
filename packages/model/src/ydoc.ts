// The layout of a workshop's Yjs documents (docs/architecture.md, "Realtime documents"), with a reader and
// writers for each part. Every reader normalizes what it finds: any scribe can write any value into a
// document they may write. Writers store fresh copies of arrays and objects, because Yjs keeps a JSON value
// by reference and a caller changing it later would change the document silently.

import * as Y from "yjs";
import { CHALLENGE, DEFAULT_SESSION, isSessionId, type SessionId } from "@gt/content";
import { normalizeClock } from "./clock.ts";
import type { DocKind, DocRef } from "./docs.ts";
import { isId } from "./ids.ts";
import {
  FROM_KEY,
  deleteMarkJson,
  deleteMarkKey,
  leaveMarkJson,
  leaveMarkKey,
  moveLinkJson,
  normalizeDeleteMark,
  normalizeLeaveMark,
  normalizeMoveLink,
  normalizeTombstone,
  parseMarkerKey,
  sameItem,
  tombstoneKey,
  type CopyHome,
  type DeleteMark,
  type ItemRef,
  type LeaveMark,
  type MoveLink,
  type Tombstone,
} from "./markers.ts";
import {
  ENTRY_FIELDS,
  blanksIn,
  compareEntries,
  fitChallenge,
  fitUseCase,
  normalizeBanner,
  normalizeEntry,
  normalizePlayers,
  normalizeSpotlight,
  normalizeSuggestion,
  normalizeTableName,
} from "./normalize.ts";
import { LIMITS, cleanLine, isRecord, isoDate, isoTime, num, own } from "./text.ts";
import { EPOCH_ISO, nowIso, timeNow, todayIso } from "./time.ts";
import type {
  Banner,
  Entry,
  EntryDataField,
  RoomClock,
  Spotlight,
  SpotlightPlay,
  SpotlightSettingField,
  Suggestion,
  Table,
} from "./types.ts";

/** The transaction origin of this device's own writes. Any other origin is a remote change. */
export const LOCAL_ORIGIN = "local";

/** Top-level map names. */
export const MAP = Object.freeze({
  workshop: "workshop",
  challenge: "challenge",
  tables: "tables",
  clock: "clock",
  banner: "banner",
  table: "table",
  entries: "entries",
  suggestions: "suggestions",
  spotlight: "spotlight",
} as const);

/** The maps each kind of document holds. */
export const DOC_MAPS: Readonly<Record<DocKind, readonly string[]>> = Object.freeze({
  meta: [MAP.workshop, MAP.challenge],
  tables: [MAP.tables],
  live: [MAP.clock, MAP.banner],
  table: [MAP.table, MAP.entries],
  private: [MAP.entries, MAP.suggestions],
  spotlight: [MAP.spotlight],
});

export const challengeKey = (line: number, blank: number): string => `front.${line}.${blank}`;
export const useCaseKey = (line: number, blank: number): string => `useCase.${line}.${blank}`;

type AnyMap = Y.Map<unknown>;
const mapOf = (doc: Y.Doc, name: string): AnyMap => doc.getMap<unknown>(name);

/**
 * A JSON object as Yjs stores one: not an array, binary data, a shared type, or a document. Its prototype can
 * be anything: lib0 decodes a "__proto__" key by assignment, so the device that first receives such an object
 * holds it with another prototype, and one that receives it re-encoded holds a plain object. Reading only its
 * own fields gives every device the same value.
 */
function isJsonObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v) || ArrayBuffer.isView(v)) return false;
  return !(v instanceof Y.AbstractType) && !(v instanceof Y.Doc);
}

/** Whether a stored value is a record: a nested Y.Map, or a JSON object a client wrote instead. */
const isStoredRecord = (v: unknown): boolean => v instanceof Y.Map || isJsonObject(v);

/**
 * The given fields of a stored record, or null when the value is not one (text, an array, binary data, or
 * another shared type such as Y.Text). Fields are read one by one and never through toJSON: any scribe can
 * nest maps thousands deep, and a recursive read of that would exhaust the stack on every device that
 * opens the document. Only a JSON object's own fields count (see isJsonObject).
 */
/**
 * The key of a note's map that holds a value carried over into a field from the copy the note was moved out of
 * (moves.ts). No entry field starts with "~".
 */
export const carryKey = (field: string): string => `~c~${field}`;

/**
 * Whether someone set a field on this copy of a note after the copy was written. Yjs gives the fields a map is
 * created with no origin, and every later set of a key the one it replaces. A field the map lacks counts as set.
 */
export function fieldSetHere(map: Y.Map<unknown>, field: string): boolean {
  const item = map._map.get(field);
  return !item || item.deleted || item.origin !== null;
}

/**
 * What a note's map holds in a field: the value someone set on this copy, or, where nobody did, the value carried
 * over from the copy the note was moved out of, or the one the copy was written with. A carried value never
 * replaces the field's own, so an edit to this copy always wins over it, whichever was written first.
 */
export function heldValue(map: Y.Map<unknown>, field: string): unknown {
  if (!fieldSetHere(map, field) && map.has(carryKey(field))) return map.get(carryKey(field));
  return map.get(field);
}

/** Set a field of a note's map, unless the map holds that value in it already. */
function setHeld(map: AnyMap, field: string, value: unknown): boolean {
  if (sameValue(heldValue(map, field), value)) return false;
  map.set(field, copyJson(value));
  return true;
}

function fieldsOf(v: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (v instanceof Y.Map) return Object.fromEntries(fields.map((f) => [f, heldValue(v, f)]));
  if (!isJsonObject(v)) return null;
  return Object.fromEntries(fields.map((f) => [f, own(v, f)]));
}

/** Equality for the JSON values the documents hold. Shared types are never equal to a JSON value. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isJsonObject(a) && isJsonObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => sameValue(a[k], b[k]));
  }
  return false;
}

/** A deep copy of a JSON value, so the document never shares structure with its caller. */
function copyJson<T>(v: T): T {
  if (Array.isArray(v)) return v.map(copyJson) as T;
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copyJson(x)])) as T;
  return v;
}

/** Set a key only when its value changes, so unchanged fields create no update and keep their last writer. */
function setIfChanged(map: AnyMap, key: string, value: unknown): boolean {
  if (sameValue(map.get(key), value)) return false;
  map.set(key, copyJson(value));
  return true;
}

/** Set a write-on blank. A blank never written reads as "", so clearing one that was never set is no change. */
function setBlank(map: AnyMap, key: string, value: string): boolean {
  if (value === "" && !map.has(key)) return false;
  return setIfChanged(map, key, value);
}

/** Write a group of fields together, changed or not (see SPOTLIGHT_PLAY_FIELDS and writeClock). */
function setAll(map: AnyMap, record: Record<string, unknown>, keys: readonly string[]): void {
  for (const k of keys) map.set(k, copyJson(record[k]));
}

const transact = (doc: Y.Doc, fn: () => void, origin: unknown): void => {
  doc.transact(fn, origin);
};

// ---------------------------------------------------------------- meta: workshop and Challenge card

export interface MetaState {
  client: string;
  date: string;
  session: SessionId;
  createdAt: string;
  challenge: { front: string[][] };
}

export interface MetaInit {
  client?: string;
  date?: string;
  session?: string;
  createdAt?: string;
  /** fitLines-shaped values, or nothing for a blank card. */
  challenge?: unknown;
}

/** The workshop fields and the Challenge card's front. */
export function readMeta(doc: Y.Doc): MetaState {
  const w = mapOf(doc, MAP.workshop);
  const c = mapOf(doc, MAP.challenge);
  const createdAt = isoTime(w.get("createdAt")) || EPOCH_ISO;
  const front = CHALLENGE.lines.map((line, i) =>
    Array.from({ length: blanksIn(line.text) }, (_, k) => c.get(challengeKey(i, k))),
  );
  return {
    client: cleanLine(w.get("client"), LIMITS.name),
    // A document always has a date; a damaged one falls back to the day it was created.
    date: isoDate(w.get("date")) || isoDate(createdAt.slice(0, 10)),
    session: isSessionId(w.get("session")) ? (w.get("session") as SessionId) : DEFAULT_SESSION,
    createdAt,
    challenge: { front: fitChallenge(front) },
  };
}

/** Set up a new workshop's meta document. */
export function initMetaDoc(doc: Y.Doc, meta: MetaInit, origin: unknown = LOCAL_ORIGIN): void {
  transact(
    doc,
    () => {
      const w = mapOf(doc, MAP.workshop);
      setIfChanged(w, "client", cleanLine(meta.client, LIMITS.name));
      setIfChanged(w, "date", isoDate(meta.date) || todayIso());
      setIfChanged(w, "session", isSessionId(meta.session) ? meta.session : DEFAULT_SESSION);
      setIfChanged(w, "createdAt", isoTime(meta.createdAt) || nowIso());
      if (meta.challenge !== undefined) {
        const c = mapOf(doc, MAP.challenge);
        fitChallenge(meta.challenge).forEach((line, i) => line.forEach((v, k) => setBlank(c, challengeKey(i, k), v)));
      }
    },
    origin,
  );
}

export function writeMetaField(
  doc: Y.Doc,
  field: "client" | "date" | "session",
  value: string,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(doc, () => setIfChanged(mapOf(doc, MAP.workshop), field, value), origin);
}

export function writeChallengeBlank(
  doc: Y.Doc,
  line: number,
  blank: number,
  value: string,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(doc, () => setBlank(mapOf(doc, MAP.challenge), challengeKey(line, blank), value), origin);
}

/** Whether (line, blank) is a blank of a write-on card. */
export const isBlankOf = (lines: ReadonlyArray<{ text: string }>, line: number, blank: number): boolean =>
  Number.isInteger(line) &&
  Number.isInteger(blank) &&
  line >= 0 &&
  blank >= 0 &&
  line < lines.length &&
  blank < blanksIn(lines[line]!.text);

// ---------------------------------------------------------------- tables registry

export interface RegistryTable {
  id: string;
  name: string;
  position: number;
}

const compareRegistry = (a: RegistryTable, b: RegistryTable): number =>
  a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const REGISTRY_FIELDS = ["name", "position"] as const;

/** The workshop's tables in order. Entries with an invalid id or shape are skipped. */
export function readTablesRegistry(doc: Y.Doc): RegistryTable[] {
  const out: RegistryTable[] = [];
  mapOf(doc, MAP.tables).forEach((v, id) => {
    const raw = fieldsOf(v, REGISTRY_FIELDS);
    if (!raw || !isId(id)) return;
    out.push({ id, name: typeof raw.name === "string" ? raw.name : "", position: num(raw.position, 0) });
  });
  out.sort(compareRegistry);
  return out.map((t, i) => ({ ...t, name: normalizeTableName(t.name, i) }));
}

function assertTableId(id: unknown): asserts id is string {
  if (!isId(id)) throw new Error(`Invalid table id: ${JSON.stringify(id)}`);
}

function upsertTableIn(map: AnyMap, t: { id: string; name?: string; position?: number }): void {
  const existing = map.get(t.id);
  const fields: Record<string, unknown> = {};
  if (t.name !== undefined) fields.name = cleanLine(t.name, LIMITS.name);
  if (t.position !== undefined) fields.position = num(t.position, 0);
  if (existing instanceof Y.Map) {
    for (const [k, v] of Object.entries(fields)) setIfChanged(existing as AnyMap, k, v);
    return;
  }
  const prior = fieldsOf(existing, REGISTRY_FIELDS) ?? {};
  const base = { name: cleanLine(prior.name, LIMITS.name), position: num(prior.position, 0) };
  map.set(t.id, new Y.Map<unknown>(Object.entries({ ...base, ...fields })));
}

/** Make the registry exactly this list (server only). Throws on an invalid id. */
export function writeTablesRegistry(
  doc: Y.Doc,
  tables: ReadonlyArray<{ id: string; name: string; position: number }>,
  origin: unknown = LOCAL_ORIGIN,
): void {
  tables.forEach((t) => assertTableId(t.id));
  transact(
    doc,
    () => {
      const map = mapOf(doc, MAP.tables);
      const keep = new Set(tables.map((t) => t.id));
      for (const id of [...map.keys()]) if (!keep.has(id)) map.delete(id);
      for (const t of tables) upsertTableIn(map, t);
    },
    origin,
  );
}

/** Add a table to the registry or change its name or position (server only). Throws on an invalid id. */
export function upsertRegistryTable(
  doc: Y.Doc,
  table: { id: string; name?: string; position?: number },
  origin: unknown = LOCAL_ORIGIN,
): void {
  assertTableId(table.id);
  transact(doc, () => upsertTableIn(mapOf(doc, MAP.tables), table), origin);
}

export function removeRegistryTable(doc: Y.Doc, id: string, origin: unknown = LOCAL_ORIGIN): void {
  transact(doc, () => mapOf(doc, MAP.tables).delete(id), origin);
}

// ---------------------------------------------------------------- table document: players and use case

export interface TableDocState {
  players: string[];
  useCase: string[][];
}

function readPlayersValue(v: unknown): string[] {
  if (typeof v === "string") {
    try {
      return normalizePlayers(JSON.parse(v));
    } catch {
      return [];
    }
  }
  return normalizePlayers(v);
}

export function readTableDoc(doc: Y.Doc): TableDocState {
  const t = mapOf(doc, MAP.table);
  const useCase = CHALLENGE.back.lines.map((line, i) =>
    Array.from({ length: blanksIn(line.text) }, (_, k) => t.get(useCaseKey(i, k))),
  );
  return { players: readPlayersValue(t.get("players")), useCase: fitUseCase(useCase) };
}

export function writePlayers(doc: Y.Doc, players: readonly string[], origin: unknown = LOCAL_ORIGIN): void {
  transact(doc, () => setIfChanged(mapOf(doc, MAP.table), "players", normalizePlayers(players)), origin);
}

export function writeUseCaseBlank(
  doc: Y.Doc,
  line: number,
  blank: number,
  value: string,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(doc, () => setBlank(mapOf(doc, MAP.table), useCaseKey(line, blank), value), origin);
}

/** Set up a table document with players and a use case. */
export function initTableDoc(
  doc: Y.Doc,
  table: Partial<Pick<Table, "players" | "useCase">>,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(
    doc,
    () => {
      const t = mapOf(doc, MAP.table);
      setIfChanged(t, "players", normalizePlayers(table.players ?? []));
      fitUseCase(table.useCase).forEach((line, i) => line.forEach((v, k) => setBlank(t, useCaseKey(i, k), v)));
    },
    origin,
  );
}

// ---------------------------------------------------------------- entries

/** Where an entry lives: its table, and whether it is in the table's private document. */
export interface EntryHome {
  tableId: string;
  confidential: boolean;
}

/** The document an entry belongs in. */
export const entryDocRef = (workshopId: string, entry: { table: string; confidential: boolean }): DocRef => ({
  kind: entry.confidential ? "private" : "table",
  workshopId,
  tableId: entry.table,
});

/** Entries of one document, ordered. The key is the id; the document decides table and confidentiality. */
export function readEntries(doc: Y.Doc, home: EntryHome): Entry[] {
  const out: Entry[] = [];
  mapOf(doc, MAP.entries).forEach((v, id) => {
    const e = entryFrom(v, id, home);
    if (e) out.push(e);
  });
  return out.sort(compareEntries);
}

function entryFrom(v: unknown, id: string, home: EntryHome): Entry | null {
  const raw = fieldsOf(v, ENTRY_FIELDS);
  if (!raw || !isId(id)) return null;
  return normalizeEntry(
    { ...raw, id, table: home.tableId, confidential: home.confidential },
    { fallbackAt: EPOCH_ISO },
  );
}

export function readEntry(doc: Y.Doc, id: string, home: EntryHome): Entry | null {
  return entryFrom(mapOf(doc, MAP.entries).get(id), id, home);
}

/** Whether the document holds an entry with this id that its readers can read. */
export const hasEntry = (doc: Y.Doc, id: string): boolean => isStoredRecord(mapOf(doc, MAP.entries).get(id));

const entryRecord = (e: Entry): Record<string, unknown> =>
  Object.fromEntries(ENTRY_FIELDS.map((f) => [f, e[f]])) as Record<string, unknown>;

/**
 * Write an entry whole: a new Y.Map, or only the fields that changed on an existing one. A note moved here from
 * another document says where it came from (`from`); the server then finishes the move (moves.ts).
 */
export function writeEntry(
  doc: Y.Doc,
  entry: Entry,
  origin: unknown = LOCAL_ORIGIN,
  from: MoveLink | null = null,
): void {
  if (!isId(entry.id)) throw new Error(`Invalid entry id: ${JSON.stringify(entry.id)}`);
  transact(doc, () => putEntry(mapOf(doc, MAP.entries), entry, from), origin);
}

function putEntry(entries: AnyMap, entry: Entry, from: MoveLink | null): void {
  const record = entryRecord(entry);
  const existing = entries.get(entry.id);
  if (existing instanceof Y.Map) {
    for (const f of ENTRY_FIELDS) setHeld(existing as AnyMap, f, record[f]);
    if (from) setIfChanged(existing as AnyMap, FROM_KEY, moveLinkJson(from));
  } else {
    const fields = Object.entries(record);
    if (from) fields.push([FROM_KEY, moveLinkJson(from)]);
    entries.set(entry.id, new Y.Map<unknown>(fields));
  }
}

/** The item that holds a document's note with this id, in the life it has now; null when it holds no such note. */
export function entryItem(doc: Y.Doc, id: string): ItemRef | null {
  const item = mapOf(doc, MAP.entries)._map.get(id);
  if (!item || item.deleted || !isStoredRecord(item.content.getContent()[0])) return null;
  return [item.id.client, item.id.clock];
}

/** Where a note was moved from, when it says so. */
export function readMoveLink(doc: Y.Doc, id: string): MoveLink | null {
  const v = mapOf(doc, MAP.entries).get(id);
  return v instanceof Y.Map ? normalizeMoveLink(v.get(FROM_KEY)) : null;
}

/** The copy of a note that a move said is leaving this document for `to`, if one did. */
export const readLeaveMark = (doc: Y.Doc, id: string, to: CopyHome): LeaveMark | null =>
  normalizeLeaveMark(mapOf(doc, MAP.entries).get(leaveMarkKey(id, to)));

/** Every document a move said this copy of a note is leaving for, with the key that says so. */
export function leavingFor(doc: Y.Doc, id: string, item: ItemRef): Array<{ key: string; to: CopyHome }> {
  const out: Array<{ key: string; to: CopyHome }> = [];
  mapOf(doc, MAP.entries).forEach((value, key) => {
    if (!key.startsWith("~m~")) return;
    const marker = parseMarkerKey(key);
    if (marker?.kind !== "leaving" || marker.id !== id) return;
    if (sameItem(normalizeLeaveMark(value)?.item ?? null, item)) out.push({ key, to: marker.to });
  });
  return out;
}

/**
 * Say, in the document a note is moved out of, which copy is leaving and where to. Nothing else changes there: the
 * copy stays until the server has finished the move.
 */
export function writeLeaveMark(
  doc: Y.Doc,
  id: string,
  to: CopyHome,
  mark: LeaveMark,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(doc, () => setIfChanged(mapOf(doc, MAP.entries), leaveMarkKey(id, to), leaveMarkJson(mark)), origin);
}

/**
 * The ids of the notes this document says more about than their copies do: a delete mark, a late field that flows
 * down to the note from a copy that left, or a leave mark (the copy here is on its way to another document).
 */
export function markedIds(doc: Y.Doc): string[] {
  const out: string[] = [];
  for (const key of mapOf(doc, MAP.entries).keys()) {
    const marker = key.startsWith("~") ? parseMarkerKey(key) : null;
    if (marker?.kind === "deleted" || marker?.kind === "late" || marker?.kind === "leaving") out.push(marker.id);
  }
  return out;
}

/** The mark a deletion of this note left in the document, if any. */
export function readDeleteMark(doc: Y.Doc, id: string, item: ItemRef): DeleteMark | null {
  const mark = normalizeDeleteMark(mapOf(doc, MAP.entries).get(deleteMarkKey(id, item)));
  return mark && sameItem(mark.item, item) ? mark : null;
}

/** Every delete mark this document holds for a note: one for each copy of it that was deleted here. */
export function deleteMarksOf(doc: Y.Doc, id: string): DeleteMark[] {
  const out: DeleteMark[] = [];
  const prefix = deleteMarkKey(id, [0, 0]).slice(0, -3);
  const entries = mapOf(doc, MAP.entries);
  for (const key of entries.keys()) {
    if (!key.startsWith(prefix)) continue;
    const parsed = parseMarkerKey(key);
    const mark = parsed?.kind === "deleted" && parsed.id === id ? readDeleteMark(doc, id, parsed.item) : null;
    if (mark) out.push(mark);
  }
  return out;
}

/**
 * The tombstone of the copy of a note that left this document, if any. The server's stands over one a device wrote
 * for the same copy, and says every document either says the copy left for.
 */
export function readTombstone(doc: Y.Doc, id: string, item: ItemRef): Tombstone | null {
  const entries = mapOf(doc, MAP.entries);
  const read = (unsettled: boolean): Tombstone | null => {
    const tomb = normalizeTombstone(entries.get(tombstoneKey(id, item, unsettled)), unsettled);
    return tomb && sameItem(tomb.item, item) ? tomb : null;
  };
  const settled = read(false);
  const unsettled = read(true);
  if (!settled || !unsettled) return settled ?? unsettled;
  const to = [...settled.to];
  for (const h of unsettled.to) {
    if (!to.some((t) => t.tableId === h.tableId && t.confidential === h.confidential)) to.push(h);
  }
  return { ...settled, to };
}

/**
 * Set one field of an existing entry. Returns false, writing nothing, when the entry is not in the document
 * (someone deleted or moved it): an edit never brings a deleted note back.
 */
/**
 * Write a note over the copy a document holds, for a viewer who saw the note as `shown`: only the fields in which
 * the note now differs from what they saw are set, and those are set even where this copy already holds the value.
 * What they saw may have flowed down from a copy the note was moved out of (moves.ts); a field they put back to what
 * this copy holds is still a field they set. False when the document holds no map for the note.
 */
export function writeEntryOver(doc: Y.Doc, entry: Entry, shown: Entry, origin: unknown = LOCAL_ORIGIN): boolean {
  const existing = mapOf(doc, MAP.entries).get(entry.id);
  if (!(existing instanceof Y.Map)) return false;
  const record = entryRecord(entry);
  const seen = entryRecord(shown);
  transact(
    doc,
    () => {
      for (const f of ENTRY_FIELDS) {
        if (!sameValue(seen[f], record[f])) (existing as AnyMap).set(f, copyJson(record[f]));
      }
    },
    origin,
  );
  return true;
}

export function updateEntryField<F extends EntryDataField>(
  doc: Y.Doc,
  id: string,
  field: F,
  value: Entry[F],
  origin: unknown = LOCAL_ORIGIN,
): boolean {
  const entries = mapOf(doc, MAP.entries);
  const existing = entries.get(id);
  if (existing instanceof Y.Map) {
    transact(doc, () => setHeld(existing as AnyMap, field, value), origin);
    return true;
  }
  const raw = fieldsOf(existing, ENTRY_FIELDS);
  if (!raw) return false;
  // A plain object where a map belongs: replace it with an entry map of its entry fields, so later edits merge
  // field by field. Values are copied, as every write here is: Yjs refuses objects without a plain prototype.
  const fields = Object.entries({ ...raw, [field]: value })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]): [string, unknown] => [k, copyJson(v)]);
  transact(doc, () => entries.set(id, new Y.Map<unknown>(fields)), origin);
  return true;
}

/** Take a note out of a document without a word: the server's way of removing a copy that is not the note. */
export function removeEntry(doc: Y.Doc, id: string, origin: unknown = LOCAL_ORIGIN): boolean {
  const entries = mapOf(doc, MAP.entries);
  if (!entries.has(id)) return false;
  transact(doc, () => entries.delete(id), origin);
  return true;
}

/**
 * Delete a note on purpose, and say so in the document: the mark names the life of the note that was deleted, so a
 * copy someone moved out of it at the same time is deleted too (moves.ts), and a note written here again is not.
 */
export function deleteEntry(doc: Y.Doc, id: string, origin: unknown = LOCAL_ORIGIN, at: number = timeNow()): boolean {
  const entries = mapOf(doc, MAP.entries);
  if (!entries.has(id)) return false;
  const item = entryItem(doc, id);
  const link = readMoveLink(doc, id);
  transact(
    doc,
    () => {
      entries.delete(id);
      if (!item) return;
      const from = link && { tableId: link.tableId, confidential: link.confidential, item: link.item };
      entries.set(deleteMarkKey(id, item), deleteMarkJson({ item, from, at }));
    },
    origin,
  );
  return true;
}

// ---------------------------------------------------------------- Spotlight

export const SPOTLIGHT_SETTING_FIELDS: readonly SpotlightSettingField[] = Object.freeze([
  "readSeconds",
  "answerSeconds",
]);
/** Written together whenever any of them changes, so concurrent writers converge on one whole state. */
export const SPOTLIGHT_PLAY_FIELDS: readonly (keyof SpotlightPlay)[] = Object.freeze([
  "session",
  "table",
  "game",
  "seed",
  "order",
  "pos",
  "turn",
  "dir",
  "current",
  "phase",
  "running",
  "endsAt",
  "remaining",
  "total",
  "nextLens",
  "buildOn",
  "drawn",
]);
export const SPOTLIGHT_FIELDS: readonly (keyof Spotlight)[] = Object.freeze([
  ...SPOTLIGHT_PLAY_FIELDS,
  ...SPOTLIGHT_SETTING_FIELDS,
]);

const SPOTLIGHT_CARD_FIELDS = ["key", "turn", "at"] as const;

/** A table's Spotlight with its live timer, or null when the table has none. */
export function readSpotlight(doc: Y.Doc, tableId: string): Spotlight | null {
  const map = mapOf(doc, MAP.spotlight);
  if (!map.size) return null;
  const raw = fieldsOf(map, SPOTLIGHT_FIELDS)!;
  // The card on the stage is a JSON value; a map a client wrote instead is read field by field too.
  raw.current = fieldsOf(raw.current, SPOTLIGHT_CARD_FIELDS);
  return normalizeSpotlight(raw, { live: true, table: tableId, fallbackAt: EPOCH_ISO });
}

/** Replace a table's Spotlight, or clear it with null. */
export function writeSpotlight(doc: Y.Doc, sp: Spotlight | null, origin: unknown = LOCAL_ORIGIN): void {
  transact(
    doc,
    () => {
      const map = mapOf(doc, MAP.spotlight);
      if (!sp) {
        for (const k of [...map.keys()]) map.delete(k);
        return;
      }
      setAll(map, sp as unknown as Record<string, unknown>, SPOTLIGHT_FIELDS);
    },
    origin,
  );
}

export function writeSpotlightPlay(doc: Y.Doc, play: SpotlightPlay, origin: unknown = LOCAL_ORIGIN): void {
  transact(
    doc,
    () => setAll(mapOf(doc, MAP.spotlight), play as unknown as Record<string, unknown>, SPOTLIGHT_PLAY_FIELDS),
    origin,
  );
}

export function writeSpotlightSetting(
  doc: Y.Doc,
  field: SpotlightSettingField,
  value: number,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(doc, () => setIfChanged(mapOf(doc, MAP.spotlight), field, value), origin);
}

// ---------------------------------------------------------------- live: room clock and banner

export const CLOCK_FIELDS: readonly (keyof RoomClock)[] = Object.freeze([
  "status",
  "preset",
  "durationMs",
  "callAtMs",
  "baseDurationMs",
  "baseCallAtMs",
  "startedAt",
  "pausedAt",
  "pausedMs",
  "calledAt",
  "round",
]);

/** The room clock; an idle standard round when none was set. */
export function readClock(doc: Y.Doc): RoomClock {
  return normalizeClock(fieldsOf(mapOf(doc, MAP.clock), CLOCK_FIELDS));
}

/** Write the whole clock: its fields only make sense together. */
export function writeClock(doc: Y.Doc, clock: RoomClock, origin: unknown = LOCAL_ORIGIN): void {
  const c = normalizeClock(clock);
  transact(doc, () => setAll(mapOf(doc, MAP.clock), c as unknown as Record<string, unknown>, CLOCK_FIELDS), origin);
}

const BANNER_FIELDS: readonly (keyof Banner)[] = Object.freeze(["text", "by", "at"]);

export function readBanner(doc: Y.Doc): Banner | null {
  return normalizeBanner(fieldsOf(mapOf(doc, MAP.banner), BANNER_FIELDS));
}

/** Show a banner, or take it down with null. */
export function writeBanner(doc: Y.Doc, banner: Banner | null, origin: unknown = LOCAL_ORIGIN): void {
  const b = banner && normalizeBanner(banner);
  transact(
    doc,
    () => {
      const map = mapOf(doc, MAP.banner);
      if (!b) {
        for (const k of [...map.keys()]) map.delete(k);
        return;
      }
      setAll(map, b as unknown as Record<string, unknown>, BANNER_FIELDS);
    },
    origin,
  );
}

// ---------------------------------------------------------------- private: suggestions

const SUGGESTION_FIELDS = ["kind", "text", "name", "at", "status", "entryId", "decidedBy", "decidedAt"] as const;

/** A table's suggestions, oldest first. */
export function readSuggestions(doc: Y.Doc): Suggestion[] {
  const out: Suggestion[] = [];
  mapOf(doc, MAP.suggestions).forEach((v, id) => {
    const raw = fieldsOf(v, SUGGESTION_FIELDS);
    if (!raw || !isId(id)) return;
    const s = normalizeSuggestion({ ...raw, id }, { fallbackAt: EPOCH_ISO });
    if (s) out.push(s);
  });
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Add or replace a suggestion. Throws when it has no id or no text. */
export function writeSuggestion(doc: Y.Doc, suggestion: Suggestion, origin: unknown = LOCAL_ORIGIN): void {
  const s = normalizeSuggestion(suggestion);
  if (!s || !isId(suggestion.id)) throw new Error("A suggestion needs an id and text");
  transact(
    doc,
    () => {
      const map = mapOf(doc, MAP.suggestions);
      const existing = map.get(s.id);
      const record = Object.fromEntries(SUGGESTION_FIELDS.map((f) => [f, s[f]]));
      if (existing instanceof Y.Map) for (const f of SUGGESTION_FIELDS) setIfChanged(existing as AnyMap, f, record[f]);
      else map.set(s.id, new Y.Map<unknown>(Object.entries(record)));
    },
    origin,
  );
}

export interface SuggestionDecision {
  status: Suggestion["status"];
  entryId?: string | null;
  decidedBy: string;
  decidedAt: string;
}

/** Log or dismiss a suggestion (or reopen it with status "new"). False when it is not there. */
export function decideSuggestion(
  doc: Y.Doc,
  id: string,
  d: SuggestionDecision,
  origin: unknown = LOCAL_ORIGIN,
): boolean {
  const raw = fieldsOf(mapOf(doc, MAP.suggestions).get(id), SUGGESTION_FIELDS);
  // Read as readSuggestions does, so a decision never changes when the suggestion was sent.
  const current = raw && normalizeSuggestion({ ...raw, id }, { fallbackAt: EPOCH_ISO });
  if (!current) return false;
  writeSuggestion(
    doc,
    {
      ...current,
      status: d.status,
      entryId: d.status === "logged" && d.entryId && isId(d.entryId) ? d.entryId : null,
      decidedBy: d.status === "new" ? "" : d.decidedBy,
      decidedAt: d.status === "new" ? "" : d.decidedAt,
    },
    origin,
  );
  return true;
}

export function removeSuggestion(doc: Y.Doc, id: string, origin: unknown = LOCAL_ORIGIN): boolean {
  const map = mapOf(doc, MAP.suggestions);
  if (!map.has(id)) return false;
  transact(doc, () => map.delete(id), origin);
  return true;
}
