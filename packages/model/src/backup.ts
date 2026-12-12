// The offline companion's backup file, both ways (docs/architecture.md, "Backup format"). Plans are plain
// data: the server decides ids and applies them, with the document writes from importDocWrites and
// mergeDocWrites.

import type * as Y from "yjs";
import { GAME, type SessionId } from "@gt/content";
import { docName, type DocRef } from "./docs.ts";
import { newId } from "./ids.ts";
import { compareTables, normalizeOfflineWorkshop, normalizeSpotlight } from "./normalize.ts";
import { isTimedPhase, spotlightTick, spotlightView } from "./spotlight.ts";
import { dict, isRecord, isoTime, own } from "./text.ts";
import { nowIso, timeNow } from "./time.ts";
import type { Entry, OfflineBackup, OfflineWorkshop, Spotlight, Table, TableId, Workshop } from "./types.ts";
import {
  initMetaDoc,
  initTableDoc,
  upsertRegistryTable,
  writeEntry,
  writeSpotlight,
  writeTablesRegistry,
  entryDocRef,
} from "./ydoc.ts";

export const BACKUP_FORMAT = "ground-truth-companion";
export const BACKUP_VERSION = 1;
/** The most an import takes in, well beyond any real workshop. */
export const BACKUP_LIMITS = Object.freeze({ tables: 200, entries: 50_000 });

/**
 * The largest backup file any import reads, on a device or on the server: larger files are refused before they
 * are read. The server takes request bodies up to this size, and a hosted workshop at its bounds exports below it.
 */
export const BACKUP_MAX_BYTES = 32 * 1024 * 1024;

/**
 * What one workshop on the server can hold: fewer tables and notes than the backup format allows. The server
 * enforces these (MAX_TABLES and DEFAULT_WORKSHOP_BOUNDS there say why they are set where they are), and hosted
 * views quote them when they refuse a backup.
 */
export const HOSTED_WORKSHOP_LIMITS: Readonly<{ tables: number; notes: number }> = Object.freeze({
  tables: 50,
  notes: 15_000,
});

/** Why a backup is too large to import, with what a workshop where it would go can hold. */
export const backupTooLargeMessage = (limits: { readonly tables: number; readonly notes: number }): string =>
  `That backup is too large to import. A workshop can have up to ${limits.tables} tables and ${limits.notes.toLocaleString("en-US")} notes.`;

/** The game this app plays, as a backup records it. */
export const GAME_INFO: Readonly<{ name: string; version: string }> = Object.freeze({
  name: GAME.game.name,
  version: GAME.game.version,
});

/** Import problems, with a message a person can act on. */
export const BACKUP_MESSAGES = Object.freeze({
  // The offline companion's own messages (parseImport in companion.html).
  notJson: "That file isn’t valid JSON.",
  notBackup: "That file isn’t a Ground Truth companion backup.",
  newer: "That backup comes from a newer version of the companion. Update the companion, then try again.",
  tooLarge: backupTooLargeMessage({ tables: BACKUP_LIMITS.tables, notes: BACKUP_LIMITS.entries }),
});

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

// ---------------------------------------------------------------- export

/** A table's hosted Spotlight as the offline companion keeps it: stopped, with the time left now. */
function offlineSpotlight(sp: Spotlight, tableId: TableId, now: number): Spotlight {
  const s = spotlightTick(sp, now) ?? sp;
  const view = spotlightView(sp, now);
  return {
    ...s,
    table: tableId,
    order: [...s.order],
    current: s.current && { ...s.current },
    running: false,
    endsAt: 0,
    remaining: isTimedPhase(s.phase) ? view.remaining : s.remaining,
  };
}

/**
 * A hosted workshop as an offline companion backup. Per-table Spotlight becomes the companion's single
 * `spotlight`: the state of the first table, by position, that has one.
 */
export function toOfflineBackup(
  workshop: Workshop,
  game: { name: string; version: string } = GAME_INFO,
  now: number = timeNow(),
): OfflineBackup {
  const tables = [...workshop.tables].sort(compareTables);
  let spotlight: Spotlight | null = null;
  for (const t of tables) {
    const sp = own(workshop.spotlights, t.id);
    if (sp) {
      spotlight = offlineSpotlight(sp, t.id, now);
      break;
    }
  }
  const offline: OfflineWorkshop = {
    id: workshop.id,
    client: workshop.client,
    date: workshop.date,
    session: workshop.session,
    challenge: { front: workshop.challenge.front.map((l) => [...l]) },
    tables: tables.map((t) => ({
      id: t.id,
      name: t.name,
      players: [...t.players],
      useCase: t.useCase.map((l) => [...l]),
    })),
    entries: workshop.entries.map((e) => ({ ...e })),
    spotlight,
    ui: {},
    createdAt: workshop.createdAt,
    // Hosted updatedAt is this device's own and may be unset; the companion expects a time.
    updatedAt: isoTime(workshop.updatedAt) || nowIso(now),
  };
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { name: game.name, version: game.version },
    exportedAt: nowIso(now),
    workshop: offline,
  };
}

// ---------------------------------------------------------------- import

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new BackupError(BACKUP_MESSAGES.notJson);
  }
}

/**
 * Read an uploaded backup: the file's text or its parsed JSON. Accepts the backup format and a bare offline
 * workshop, as the companion does, and returns it normalized. Throws BackupError otherwise.
 */
export function fromOfflineBackup(input: unknown): OfflineWorkshop {
  const data = typeof input === "string" ? parseJson(input) : input;
  const wrapper = isRecord(data) && data.format === BACKUP_FORMAT ? data : null;
  if (wrapper && typeof wrapper.version === "number" && wrapper.version > BACKUP_VERSION)
    throw new BackupError(BACKUP_MESSAGES.newer);
  const raw = wrapper && wrapper.workshop ? wrapper.workshop : data;
  if (!isRecord(raw) || !Array.isArray(raw.entries) || !Array.isArray(raw.tables))
    throw new BackupError(BACKUP_MESSAGES.notBackup);
  if (raw.tables.length > BACKUP_LIMITS.tables || raw.entries.length > BACKUP_LIMITS.entries) {
    throw new BackupError(BACKUP_MESSAGES.tooLarge);
  }
  return normalizeOfflineWorkshop(raw);
}

/** A new hosted workshop from a backup. The server issues the workshop id. */
export interface ImportPlan {
  meta: { client: string; date: string; session: SessionId; createdAt: string; challenge: string[][] };
  /** In backup order, positions 0 to n-1. Ids are kept; a repeated id gets a new one. */
  tables: Table[];
  /** Ids are kept; a repeated id is dropped. An entry on an unknown table goes to the first table. */
  entries: Entry[];
  /** The backup's Spotlight, on its table, stopped. Only tables that have one. */
  spotlights: Record<TableId, Spotlight>;
}

export function planImport(offline: OfflineWorkshop): ImportPlan {
  const tables: Table[] = [];
  const ids = new Set<string>();
  offline.tables.forEach((t) => {
    const id = ids.has(t.id) ? newId("t") : t.id;
    ids.add(id);
    tables.push({
      id,
      name: t.name,
      position: tables.length,
      players: [...t.players],
      useCase: t.useCase.map((l) => [...l]),
    });
  });
  const first = tables[0]!.id;
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const e of offline.entries) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    entries.push({ ...e, table: ids.has(e.table) ? e.table : first });
  }
  const spotlights = dict<Spotlight>();
  const sp = offline.spotlight;
  if (sp && sp.table && ids.has(sp.table)) {
    const live = normalizeSpotlight({ ...sp, running: false, endsAt: 0 }, { live: true, table: sp.table });
    if (live) spotlights[sp.table] = live;
  }
  return {
    meta: {
      client: offline.client,
      date: offline.date,
      session: offline.session,
      createdAt: offline.createdAt,
      challenge: offline.challenge.front.map((l) => [...l]),
    },
    tables,
    entries,
    spotlights,
  };
}

/** What merging a backup into a hosted workshop adds (the offline companion's merge rule). */
export interface MergePlan {
  /** Backup tables that match no table: added after the existing ones. */
  tables: Table[];
  /** Each backup table id to the hosted table its notes go to. */
  tableMap: Record<TableId, TableId>;
  /** Notes to add, on their hosted table. */
  entries: Entry[];
  /** Notes left out because their id already exists. */
  skipped: number;
}

/**
 * Merge a backup into `existing`, which must hold every entry of the workshop, confidential ones included.
 * Each backup table matches an existing table by id, then by name (case-insensitive); unmatched tables are
 * added. Entries whose id already exists are skipped.
 */
export function planMerge(existing: Workshop, offline: OfflineWorkshop): MergePlan {
  const known: Array<{ id: string; name: string }> = existing.tables.map((t) => ({ id: t.id, name: t.name }));
  let position = existing.tables.reduce((max, t) => Math.max(max, t.position + 1), 0);
  const tables: Table[] = [];
  const tableMap = dict<TableId>();
  for (const t of offline.tables) {
    const name = t.name.toLowerCase();
    const match = known.find((x) => x.id === t.id) ?? known.find((x) => x.name.toLowerCase() === name);
    if (match) {
      tableMap[t.id] = match.id;
      continue;
    }
    const added: Table = {
      id: t.id,
      name: t.name,
      position: position++,
      players: [...t.players],
      useCase: t.useCase.map((l) => [...l]),
    };
    tables.push(added);
    known.push(added);
    tableMap[t.id] = t.id;
  }
  const fallback = own(tableMap, offline.tables[0]!.id)!;
  const ids = new Set(existing.entries.map((e) => e.id));
  const entries: Entry[] = [];
  let skipped = 0;
  for (const e of offline.entries) {
    if (ids.has(e.id)) {
      skipped += 1;
      continue;
    }
    ids.add(e.id);
    entries.push({ ...e, table: own(tableMap, e.table) ?? fallback });
  }
  return { tables, tableMap, entries, skipped };
}

// ---------------------------------------------------------------- document writes

/** One document's share of an import or merge: the server runs `apply` in one transaction on that document. */
export interface DocWrite {
  ref: DocRef;
  name: string;
  apply(doc: Y.Doc): void;
}

class Writes {
  private readonly byName = new Map<string, { ref: DocRef; steps: Array<(doc: Y.Doc) => void> }>();
  constructor(private readonly origin: unknown) {}

  add(ref: DocRef, step: (doc: Y.Doc, origin: unknown) => void): void {
    const name = docName(ref);
    const entry = this.byName.get(name) ?? { ref, steps: [] };
    entry.steps.push((doc) => step(doc, this.origin));
    this.byName.set(name, entry);
  }

  list(): DocWrite[] {
    return [...this.byName].map(([name, { ref, steps }]) => ({
      ref,
      name,
      apply: (doc: Y.Doc) => doc.transact(() => steps.forEach((step) => step(doc)), this.origin),
    }));
  }
}

function addEntries(writes: Writes, workshopId: string, entries: readonly Entry[]): void {
  for (const e of entries) writes.add(entryDocRef(workshopId, e), (doc, origin) => writeEntry(doc, e, origin));
}

/** Every document write for a new workshop from an import plan. */
export function importDocWrites(workshopId: string, plan: ImportPlan, origin: unknown = null): DocWrite[] {
  const writes = new Writes(origin);
  writes.add({ kind: "meta", workshopId }, (doc, o) =>
    initMetaDoc(
      doc,
      {
        client: plan.meta.client,
        date: plan.meta.date,
        session: plan.meta.session,
        createdAt: plan.meta.createdAt,
        challenge: plan.meta.challenge,
      },
      o,
    ),
  );
  writes.add({ kind: "tables", workshopId }, (doc, o) =>
    writeTablesRegistry(
      doc,
      plan.tables.map(({ id, name, position }) => ({ id, name, position })),
      o,
    ),
  );
  for (const t of plan.tables) {
    writes.add({ kind: "table", workshopId, tableId: t.id }, (doc, o) => initTableDoc(doc, t, o));
    const sp = own(plan.spotlights, t.id);
    if (sp) writes.add({ kind: "spotlight", workshopId, tableId: t.id }, (doc, o) => writeSpotlight(doc, sp, o));
  }
  addEntries(writes, workshopId, plan.entries);
  return writes.list();
}

/** Every document write for merging a backup into an existing workshop. */
export function mergeDocWrites(workshopId: string, plan: MergePlan, origin: unknown = null): DocWrite[] {
  const writes = new Writes(origin);
  for (const t of plan.tables) {
    writes.add({ kind: "tables", workshopId }, (doc, o) =>
      upsertRegistryTable(doc, { id: t.id, name: t.name, position: t.position }, o),
    );
    writes.add({ kind: "table", workshopId, tableId: t.id }, (doc, o) => initTableDoc(doc, t, o));
  }
  addEntries(writes, workshopId, plan.entries);
  return writes.list();
}
