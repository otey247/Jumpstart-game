// Shared fixtures for the model tests: an in-memory DocSource, workshop setup, replica sync, and seeded randomness.

import * as Y from "yjs";
import {
  compareEntries,
  compareTables,
  docAccess,
  docName,
  entryIdOfKey,
  initMetaDoc,
  initTableDoc,
  materialize,
  mulberry32,
  normalizeEntry,
  parseDocName,
  settleMoves,
  writeTablesRegistry,
  type Access,
  type DocRef,
  type DocSource,
  type Entry,
  type EntryDocs,
  type EntryHome,
  type Grant,
  type Role,
  type Workshop,
} from "@gt/model";

export const WID = "ws_test";
export const SERVER = "server";
export const REMOTE = "remote";

export const grant = (role: Role, tableIds: string[] = [], archived = false, workshopId = WID): Grant => ({
  workshopId,
  role,
  tableIds,
  archived,
});

/** Documents in memory, opened on first use, with access from docAccess and the store's grant. */
export class DocStore implements DocSource {
  readonly docs = new Map<string, Y.Doc>();
  /** Names of documents to report as not open. */
  readonly closed = new Set<string>();
  /** Called with every document the store creates, before anything is written to it. */
  readonly onOpen: Array<(doc: Y.Doc, name: string) => void> = [];
  constructor(public grant: Grant) {}

  /** The named document, created on first use. */
  open(name: string): Y.Doc {
    let d = this.docs.get(name);
    if (!d) {
      d = new Y.Doc();
      this.docs.set(name, d);
      for (const fn of this.onOpen) fn(d, name);
    }
    return d;
  }

  doc(ref: DocRef): Y.Doc | null {
    const name = docName(ref);
    return this.closed.has(name) ? null : this.open(name);
  }

  access(ref: DocRef): Access {
    return docAccess(this.grant, ref);
  }

  /** The document, whatever the access: for test setup as the server would do it. */
  raw(ref: DocRef): Y.Doc {
    return this.open(docName(ref));
  }

  /** Another viewer of the documents this store holds now. */
  as(grant: Grant): DocStore {
    const other = new DocStore(grant);
    for (const [name, d] of this.docs) other.docs.set(name, d);
    return other;
  }
}

export interface SetupTable {
  id: string;
  name: string;
  players?: string[];
}

export const TABLES: SetupTable[] = [
  { id: "t_a", name: "Table A", players: ["Ana", "Ben", "Cy"] },
  { id: "t_b", name: "Table B", players: ["Dee", "Eli"] },
  { id: "t_c", name: "Table C" },
];

/** Write a workshop's starting documents into a store, as the server does on create. */
export function seedWorkshop(store: DocStore, tables: SetupTable[] = TABLES, workshopId = WID): void {
  initMetaDoc(
    store.raw({ kind: "meta", workshopId }),
    { client: "Northwind", date: "2026-12-11", session: "current-state", createdAt: "2026-12-11T08:00:00.000Z" },
    SERVER,
  );
  writeTablesRegistry(
    store.raw({ kind: "tables", workshopId }),
    tables.map((t, i) => ({ id: t.id, name: t.name, position: i })),
    SERVER,
  );
  for (const t of tables)
    initTableDoc(store.raw({ kind: "table", workshopId, tableId: t.id }), { players: t.players ?? [] }, SERVER);
}

export const view = (store: DocSource, workshopId = WID): Workshop => materialize(store, { workshopId, updatedAt: "" });

/** A workshop in a form two equal workshops share: no local timestamp, sorted, plain objects. */
export function canon(w: Workshop): unknown {
  return JSON.parse(
    JSON.stringify({
      ...w,
      updatedAt: "",
      tables: [...w.tables].sort(compareTables),
      entries: [...w.entries].sort(compareEntries),
      spotlights: Object.fromEntries(Object.entries(w.spotlights).sort(([a], [b]) => (a < b ? -1 : 1))),
    }),
  );
}

/**
 * Exchange every missing update between two replicas' documents, as the server relay would: only documents
 * both viewers may open travel.
 */
export function sync(a: DocStore, b: DocStore): void {
  const names = new Set([...a.docs.keys(), ...b.docs.keys()]);
  for (const name of names) {
    const ref = parseDocName(name);
    if (!ref || a.access(ref) === "none" || b.access(ref) === "none") continue;
    const da = a.open(name);
    const db = b.open(name);
    const toB = Y.encodeStateAsUpdate(da, Y.encodeStateVector(db));
    const toA = Y.encodeStateAsUpdate(db, Y.encodeStateVector(da));
    Y.applyUpdate(db, toB, REMOTE);
    Y.applyUpdate(da, toA, REMOTE);
  }
}

/** Every entry document a store holds, as the passes that finish a move read them, and the notes they speak of. */
export function entryDocsOf(store: DocStore, workshopId = WID): { docs: EntryDocs; ids: Set<string> } {
  const byHome = new Map<string, Y.Doc>();
  const homes: EntryHome[] = [];
  const ids = new Set<string>();
  const key = (home: EntryHome): string => `${home.tableId} ${home.confidential}`;
  for (const [name, doc] of [...store.docs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const ref = parseDocName(name);
    if (!ref || ref.workshopId !== workshopId || (ref.kind !== "table" && ref.kind !== "private")) continue;
    const home: EntryHome = { tableId: ref.tableId!, confidential: ref.kind === "private" };
    homes.push(home);
    byHome.set(key(home), doc);
    for (const k of doc.getMap("entries").keys()) {
      const id = entryIdOfKey(k);
      if (id !== null) ids.add(id);
    }
  }
  return { docs: { homes, doc: (home) => byHome.get(key(home)) ?? null }, ids };
}

/**
 * Finish every move and delete as the server does, on a replica that holds every document: fold, take old copies
 * away, apply late fields. The writes carry the server's origin.
 */
export function settle(
  store: DocStore,
  workshopId = WID,
  opts: { now?: number; markers?: number; stale?: (id: string) => boolean } = {},
): void {
  const { docs, ids } = entryDocsOf(store, workshopId);
  settleMoves(docs, ids, SERVER, opts);
}

/** Record every update a document emits, with its origin. */
export function watch(doc: Y.Doc): Array<{ origin: unknown }> {
  const seen: Array<{ origin: unknown }> = [];
  doc.on("update", (_update: Uint8Array, origin: unknown) => seen.push({ origin }));
  return seen;
}

export interface Rng {
  next(): number;
  int(n: number): number;
  pick<T>(list: readonly T[]): T;
  chance(p: number): boolean;
}

export function rng(seed: number): Rng {
  const next = mulberry32(seed);
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (list) => list[Math.floor(next() * list.length)]!,
    chance: (p) => next() < p,
  };
}

export const iso = (ms: number): string => new Date(ms).toISOString();
export const BASE_TIME = Date.parse("2026-12-11T09:00:00.000Z");

/** A note as the documents give it back: normalized, at BASE_TIME unless given. */
export function entry(fields: Partial<Entry> & Pick<Entry, "id" | "table">): Entry {
  const e = normalizeEntry(
    { at: iso(BASE_TIME), session: "current-state", text: `Note ${fields.id}`, ...fields },
    { requireId: true },
  );
  if (!e) throw new Error(`Not a valid test entry: ${fields.id}`);
  return e;
}
