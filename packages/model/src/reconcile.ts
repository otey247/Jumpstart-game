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
  freshStart,
  moveSource,
  noteReader,
  otherCopies,
  shownNote,
  writeMoveOut,
  writeMovedEntry,
  type EntryDocs,
  type MoveSource,
  type ShownNote,
} from "./moves.ts";
import {
  ENTRY_DATA_FIELDS,
  ENTRY_FIELDS,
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
  entryDocRef,
  hasEntry,
  isBlankOf,
  readEntries,
  readMeta,
  readSpotlight,
  readTableDoc,
  readTablesRegistry,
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
  type CopyStart,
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
 * The workshop as the viewer can read it, built from the open documents. Deterministic for the same
 * documents and access: every value is normalized, entries are ordered by (at, id), and an entry found in
 * several documents (a move the server has not finished, or concurrent moves) appears once, as moves.ts picks.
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
  const notes = noteReader(docs);
  const entries = [...copies]
    .map(([id, list]) => (list.length === 1 && !notes.marked(id) ? list[0]! : notes.shown(id)))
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

/** Steps that delete a note in every other document the viewer can write, however it came to be there. */
function deleteSteps(entries: EntryRefs, id: string, besides: DocRef, needed: () => boolean = () => true): Step[] {
  return entries.refs
    .filter((ref) => docName(ref) !== docName(besides))
    .map((ref) => ({
      ref,
      optional: true,
      check: (doc) => (hasEntry(doc, id) ? null : "missing"),
      run: (doc) => {
        if (needed()) deleteEntry(doc, id);
      },
    }));
}

/**
 * Steps that say of a note's other copies, wherever the viewer can write, that they leave with the one that is moved
 * out of `from`. Moves at the same time leave a copy of one note in each destination and materialize shows one of
 * them; without this, moving that one could bring another into view instead (otherCopies).
 */
function otherCopySteps(
  entries: EntryRefs,
  id: string,
  from: EntryHome,
  to: EntryHome,
  moved: () => MoveSource | null,
): Step[] {
  return otherCopies(entries.docs, id, from, to).map((home) => ({
    ref: entries.refs.find((ref) => homeKey(homeOfRef(ref)) === homeKey(home))!,
    optional: true,
    check: (doc) => (hasEntry(doc, id) ? null : "missing"),
    run: (doc) => {
      const source = moved();
      if (source) writeMoveOut(doc, id, source, to, LOCAL_ORIGIN, home);
    },
  }));
}

/**
 * Steps that write a note whole into the document it is in. Where the copy there is the one the viewer saw, only what
 * they changed is written (writeEntryOver). Otherwise the note is written anew, one life on from every copy the
 * documents speak of: an undo of a delete, or a note rescued from a table that is going. What is left of those
 * copies goes with a delete mark, which does not reach the new one.
 */
function writeWhole(entries: EntryRefs, ref: DocRef, e: Entry): Step[] {
  const { docs } = entries;
  let shown: ShownNote | null = null;
  let start: CopyStart = {};
  const here = (): boolean => shown !== null && homeKey(homeOfEntry(shown.entry)) === homeKey(homeOfEntry(e));
  return [
    {
      ref,
      check: () => {
        shown = shownNote(docs, e.id);
        start = freshStart(docs, e.id);
        return null;
      },
      run: (doc) => {
        if (here() && writeEntryOver(doc, e, shown!.entry, shown!.above)) return;
        if (hasEntry(doc, e.id)) deleteEntry(doc, e.id);
        writeEntry(doc, e, LOCAL_ORIGIN, start);
      },
    },
    ...deleteSteps(entries, e.id, ref, () => !here()),
  ];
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
      return writeWhole(entryDocs(wid), to, e);
    }
    case "entry-update": {
      if (!isId(c.id) || !isId(c.table)) return "invalid";
      const field = c.field as EntryDataField;
      const value = normalizeEntryField(field, c.value);
      if (value === undefined) return "invalid";
      let shown: ShownNote | null = null;
      return [
        {
          ref: entryDocRef(wid, c),
          check: (doc) => {
            if (!hasEntry(doc, c.id)) return "missing";
            shown = shownNote(entryDocs(wid).docs, c.id);
            return null;
          },
          run: (doc) => {
            // The viewer changed the field from what they saw, which another copy may hold: the edit is written even
            // where this copy holds the value already.
            const here =
              shown &&
              homeKey(homeOfEntry(shown.entry)) ===
                homeKey({ tableId: c.table, confidential: c.confidential === true });
            if (!here || !writeEntryOver(doc, { ...shown!.entry, [field]: value }, shown!.entry, shown!.above))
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
        ...deleteSteps(entryDocs(wid), c.id, from),
      ];
    }
    case "entry-move": {
      const e = normalizeEntry(c.entry, { requireId: true });
      if (!e || !isId(e.table) || !isId(c.from.table)) return "invalid";
      const from = entryDocRef(wid, c.from);
      const to = entryDocRef(wid, e);
      const { docs } = entryDocs(wid);
      if (docName(from) === docName(to)) return writeWhole(entryDocs(wid), to, e);
      // The old copy stays where it is, and the new one says which copy it came from: the server folds in what
      // someone else did to the old copy meanwhile, and only then takes it away (moves.ts). The viewer must still
      // be able to write the document the note leaves.
      const home: EntryHome = { tableId: c.from.table, confidential: c.from.confidential === true };
      let source: MoveSource | null = null;
      return [
        {
          ref: from,
          check: () => {
            source = moveSource(docs, e, home);
            return null;
          },
          run: (doc) => {
            if (source) writeMoveOut(doc, e.id, source, homeOfEntry(e));
          },
        },
        {
          ref: to,
          run: (doc) => {
            if (source) writeMovedEntry(doc, e, source);
            else writeEntry(doc, e);
          },
        },
        ...otherCopySteps(entryDocs(wid), e.id, home, homeOfEntry(e), () => source),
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
  /** Whether `live` now shows more than the viewer's own changes: what the change brought in, or took away. */
  adjusted: boolean;
}

/**
 * Show each changed note as the documents now give it. A note someone else moves, edits or deletes at the same time
 * may be in documents that have not all arrived: a change that ties what did arrive to the note (a move into a
 * document that already speaks of it) can bring in what others did to it, or take it away. And once a copy is gone,
 * one that nothing links to it yet may be what is left of the note. True when `live` changed.
 */
function showChanged(
  src: DocSource,
  live: Workshop,
  changes: readonly Change[],
  refused: ReadonlySet<Change>,
): boolean {
  const idOf = (c: Change): string | null =>
    c.kind === "entry-insert" || c.kind === "entry-move"
      ? c.entry.id
      : c.kind === "entry-update" || c.kind === "entry-delete"
        ? c.id
        : null;
  const ids = new Set(changes.map(idOf));
  // What a refused change left in `live` stays there until the caller has told the viewer.
  for (const c of refused) ids.delete(idOf(c));
  ids.delete(null);
  if (!ids.size) return false;
  const notes = noteReader(entryRefs(src, live.id).docs);
  let sort = false;
  let adjusted = false;
  for (const id of ids as Set<string>) {
    if (!notes.marked(id)) continue;
    const shown = notes.shown(id);
    const at = live.entries.findIndex((e) => e.id === id);
    const entry = live.entries[at];
    if (!shown) {
      if (!entry) continue;
      live.entries.splice(at, 1);
    } else if (entry) {
      // What the viewer typed stays as they typed it (a space at the end) where the documents hold the same.
      const held = normalizeEntry(entry, { requireId: true });
      const differ = ENTRY_FIELDS.filter((f) => held?.[f] !== shown[f]);
      if (!differ.length) continue;
      if (entry.at !== shown.at) sort = true;
      Object.assign(entry, Object.fromEntries(differ.map((f) => [f, shown[f]])));
    } else {
      live.entries.push(shown);
      sort = true;
    }
    adjusted = true;
  }
  if (sort) live.entries.sort(compareEntries);
  return adjusted;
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
  const adjusted = showChanged(src, live, changes, new Set(result.rejected.map((r) => r.change)));
  return { changes, result, snapshot: cloneWorkshop(live), adjusted };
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
