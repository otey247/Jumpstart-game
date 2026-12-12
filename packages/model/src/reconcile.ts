// The reconciler (docs/architecture.md, "The reconciler"): the UI keeps mutating one materialized Workshop,
// as the offline companion does, and this module keeps that object and the realtime documents in step.
//
// Local changes:  touch() -> changes = diffWorkshop(snapshot, live) -> applyChanges(src, changes, "local")
//                 -> registry changes go to the REST API -> snapshot = cloneWorkshop(live)    (commitLocal)
// Remote changes: any transaction whose origin is not "local" -> next = materialize(src)
//                 -> patchInPlace(live, next) -> snapshot = next                               (absorbRemote)
//
// THE NEVER-REVERT CONTRACT. A remote change must never be reverted by the next local diff. The diff
// writes every field where `live` differs from `snapshot`, so after a remote change both must hold the
// remote value before the next diff runs:
//   1. Absorb remote changes synchronously, in the document observer, before any further local mutation:
//      patch `live` in place AND replace the snapshot with the freshly materialized workshop together.
//      Refreshing the snapshot without patching `live` makes the next diff send the stale values of `live`
//      back, reverting the remote change outright. Patching without refreshing the snapshot makes it send the
//      remote values again as this device's own edits, overwriting any newer change made to them elsewhere.
//   2. Call commitLocal synchronously after mutating `live` (as touch() does), so a remote change never
//      arrives between a mutation and its diff.
//   3. Never let `live` and the snapshot share arrays or objects: patchInPlace and cloneWorkshop copy, so a
//      mutation of `live` can never also change the snapshot and hide itself from the diff.
//   4. Ignore transactions with origin "local" in the observer: they are this device's own writes.
// Concurrent edits to the same field still resolve last-writer-wins inside Yjs; the contract only
// guarantees that a device never writes back a value it has merely failed to notice.

import type * as Y from "yjs";
import { CHALLENGE, DEFAULT_SESSION, isSessionId } from "@gt/content";
import { docName, type DocRef } from "./docs.ts";
import { isId } from "./ids.ts";
import {
  deletedCopy,
  duplicateEdits,
  entryLineage,
  moveSource,
  shownEntry,
  writeMoveOut,
  writeMovedEntry,
  type EntryDocs,
  type MoveSource,
} from "./moves.ts";
import {
  ENTRY_DATA_FIELDS,
  blanksIn,
  compareEntries,
  fitChallenge,
  fitUseCase,
  normalizeEntry,
  normalizeEntryField,
  normalizePlayers,
  normalizeSpotlight,
} from "./normalize.ts";
import type { Access } from "./permissions.ts";
import { LIMITS, cleanLine, dict, isoDate, own } from "./text.ts";
import { EPOCH_ISO, nowIso } from "./time.ts";
import type {
  Change,
  Entry,
  EntryDataField,
  RegistryChange,
  Spotlight,
  SpotlightPlay,
  SpotlightSettingField,
  Table,
  Workshop,
} from "./types.ts";
import {
  LOCAL_ORIGIN,
  SPOTLIGHT_PLAY_FIELDS,
  type MetaState,
  SPOTLIGHT_SETTING_FIELDS,
  deleteEntry,
  markedIds,
  entryDocRef,
  hasEntry,
  isBlankOf,
  readEntries,
  readMeta,
  readSpotlight,
  readTableDoc,
  readTablesRegistry,
  removeEntry,
  updateEntryField,
  writeChallengeBlank,
  writeEntry,
  writeEntryOver,
  writeMetaField,
  writePlayers,
  writeSpotlight,
  writeSpotlightPlay,
  writeSpotlightSetting,
  writeUseCaseBlank,
  type EntryHome,
} from "./ydoc.ts";

/** The documents a viewer has open, and what they may do with each. */
export interface DocSource {
  /** The open document for a reference, or null when it is not open or not synced yet. */
  doc(ref: DocRef): Y.Doc | null;
  /** The viewer's access: docAccess(grant, ref). */
  access(ref: DocRef): Access;
}

export const isLocalOrigin = (origin: unknown): boolean => origin === LOCAL_ORIGIN;

// ---------------------------------------------------------------- materialize

export interface MaterializeOptions {
  workshopId: string;
  /** Defaults to now: when this device saw the change. */
  updatedAt?: string;
}

const homeKey = (home: EntryHome): string => `${home.tableId} ${home.confidential ? 1 : 0}`;
const homeOfRef = (ref: DocRef): EntryHome => ({ tableId: ref.tableId!, confidential: ref.kind === "private" });
const homeOfEntry = (e: { table: string; confidential: boolean }): EntryHome => ({
  tableId: e.table,
  confidential: e.confidential,
});

/**
 * A note that several documents hold, as it is shown. A note that was moved is in both documents until the server
 * takes the old copy away: the copy nothing was moved out of is the note, with what the old copy holds that its
 * mover never saw (moves.ts). Concurrent moves leave more than one such copy. Then the confidential one first, so
 * a note marked confidential while someone moved it stays confidential for everyone who can read both copies;
 * then by table id, which never changes, so every device shows the same copy whatever the table order and edits
 * keep going to it. (Table order would let a reorder swap in a stale copy that never saw them.)
 */
const shownCopy = (docs: EntryDocs, copies: readonly Entry[]): Entry | null => shownEntry(docs, copies[0]!.id);

/**
 * The workshop as the viewer can read it, built from the open documents. Deterministic for the same
 * documents and access: every value is normalized, entries are ordered by (at, id), and an entry found in
 * several documents (a move the server has not finished, or concurrent moves) appears once, as shownCopy picks.
 */
export function materialize(src: DocSource, opts: MaterializeOptions): Workshop {
  const workshopId = opts.workshopId;
  const open = (ref: DocRef): Y.Doc | null => (src.access(ref) === "none" ? null : src.doc(ref));
  const metaDoc = open({ kind: "meta", workshopId });
  const meta: MetaState = metaDoc
    ? readMeta(metaDoc)
    : {
        client: "",
        date: "",
        session: DEFAULT_SESSION,
        createdAt: EPOCH_ISO,
        challenge: { front: fitChallenge(undefined) },
      };
  const tablesDoc = open({ kind: "tables", workshopId });
  const tables: Table[] = [];
  const copies = new Map<string, Entry[]>();
  const marked = new Set<string>();
  const entryDocs = new Map<string, Y.Doc>();
  const homes: EntryHome[] = [];
  const spotlights = dict<Spotlight | null>();
  for (const t of tablesDoc ? readTablesRegistry(tablesDoc) : []) {
    const tableDoc = open({ kind: "table", workshopId, tableId: t.id });
    const state = tableDoc ? readTableDoc(tableDoc) : { players: [], useCase: fitUseCase(undefined) };
    tables.push({ id: t.id, name: t.name, position: t.position, players: state.players, useCase: state.useCase });
    const privateDoc = open({ kind: "private", workshopId, tableId: t.id });
    for (const [doc, confidential] of [
      [privateDoc, true],
      [tableDoc, false],
    ] as const) {
      if (!doc) continue;
      const home: EntryHome = { tableId: t.id, confidential };
      homes.push(home);
      entryDocs.set(homeKey(home), doc);
      for (const id of markedIds(doc)) marked.add(id);
      for (const e of readEntries(doc, home)) {
        const list = copies.get(e.id);
        if (list) list.push(e);
        else copies.set(e.id, [e]);
      }
    }
    const spotlightDoc = open({ kind: "spotlight", workshopId, tableId: t.id });
    spotlights[t.id] = spotlightDoc ? readSpotlight(spotlightDoc, t.id) : null;
  }
  const docs: EntryDocs = { homes, doc: (home) => entryDocs.get(homeKey(home)) ?? null };
  const entries = [...copies.values()]
    .map((list) => (list.length === 1 && !marked.has(list[0]!.id) ? list[0]! : shownCopy(docs, list)))
    .filter((e): e is Entry => e !== null)
    .sort(compareEntries);
  return {
    id: workshopId,
    client: meta.client,
    date: meta.date,
    session: meta.session,
    challenge: { front: meta.challenge.front },
    tables,
    entries,
    spotlights,
    createdAt: meta.createdAt,
    updatedAt: opts.updatedAt ?? nowIso(),
  };
}

// ---------------------------------------------------------------- diff

const byId = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map((x) => [x.id, x]));

function blankAt(lines: unknown, line: number, blank: number): string {
  const row = Array.isArray(lines) ? (lines[line] as unknown) : undefined;
  const v = Array.isArray(row) ? (row[blank] as unknown) : undefined;
  return typeof v === "string" ? v : "";
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    const rb = b as Record<string, unknown>;
    return ka.length === Object.keys(b).length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], rb[k]));
  }
  return false;
}

const pickPlay = (sp: Spotlight): SpotlightPlay =>
  Object.fromEntries(SPOTLIGHT_PLAY_FIELDS.map((f) => [f, copy(sp[f])])) as unknown as SpotlightPlay;

function copy<T>(v: T): T {
  if (Array.isArray(v)) return v.map(copy) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) as T;
  return v;
}

/**
 * Field-level differences from `prev` to `next`, keyed by id. Values are taken from `next` as they are;
 * applyChanges validates them. Not emitted: entries of removed tables (the server deletes a table's
 * documents with it), and the players, use case, and Spotlight of a table that does not exist yet (they
 * travel with its table-add change).
 */
export function diffWorkshop(prev: Workshop, next: Workshop): Change[] {
  if (prev.id !== next.id) throw new Error("diffWorkshop compares two versions of one workshop");
  const workshopId = next.id;
  const out: Change[] = [];

  for (const field of ["client", "date", "session"] as const) {
    if (prev[field] !== next[field]) out.push({ workshopId, kind: "meta", field, value: next[field] } as Change);
  }
  CHALLENGE.lines.forEach((line, i) => {
    for (let k = 0; k < blanksIn(line.text); k++) {
      const value = blankAt(next.challenge?.front, i, k);
      if (blankAt(prev.challenge?.front, i, k) !== value)
        out.push({ workshopId, kind: "challenge", line: i, blank: k, value });
    }
  });

  const prevTables = byId(prev.tables);
  const nextTables = byId(next.tables);
  for (const t of next.tables) {
    const p = prevTables.get(t.id);
    if (!p) {
      out.push({ workshopId, kind: "table-add", table: cloneTable(t) });
      continue;
    }
    if (p.name !== t.name) out.push({ workshopId, kind: "table-rename", table: t.id, name: t.name });
    if (p.position !== t.position) out.push({ workshopId, kind: "table-move", table: t.id, position: t.position });
    if (!sameJson(p.players, t.players)) out.push({ workshopId, kind: "players", table: t.id, value: [...t.players] });
    CHALLENGE.back.lines.forEach((line, i) => {
      for (let k = 0; k < blanksIn(line.text); k++) {
        const value = blankAt(t.useCase, i, k);
        if (blankAt(p.useCase, i, k) !== value)
          out.push({ workshopId, kind: "use-case", table: t.id, line: i, blank: k, value });
      }
    });
  }
  const removed = new Set<string>();
  for (const p of prev.tables) {
    if (nextTables.has(p.id)) continue;
    removed.add(p.id);
    out.push({ workshopId, kind: "table-remove", table: p.id });
  }

  const prevEntries = byId(prev.entries);
  const nextEntries = byId(next.entries);
  for (const e of next.entries) {
    const p = prevEntries.get(e.id);
    if (!p || removed.has(p.table)) {
      // New, or rescued from a table that is being removed: its old document is going away.
      out.push({ workshopId, kind: "entry-insert", entry: { ...e } });
    } else if (p.table !== e.table || p.confidential !== e.confidential) {
      out.push({
        workshopId,
        kind: "entry-move",
        entry: { ...e },
        from: { table: p.table, confidential: p.confidential },
      });
    } else {
      for (const field of ENTRY_DATA_FIELDS) {
        if (p[field] !== e[field]) {
          out.push({
            workshopId,
            kind: "entry-update",
            id: e.id,
            table: e.table,
            confidential: e.confidential,
            field,
            value: e[field],
          } as Change);
        }
      }
    }
  }
  for (const p of prev.entries) {
    if (!nextEntries.has(p.id) && !removed.has(p.table)) {
      out.push({ workshopId, kind: "entry-delete", id: p.id, table: p.table, confidential: p.confidential });
    }
  }

  for (const t of next.tables) {
    if (!prevTables.has(t.id)) continue;
    const a = own(prev.spotlights, t.id) ?? null;
    const b = own(next.spotlights, t.id) ?? null;
    if (!a && b) out.push({ workshopId, kind: "spotlight-set", table: t.id, value: copy(b) });
    else if (a && !b) out.push({ workshopId, kind: "spotlight-clear", table: t.id });
    else if (a && b) {
      if (SPOTLIGHT_PLAY_FIELDS.some((f) => !sameJson(a[f], b[f]))) {
        out.push({ workshopId, kind: "spotlight-play", table: t.id, value: pickPlay(b) });
      }
      for (const field of SPOTLIGHT_SETTING_FIELDS) {
        if (a[field] !== b[field])
          out.push({ workshopId, kind: "spotlight-setting", table: t.id, field, value: b[field] });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- apply

export type RejectReason =
  /** The viewer may read the document but not write it. */
  | "read-only"
  /** The viewer may not open the document. */
  | "no-access"
  /** The document is not open (a table that does not exist yet, or one still loading). */
  | "unavailable"
  /** A value the field cannot hold, or a malformed change. */
  | "invalid"
  /** The entry to edit is no longer in its document: someone deleted or moved it. */
  | "missing";

export interface ApplyResult {
  applied: Change[];
  rejected: Array<{ change: Change; reason: RejectReason }>;
  /** Table registry changes for the REST API. They are never written to a document. */
  registry: RegistryChange[];
}

interface Step {
  ref: DocRef;
  /** A precondition on the document, checked before anything is written. */
  check?: (doc: Y.Doc) => RejectReason | null;
  /** Best effort: skipped, and never a reason to refuse the change, unless the document is writable and open. */
  optional?: boolean;
  run: (doc: Y.Doc) => void;
}

type Plan = Step[] | RejectReason;

const REGISTRY_KINDS: ReadonlySet<string> = new Set(["table-add", "table-rename", "table-move", "table-remove"]);
const isRegistryChange = (c: Change): c is RegistryChange => REGISTRY_KINDS.has(c.kind);

const tableRef = (kind: "table" | "spotlight", workshopId: string, tableId: string): DocRef => ({
  kind,
  workshopId,
  tableId,
});

function settingValue(field: SpotlightSettingField, v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return field === "readSeconds" ? Math.max(0, Math.min(300, v)) : Math.max(5, Math.min(600, v));
}

/** Both entry documents of every table in the workshop's registry, as far as the viewer can read it. */
function entryDocRefs(src: DocSource, workshopId: string): DocRef[] {
  const registryRef: DocRef = { kind: "tables", workshopId };
  const registry = src.access(registryRef) === "none" ? null : src.doc(registryRef);
  if (!registry) return [];
  return readTablesRegistry(registry).flatMap((t): DocRef[] => [
    { kind: "table", workshopId, tableId: t.id },
    { kind: "private", workshopId, tableId: t.id },
  ]);
}

/** A workshop's entry documents, as far as the viewer can read them. */
interface EntryRefs {
  refs: DocRef[];
  docs: EntryDocs;
}

function entryRefs(src: DocSource, workshopId: string): EntryRefs {
  const refs = entryDocRefs(src, workshopId);
  const byHome = new Map<string, DocRef>();
  const homes = refs.map((ref): EntryHome => {
    const home = homeOfRef(ref);
    byHome.set(homeKey(home), ref);
    return home;
  });
  return {
    refs,
    docs: {
      homes,
      doc: (home) => {
        const ref = byHome.get(homeKey(home));
        return ref && src.access(ref) !== "none" ? src.doc(ref) : null;
      },
    },
  };
}

/**
 * Steps that take a note's other copies out of the other entry documents, wherever the viewer can write.
 * Concurrent moves leave a copy of one note in each destination and materialize shows one of them; without this,
 * deleting or moving that copy would bring a stale one back. Only changes that also write the note (or mean to
 * delete it) remove copies: a removal on its own could race a move elsewhere and lose the note.
 *
 * A change that writes the note removes the duplicates, and leaves alone the copies that led to the one it writes
 * (`keep`, then every copy that one was moved out of): the server folds those into the note before it takes them
 * away (moves.ts). It also leaves alone a duplicate that holds a change nobody made to the shown copy (someone
 * moved the note there and went on editing it): the server writes that change into the note before it removes the
 * duplicate (duplicateEdits). A delete takes every copy, each with its delete mark.
 */
function staleCopySteps(entries: EntryRefs, id: string, keep: readonly DocRef[], deleting = false): Step[] {
  const kept = new Set(keep.map(docName));
  if (!deleting && keep[0]) {
    const home: EntryHome = { tableId: keep[0].tableId!, confidential: keep[0].kind === "private" };
    const stay = [...entryLineage(entries.docs, id, home), ...(duplicateEdits(entries.docs, id)?.from ?? [])];
    for (const h of stay) {
      kept.add(docName(entries.refs.find((ref) => homeKey(homeOfRef(ref)) === homeKey(h))!));
    }
  }
  return entries.refs
    .filter((ref) => !kept.has(docName(ref)))
    .map((ref) => ({
      ref,
      optional: true,
      check: (doc: Y.Doc) => (hasEntry(doc, id) ? null : "missing"),
      run: (doc: Y.Doc) => {
        if (deleting) deleteEntry(doc, id);
        else removeEntry(doc, id);
      },
    }));
}

/**
 * A step that writes a note whole into the document it is in, or new into a document without it. Where the copy
 * there is the one the viewer saw, only what they changed is written (writeEntryOver).
 */
function writeInPlace(ref: DocRef, e: Entry, docs: EntryDocs): Step {
  let shown: Entry | null = null;
  let deleted = false;
  return {
    ref,
    check: () => {
      shown = shownEntry(docs, e.id);
      deleted = deletedCopy(docs, e.id, homeOfEntry(e));
      return null;
    },
    run: (doc) => {
      // A copy here that a delete elsewhere took with it, and that the server has not taken away yet, is no longer
      // the note: the note is written anew (an undo of that delete), and the copy goes with a mark of its own.
      if (deleted) deleteEntry(doc, e.id);
      if (!shown || homeKey(homeOfEntry(shown)) !== homeKey(homeOfEntry(e)) || !writeEntryOver(doc, e, shown)) {
        writeEntry(doc, e);
      }
    },
  };
}

/**
 * Validate a change and turn it into document steps, or a reason to refuse it. `entryDocs` gives a
 * workshop's entry documents, for removing stale copies of a note.
 */
function planChange(c: Exclude<Change, RegistryChange>, entryDocs: (workshopId: string) => EntryRefs): Plan {
  const wid = c.workshopId;
  if (!isId(wid)) return "invalid";
  switch (c.kind) {
    case "meta": {
      const value =
        c.field === "client"
          ? typeof c.value === "string"
            ? cleanLine(c.value, LIMITS.name)
            : undefined
          : c.field === "date"
            ? isoDate(c.value) || undefined
            : isSessionId(c.value)
              ? c.value
              : undefined;
      if (value === undefined) return "invalid";
      return [{ ref: { kind: "meta", workshopId: wid }, run: (doc) => writeMetaField(doc, c.field, value) }];
    }
    case "challenge": {
      if (!isBlankOf(CHALLENGE.lines, c.line, c.blank) || typeof c.value !== "string") return "invalid";
      const value = cleanLine(c.value, LIMITS.blank);
      return [
        { ref: { kind: "meta", workshopId: wid }, run: (doc) => writeChallengeBlank(doc, c.line, c.blank, value) },
      ];
    }
    case "players": {
      if (!isId(c.table) || !Array.isArray(c.value)) return "invalid";
      const players = normalizePlayers(c.value);
      return [{ ref: tableRef("table", wid, c.table), run: (doc) => writePlayers(doc, players) }];
    }
    case "use-case": {
      if (!isId(c.table) || !isBlankOf(CHALLENGE.back.lines, c.line, c.blank) || typeof c.value !== "string")
        return "invalid";
      const value = cleanLine(c.value, LIMITS.blank);
      return [{ ref: tableRef("table", wid, c.table), run: (doc) => writeUseCaseBlank(doc, c.line, c.blank, value) }];
    }
    case "entry-insert": {
      const e = normalizeEntry(c.entry, { requireId: true });
      if (!e || !isId(e.table)) return "invalid";
      const to = entryDocRef(wid, e);
      // A note rescued from a table being removed has its old copy there; if the removal fails, it must not stay.
      return [writeInPlace(to, e, entryDocs(wid).docs), ...staleCopySteps(entryDocs(wid), e.id, [to])];
    }
    case "entry-update": {
      if (!isId(c.id) || !isId(c.table)) return "invalid";
      const field = c.field as EntryDataField;
      const value = normalizeEntryField(field, c.value);
      if (value === undefined) return "invalid";
      let shown: Entry | null = null;
      return [
        {
          ref: entryDocRef(wid, c),
          check: (doc) => {
            if (!hasEntry(doc, c.id)) return "missing";
            shown = shownEntry(entryDocs(wid).docs, c.id);
            return null;
          },
          run: (doc) => {
            // The viewer changed the field from what they saw, which may have flowed down from an older copy:
            // the edit is written even where this copy holds the value already.
            const here =
              shown &&
              homeKey(homeOfEntry(shown)) === homeKey({ tableId: c.table, confidential: c.confidential === true });
            if (!here || !writeEntryOver(doc, { ...shown!, [field]: value }, shown!))
              updateEntryField(doc, c.id, field, value);
          },
        },
      ];
    }
    case "entry-delete": {
      if (!isId(c.id) || !isId(c.table)) return "invalid";
      const from = entryDocRef(wid, c);
      return [
        {
          ref: from,
          run: (doc) => {
            deleteEntry(doc, c.id);
          },
        },
        ...staleCopySteps(entryDocs(wid), c.id, [from], true),
      ];
    }
    case "entry-move": {
      const e = normalizeEntry(c.entry, { requireId: true });
      if (!e || !isId(e.table) || !isId(c.from.table)) return "invalid";
      const from = entryDocRef(wid, c.from);
      const to = entryDocRef(wid, e);
      const stale = staleCopySteps(entryDocs(wid), e.id, [from, to]);
      if (docName(from) === docName(to)) return [writeInPlace(to, e, entryDocs(wid).docs), ...stale];
      // The old copy stays where it is, and the new one says which copy it came from: the server folds in what
      // someone else did to the old copy meanwhile, and only then takes it away (moves.ts). The viewer must still
      // be able to write the document the note leaves.
      let source: MoveSource | null = null;
      return [
        {
          ref: from,
          check: (doc) => {
            const home: EntryHome = { tableId: c.from.table, confidential: c.from.confidential === true };
            source = moveSource(doc, e, home, shownEntry(entryDocs(wid).docs, e.id));
            return null;
          },
          run: (doc) => {
            if (source) writeMoveOut(doc, e.id, source, homeOfEntry(e));
          },
        },
        { ref: to, run: (doc) => writeMovedEntry(doc, e, source && source.link) },
        ...stale,
      ];
    }
    case "spotlight-set": {
      if (!isId(c.table)) return "invalid";
      const sp = normalizeSpotlight(c.value, { live: true, table: c.table });
      if (!sp) return "invalid";
      return [{ ref: tableRef("spotlight", wid, c.table), run: (doc) => writeSpotlight(doc, sp) }];
    }
    case "spotlight-play": {
      if (!isId(c.table)) return "invalid";
      const sp = normalizeSpotlight({ ...c.value, readSeconds: 0, answerSeconds: 5 }, { live: true, table: c.table });
      if (!sp) return "invalid";
      const play = pickPlay(sp);
      return [{ ref: tableRef("spotlight", wid, c.table), run: (doc) => writeSpotlightPlay(doc, play) }];
    }
    case "spotlight-setting": {
      const value = settingValue(c.field, c.value);
      if (!isId(c.table) || !SPOTLIGHT_SETTING_FIELDS.includes(c.field) || value === undefined) return "invalid";
      return [{ ref: tableRef("spotlight", wid, c.table), run: (doc) => writeSpotlightSetting(doc, c.field, value) }];
    }
    case "spotlight-clear": {
      if (!isId(c.table)) return "invalid";
      return [{ ref: tableRef("spotlight", wid, c.table), run: (doc) => writeSpotlight(doc, null) }];
    }
    default:
      return "invalid";
  }
}

/**
 * Write changes to their documents: one Yjs transaction per document, with the given origin. A change is
 * checked against every document it touches before anything is written, and refused unless the viewer may
 * write each of them and each is open; removing stale copies of a note is best effort and never refuses it.
 * Registry changes are returned for the REST API, never written.
 */
export function applyChanges(src: DocSource, changes: readonly Change[], origin: unknown = LOCAL_ORIGIN): ApplyResult {
  const result: ApplyResult = { applied: [], rejected: [], registry: [] };
  const batches = new Map<Y.Doc, Array<() => void>>();
  const docsByWorkshop = new Map<string, EntryRefs>();
  const entryDocs = (workshopId: string): EntryRefs => {
    let refs = docsByWorkshop.get(workshopId);
    if (!refs) docsByWorkshop.set(workshopId, (refs = entryRefs(src, workshopId)));
    return refs;
  };
  for (const change of changes) {
    if (isRegistryChange(change)) {
      result.registry.push(change);
      continue;
    }
    const plan = planChange(change, entryDocs);
    if (typeof plan === "string") {
      result.rejected.push({ change, reason: plan });
      continue;
    }
    const targets: Array<{ doc: Y.Doc; step: Step }> = [];
    let reason: RejectReason | null = null;
    for (const step of plan) {
      const access = src.access(step.ref);
      const doc = access === "write" ? src.doc(step.ref) : null;
      if (step.optional) {
        if (doc && !step.check?.(doc)) targets.push({ doc, step });
        continue;
      }
      reason =
        access === "none"
          ? "no-access"
          : access === "read"
            ? "read-only"
            : !doc
              ? "unavailable"
              : (step.check?.(doc) ?? null);
      if (reason) break;
      targets.push({ doc: doc!, step });
    }
    if (reason) {
      result.rejected.push({ change, reason });
      continue;
    }
    for (const { doc, step } of targets) {
      const batch = batches.get(doc) ?? [];
      batch.push(() => step.run(doc));
      batches.set(doc, batch);
    }
    result.applied.push(change);
  }
  for (const [doc, batch] of batches) doc.transact(() => batch.forEach((run) => run()), origin);
  return result;
}

// ---------------------------------------------------------------- patch and clone

function patchList(target: string[], next: readonly string[]): void {
  target.length = next.length;
  next.forEach((v, i) => (target[i] = v));
}

function patchLines(target: string[][], next: readonly string[][]): void {
  target.length = next.length;
  next.forEach((line, i) => {
    const t = target[i];
    if (Array.isArray(t)) patchList(t, line);
    else target[i] = [...line];
  });
}

const cloneTable = (t: Table): Table => ({ ...t, players: [...t.players], useCase: t.useCase.map((l) => [...l]) });
const cloneEntry = (e: Entry): Entry => ({ ...e });
const cloneSpotlight = (sp: Spotlight | null): Spotlight | null =>
  sp && { ...sp, order: [...sp.order], current: sp.current && { ...sp.current } };

function cloneSpotlights(src: Workshop["spotlights"]): Workshop["spotlights"] {
  const out = dict<Spotlight | null>();
  for (const [k, sp] of Object.entries(src ?? {})) out[k] = cloneSpotlight(sp);
  return out;
}

/** A deep copy that shares nothing with the original: the snapshot the next diff compares against. */
export function cloneWorkshop(w: Workshop): Workshop {
  return {
    ...w,
    challenge: { front: w.challenge.front.map((l) => [...l]) },
    tables: w.tables.map(cloneTable),
    entries: w.entries.map(cloneEntry),
    spotlights: cloneSpotlights(w.spotlights),
  };
}

function patchSpotlight(target: Spotlight, next: Spotlight): void {
  const order = target.order;
  const current = target.current;
  Object.assign(target, next);
  patchList(order, next.order);
  target.order = order;
  if (current && next.current) {
    Object.assign(current, next.current);
    target.current = current;
  } else {
    target.current = next.current && { ...next.current };
  }
}

/**
 * Make `target` equal to `next` without replacing it: tables, entries, and Spotlights keep their object
 * identity by id (and by table for Spotlights), and arrays stay the same arrays. Nothing from `next` is
 * shared with `target`, so `next` can serve as the new snapshot. Returns `target`.
 */
export function patchInPlace(target: Workshop, next: Workshop): Workshop {
  target.id = next.id;
  target.client = next.client;
  target.date = next.date;
  target.session = next.session;
  target.createdAt = next.createdAt;
  target.updatedAt = next.updatedAt;
  if (target.challenge && Array.isArray(target.challenge.front))
    patchLines(target.challenge.front, next.challenge.front);
  else target.challenge = { front: next.challenge.front.map((l) => [...l]) };

  const tables = byId(target.tables);
  const nextTables = next.tables.map((t) => {
    const existing = tables.get(t.id);
    if (!existing) return cloneTable(t);
    existing.name = t.name;
    existing.position = t.position;
    patchList(existing.players, t.players);
    patchLines(existing.useCase, t.useCase);
    return existing;
  });
  target.tables.length = 0;
  target.tables.push(...nextTables);

  const entries = byId(target.entries);
  const nextEntries = next.entries.map((e) => {
    const existing = entries.get(e.id);
    return existing ? Object.assign(existing, e) : cloneEntry(e);
  });
  target.entries.length = 0;
  target.entries.push(...nextEntries);

  const spotlights = target.spotlights ?? (target.spotlights = dict());
  for (const key of Object.keys(spotlights)) if (own(next.spotlights, key) === undefined) delete spotlights[key];
  for (const [key, sp] of Object.entries(next.spotlights)) {
    const existing = own(spotlights, key);
    if (existing && sp) patchSpotlight(existing, sp);
    else if (Object.prototype.hasOwnProperty.call(spotlights, key) || Object.getPrototypeOf(spotlights) === null)
      spotlights[key] = cloneSpotlight(sp);
    else
      Object.defineProperty(spotlights, key, {
        value: cloneSpotlight(sp),
        writable: true,
        enumerable: true,
        configurable: true,
      });
  }
  return target;
}

// ---------------------------------------------------------------- the two halves of a sync store

export interface CommitResult {
  changes: Change[];
  result: ApplyResult;
  /** The snapshot for the next diff. */
  snapshot: Workshop;
}

/**
 * Write the viewer's edits to `live` since `snapshot` (what touch() does in hosted mode). Call it
 * synchronously after mutating `live`. Refused changes stay in `live` until the next absorbRemote;
 * call absorbRemote after reporting them to put `live` back in step with the documents.
 */
export function commitLocal(
  src: DocSource,
  snapshot: Workshop,
  live: Workshop,
  origin: unknown = LOCAL_ORIGIN,
): CommitResult {
  const changes = diffWorkshop(snapshot, live);
  const result = applyChanges(src, changes, origin);
  return { changes, result, snapshot: cloneWorkshop(live) };
}

/**
 * Bring `live` up to date after a remote change, in place, and return the new snapshot. Call it from the
 * document observer for every transaction whose origin is not "local", before any further local edit.
 */
export function absorbRemote(src: DocSource, live: Workshop, opts: MaterializeOptions): Workshop {
  const next = materialize(src, opts);
  patchInPlace(live, next);
  return next;
}
