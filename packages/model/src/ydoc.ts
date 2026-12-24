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
  LIFE_KEY,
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
  readCount,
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
  ENTRY_DATA_FIELDS,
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

const CARRIED = "~c~";

/**
 * The key of a note's map that holds a value carried over into a field from another copy of the note (moves.ts). No
 * entry field starts with "~".
 */
export const carryKey = (field: string): string => `${CARRIED}${field}`;

/** The versions of a note's values, by field; a field that is not listed holds what the note was made with. */
export type FieldVersions = Partial<Record<EntryDataField, number>>;

const isDataField = (field: string): field is EntryDataField =>
  (ENTRY_DATA_FIELDS as readonly string[]).includes(field);

/** The field a key of a note's map holds a value of, its own or one carried over; null for any other key. */
export function fieldOfKey(key: string): EntryDataField | null {
  const field = key.startsWith(CARRIED) ? key.slice(CARRIED.length) : key;
  return isDataField(field) ? field : null;
}

/**
 * A value of a field as a note's map holds it, with its version: a pair, which no field's own value is. Whoever sets
 * a field gives it one version more than the value they saw there, in whichever document that was: of any two values
 * of a field, the one whose writer had seen the other has the higher version. That is how the values of a note's
 * copies compare, across documents no single Yjs transaction covers. A value a note was made with has no version.
 *
 * Both go in one item, not under a key each: Yjs only merges what a field held before into one short item while the
 * values one device typed there follow each other directly.
 */
const versioned = (value: unknown, version: number): unknown => (version > 0 ? [version, value] : value);
const isVersioned = (raw: unknown): raw is [number, unknown] =>
  Array.isArray(raw) && raw.length === 2 && readCount(raw[0]) > 0;

/** The value itself of what a note's map holds under the key of a field. */
export const unversioned = (raw: unknown): unknown => (isVersioned(raw) ? raw[1] : raw);

/** The version of a value in a note's map, while Yjs still has it. One without counts as set once, if it was set. */
export function versionOf(item: Y.Item): number {
  const raw = item.content instanceof Y.ContentAny ? (item.content.getContent()[item.length - 1] as unknown) : null;
  return isVersioned(raw) ? readCount(raw[0]) : item.origin === null ? 0 : 1;
}

/** The version of the value a note's map holds under a key, or held when the map was deleted. */
function versionAt(map: Y.Map<unknown>, key: string): number {
  const item = map._map.get(key);
  return item ? versionOf(item) : 0;
}

/** Set a value in a note's map with its version. */
function setVersion(map: AnyMap, key: string, value: unknown, version: number): void {
  map.set(key, versioned(copyJson(value), version));
}

/** Whether a note's map reads the value carried over into a field, not the field's own. */
function readsCarried(map: Y.Map<unknown>, field: string): boolean {
  if (!map._map.has(carryKey(field))) return false;
  const [carried, held] = [versionAt(map, carryKey(field)), versionAt(map, field)];
  // Yjs gives the fields a map is created with no origin, and every later set of a key the one it replaces.
  return carried > held || (carried === held && map._map.get(field)?.origin === null);
}

/** The key under which a note's map holds the value a field reads as: its own, or the one carried over into it. */
export const heldKey = (map: Y.Map<unknown>, field: string): string =>
  isDataField(field) && readsCarried(map, field) ? carryKey(field) : field;

/**
 * What a note's map holds in a field: of the value set on this copy and the one carried over into it, the later one.
 * A carried value has a key of its own, so it never overwrites what someone sets on the copy at the same time.
 */
export const heldValue = (map: Y.Map<unknown>, field: string): unknown => unversioned(map.get(heldKey(map, field)));

/** The version of what a note's map holds in a field. It reads a deleted map too, while Yjs still has it. */
export const heldVersion = (map: Y.Map<unknown>, field: string): number => versionAt(map, heldKey(map, field));

/** Carry a value over into a copy of a note, unless it holds one as late already. */
export function carryValue(map: AnyMap, field: EntryDataField, value: unknown, version: number): boolean {
  if (heldVersion(map, field) >= version) return false;
  setVersion(map, carryKey(field), value, version);
  return true;
}

/** Set a field of a note's map as its next version. */
function setField(map: AnyMap, field: string, value: unknown, above = 0): void {
  if (isDataField(field)) setVersion(map, field, value, Math.max(above, heldVersion(map, field)) + 1);
  else map.set(field, copyJson(value));
}

/** Set a field of a note's map, unless the map holds that value in it already. */
function setHeld(map: AnyMap, field: string, value: unknown, above = 0): boolean {
  if (sameValue(heldValue(map, field), value)) return false;
  setField(map, field, value, above);
  return true;
}

/**
 * The given fields of a stored record, or null when the value is not one (text, an array, binary data, or
 * another shared type such as Y.Text). Fields are read one by one and never through toJSON: any scribe can
 * nest maps thousands deep, and a recursive read of that would exhaust the stack on every device that
 * opens the document. Only a JSON object's own fields count (see isJsonObject).
 */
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

/** What a new copy of a note starts with besides its fields. */
export interface CopyStart {
  /** The copy it was moved from: the server then finishes the move (moves.ts). */
  from?: MoveLink | null;
  life?: number;
  versions?: FieldVersions;
}

/** A new copy of a note. */
export function newCopy(entry: Entry, start: CopyStart = {}): Y.Map<unknown> {
  const fields: Array<[string, unknown]> = Object.entries(entryRecord(entry)).map(([k, v]) => [
    k,
    versioned(copyJson(v), (isDataField(k) && start.versions?.[k]) || 0),
  ]);
  if (start.from) fields.push([FROM_KEY, moveLinkJson(start.from)]);
  if (start.life) fields.push([LIFE_KEY, start.life]);
  return new Y.Map<unknown>(fields);
}

/** Write an entry whole: a new Y.Map, or only the fields that changed on an existing one. */
export function writeEntry(doc: Y.Doc, entry: Entry, origin: unknown = LOCAL_ORIGIN, start: CopyStart = {}): void {
  if (!isId(entry.id)) throw new Error(`Invalid entry id: ${JSON.stringify(entry.id)}`);
  const entries = mapOf(doc, MAP.entries);
  transact(
    doc,
    () => {
      const existing = entries.get(entry.id);
      if (!(existing instanceof Y.Map)) {
        entries.set(entry.id, newCopy(entry, start));
        return;
      }
      const record = entryRecord(entry);
      for (const f of ENTRY_FIELDS) setHeld(existing as AnyMap, f, record[f]);
    },
    origin,
  );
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

/** Which life of the note the document's copy is of. */
export function readLife(doc: Y.Doc, id: string): number {
  const v = mapOf(doc, MAP.entries).get(id);
  return v instanceof Y.Map ? readCount(v.get(LIFE_KEY)) : 0;
}

/** Every document a move said this copy of a note is leaving for, with the key that says so. */
export function leavingFor(
  doc: Y.Doc,
  id: string,
  item: ItemRef,
): Array<{ key: string; to: CopyHome; move: ItemRef; mark: LeaveMark }> {
  const out: Array<{ key: string; to: CopyHome; move: ItemRef; mark: LeaveMark }> = [];
  mapOf(doc, MAP.entries).forEach((value, key) => {
    if (!key.startsWith("~m~")) return;
    const marker = parseMarkerKey(key);
    if (marker?.kind !== "leaving" || marker.id !== id || !sameItem(marker.item, item)) return;
    const mark = normalizeLeaveMark(value);
    if (mark && sameItem(mark.item, item)) out.push({ key, to: marker.to, move: marker.move, mark });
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
  move: ItemRef,
  mark: LeaveMark,
  origin: unknown = LOCAL_ORIGIN,
): void {
  transact(
    doc,
    () => setIfChanged(mapOf(doc, MAP.entries), leaveMarkKey(id, mark.item, to, move), leaveMarkJson(mark)),
    origin,
  );
}

/** The mark a deletion of this note left in the document, if any. */
export function readDeleteMark(doc: Y.Doc, id: string, item: ItemRef): DeleteMark | null {
  const mark = normalizeDeleteMark(mapOf(doc, MAP.entries).get(deleteMarkKey(id, item)));
  return mark && sameItem(mark.item, item) ? mark : null;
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
  for (const h of unsettled.to) if (!to.some((t) => sameItem(t.move, h.move))) to.push(h);
  return { ...settled, to, from: settled.from ?? unsettled.from };
}

/**
 * Write a note over the copy a document holds, for a viewer who saw the note as `shown`: only the fields in which the note now differs from what they saw are set, and those are set even where
 * this copy already holds the value. What they saw may be held by another copy (moves.ts); a field they put back to
 * what this copy holds is still a field they set. A new value's version is past these. False when the document holds no map for the note.
 */
export function writeEntryOver(
  doc: Y.Doc,
  entry: Entry,
  shown: Entry,
  versions: FieldVersions = {},
  origin: unknown = LOCAL_ORIGIN,
): boolean {
  const existing = mapOf(doc, MAP.entries).get(entry.id);
  if (!(existing instanceof Y.Map)) return false;
  const record = entryRecord(entry);
  const seen = entryRecord(shown);
  transact(
    doc,
    () => {
      for (const f of ENTRY_FIELDS) {
        if (sameValue(seen[f], record[f])) continue;
        setField(existing as AnyMap, f, record[f], isDataField(f) ? versions[f] : 0);
      }
    },
    origin,
  );
  return true;
}

/**
 * Set one field of an existing entry. Returns false, writing nothing, when the entry is not in the document
 * (someone deleted or moved it): an edit never brings a deleted note back.
 */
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
  const life = readLife(doc, id);
  transact(
    doc,
    () => {
      entries.delete(id);
      if (!item) return;
      entries.set(deleteMarkKey(id, item), deleteMarkJson({ item, from: link, at, life }));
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
