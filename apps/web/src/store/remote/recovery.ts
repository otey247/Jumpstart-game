// Recovery copies: the changes this device made that the workshop didn't take, as a backup file that Import a
// backup, then Merge into this workshop, adds back. A copy holds the refused notes with their own ids and the tables
// they belong to (the merge matches tables by id, then name, and skips notes the workshop already has, so merging a
// copy twice adds nothing twice), changed players or use cases, and the workshop's details. Changes collect in one
// copy until the person downloads it; a later copy leaves out what the downloaded file has as it is. A copy settles
// by itself as what it holds reaches the workshop.

import type * as Y from "yjs";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  ENTRY_FIELDS,
  GAME_INFO,
  compareEntries,
  nowIso,
  readEntries,
  readEntry,
  readMeta,
  readTableDoc,
  type DocRef,
  type Entry,
  type MetaState,
  type OfflineTable,
  type OfflineWorkshop,
  type Table,
  type Workshop,
} from "@gt/model";
import type { RecoveryCopy, RecoveryHeld } from "../types.ts";
import type { Pending } from "./pending.ts";

/** One document's changes the server has not confirmed. */
export interface Unconfirmed {
  ref: DocRef;
  doc: Y.Doc;
  pending: Pending;
}

/** What a set of documents held that the workshop didn't take, as this device has it. */
export interface Refused {
  entries: Entry[];
  /** Tables whose players or use case changed. */
  tables: Array<{ id: string; players: string[]; useCase: string[][] }>;
  /** The workshop's details, when they changed. */
  meta: MetaState | null;
}

/** The refused changes of these documents. Deleted notes are not in it: a backup only adds. */
export function refusedIn(list: readonly Unconfirmed[]): Refused {
  const entries = new Map<string, Entry>();
  const tables: Refused["tables"] = [];
  let meta: MetaState | null = null;
  for (const { ref, doc, pending } of list) {
    if (ref.kind === "meta") {
      if (pending.meta || pending.all) meta = readMeta(doc);
      continue;
    }
    if ((ref.kind !== "table" && ref.kind !== "private") || ref.tableId === undefined) continue;
    const home = { tableId: ref.tableId, confidential: ref.kind === "private" };
    const notes = pending.all
      ? readEntries(doc, home)
      : [...pending.entries].map((id) => readEntry(doc, id, home)).filter((e): e is Entry => e !== null);
    for (const e of notes) entries.set(e.id, e);
    if (ref.kind === "table" && (pending.table || pending.all)) {
      const t = readTableDoc(doc);
      tables.push({ id: ref.tableId, players: t.players, useCase: t.useCase });
    }
  }
  return { entries: [...entries.values()], tables, meta };
}

const nothingIn = (r: Refused): boolean => !r.entries.length && !r.tables.length && r.meta === null;

/** What building a copy needs from the store. */
export interface CopyContext {
  /** The workshop as this device shows it. */
  workshop: Workshop;
  /** A table as this device last knew it, also one no longer in the workshop. */
  table(id: string): Table | null;
  /** Server time, for the backup's times. */
  now: number;
  /** Device time, ISO, for a new copy's name. */
  stamp: string;
}

const tableRow = (t: Table): OfflineTable => ({
  id: t.id,
  name: t.name,
  players: [...t.players],
  useCase: t.useCase.map((l) => [...l]),
});

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether two notes say the same: every field, the table, and confidentiality. */
export function sameEntry(a: Entry, b: Entry): boolean {
  if (a.id !== b.id || a.table !== b.table || a.confidential !== b.confidential) return false;
  return ENTRY_FIELDS.every((f) => sameJson(a[f], b[f]));
}

function union(a: readonly string[] | undefined, b: readonly string[]): string[] {
  return [...new Set([...(a ?? []), ...b])];
}

function buildCopy(
  savedAt: string,
  held: RecoveryHeld,
  meta: Pick<OfflineWorkshop, "id" | "client" | "date" | "session" | "challenge" | "createdAt">,
  rows: Map<string, OfflineTable>,
  entries: Map<string, Entry>,
  order: (id: string) => number,
  now: number,
): RecoveryCopy {
  const workshop: OfflineWorkshop = {
    id: meta.id,
    client: meta.client,
    date: meta.date,
    session: meta.session,
    challenge: { front: meta.challenge.front.map((l) => [...l]) },
    tables: [...rows.values()].sort((a, b) => order(a.id) - order(b.id)),
    entries: [...entries.values()].sort(compareEntries),
    spotlight: null,
    ui: {},
    createdAt: meta.createdAt,
    updatedAt: nowIso(now),
  };
  return {
    savedAt,
    downloadedAt: null,
    held,
    backup: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      game: { name: GAME_INFO.name, version: GAME_INFO.version },
      exportedAt: nowIso(now),
      workshop,
    },
  };
}

/** Whether two copies hold the same, whenever they were built. */
function sameHolding(a: RecoveryCopy, b: RecoveryCopy): boolean {
  const body = (c: RecoveryCopy) => ({ ...c.backup.workshop, updatedAt: "" });
  return sameJson(a.held, b.held) && sameJson(body(a), body(b));
}

/**
 * The refused changes a downloaded copy doesn't hold as they are now. The person has the rest in the file, so a
 * change the workshop refuses again (a tab refused once offline, then again once back online) isn't offered twice.
 */
function notInFile(copy: RecoveryCopy, refused: Refused): Refused {
  const w = copy.backup.workshop;
  const heldNotes = new Set(copy.held.entries);
  const notes = new Map(w.entries.filter((e) => heldNotes.has(e.id)).map((e) => [e.id, e]));
  const entries = refused.entries.filter((e) => {
    const kept = notes.get(e.id);
    return !kept || !sameEntry(kept, e);
  });
  const tables = refused.tables.filter((t) => {
    const row = copy.held.tables.includes(t.id) ? w.tables.find((r) => r.id === t.id) : undefined;
    return !row || !sameJson(row.players, t.players) || !sameJson(row.useCase, t.useCase);
  });
  const m = refused.meta;
  const sameMeta =
    m !== null &&
    copy.held.meta &&
    m.client === w.client &&
    m.date === w.date &&
    m.session === w.session &&
    sameJson(m.challenge.front, w.challenge.front);
  return { entries, tables, meta: sameMeta ? null : m };
}

/**
 * Add refused changes to the copy that is not downloaded yet, or start a new copy with what the downloaded one
 * doesn't hold as it is. Returns `prev` itself when nothing is new. A note refused again replaces the one kept
 * before; tables a note needs come along.
 */
export function keepInCopy(prev: RecoveryCopy | null, changes: Refused, ctx: CopyContext): RecoveryCopy | null {
  const refused = prev && prev.downloadedAt !== null ? notInFile(prev, changes) : changes;
  if (nothingIn(refused)) return prev;
  const open = prev && prev.downloadedAt === null ? prev : null;
  const base = open?.backup.workshop ?? null;
  const entries = new Map((base?.entries ?? []).map((e) => [e.id, e]));
  for (const e of refused.entries) entries.set(e.id, e);
  const rows = new Map((base?.tables ?? []).map((t) => [t.id, t]));
  const known = (id: string): OfflineTable => {
    const t = ctx.table(id);
    return t ? tableRow(t) : { id, name: "", players: [], useCase: [] };
  };
  for (const t of refused.tables) {
    const row = rows.get(t.id) ?? known(t.id);
    rows.set(t.id, { ...row, players: [...t.players], useCase: t.useCase.map((l) => [...l]) });
  }
  for (const e of entries.values()) if (!rows.has(e.table)) rows.set(e.table, known(e.table));
  const first = ctx.workshop.tables[0];
  // The file needs a table; the workshop's own first one merges into itself.
  if (!rows.size && first) rows.set(first.id, tableRow(first));
  const w = ctx.workshop;
  const meta = refused.meta ?? base ?? { client: w.client, date: w.date, session: w.session, challenge: w.challenge };
  const held: RecoveryHeld = {
    entries: union(
      open?.held.entries,
      refused.entries.map((e) => e.id),
    ),
    tables: union(
      open?.held.tables,
      refused.tables.map((t) => t.id),
    ),
    meta: (open?.held.meta ?? false) || refused.meta !== null,
  };
  const position = (id: string): number => ctx.table(id)?.position ?? Number.MAX_SAFE_INTEGER;
  const next = buildCopy(
    open?.savedAt ?? ctx.stamp,
    held,
    {
      id: w.id,
      client: meta.client,
      date: meta.date,
      session: meta.session,
      challenge: meta.challenge,
      createdAt: base?.createdAt ?? w.createdAt,
    },
    rows,
    entries,
    position,
    ctx.now,
  );
  return open && sameHolding(open, next) ? prev : next;
}

/**
 * The copy without what has reached the workshop: what a document that holds no unconfirmed change of this device
 * now holds as it is in the copy. Returns `copy` itself when nothing settled, and null once nothing is left.
 * A downloaded copy stays as it is.
 */
export function settleCopy(copy: RecoveryCopy, ref: DocRef, doc: Y.Doc): RecoveryCopy | null {
  if (copy.downloadedAt !== null) return copy;
  const w = copy.backup.workshop;
  const settled = new Set<string>();
  let tables = copy.held.tables;
  let meta = copy.held.meta;
  if ((ref.kind === "table" || ref.kind === "private") && ref.tableId !== undefined) {
    const home = { tableId: ref.tableId, confidential: ref.kind === "private" };
    const held = new Set(copy.held.entries);
    for (const e of w.entries) {
      if (!held.has(e.id) || e.table !== home.tableId || e.confidential !== home.confidential) continue;
      const there = readEntry(doc, e.id, home);
      if (there && sameEntry(there, e)) settled.add(e.id);
    }
    if (ref.kind === "table" && tables.includes(ref.tableId)) {
      const row = w.tables.find((t) => t.id === ref.tableId);
      const there = readTableDoc(doc);
      if (row && sameJson(row.players, there.players) && sameJson(row.useCase, there.useCase)) {
        tables = tables.filter((id) => id !== ref.tableId);
      }
    }
  } else if (ref.kind === "meta" && meta) {
    const there = readMeta(doc);
    meta = !(
      there.client === w.client &&
      there.date === w.date &&
      there.session === w.session &&
      sameJson(there.challenge.front, w.challenge.front)
    );
  }
  if (!settled.size && tables === copy.held.tables && meta === copy.held.meta) return copy;
  const held: RecoveryHeld = { entries: copy.held.entries.filter((id) => !settled.has(id)), tables, meta };
  if (!held.entries.length && !held.tables.length && !held.meta) return null;
  const entries = new Map(w.entries.filter((e) => !settled.has(e.id)).map((e) => [e.id, e]));
  const needed = new Set([...held.tables, ...[...entries.values()].map((e) => e.table)]);
  const rows = new Map(w.tables.filter((t) => needed.has(t.id)).map((t) => [t.id, t]));
  const first = w.tables[0];
  if (!rows.size && first) rows.set(first.id, first);
  const order = new Map(w.tables.map((t, i) => [t.id, i]));
  const next = buildCopy(
    copy.savedAt,
    held,
    w,
    rows,
    entries,
    (id) => order.get(id) ?? 0,
    Date.parse(w.updatedAt) || 0,
  );
  return { ...next, backup: { ...next.backup, exportedAt: copy.backup.exportedAt } };
}
