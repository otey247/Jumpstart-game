// Moving a note between documents, and deleting one, without losing what someone else did to it meanwhile
// (docs/architecture.md, "Moves and deletes").
//
// A note's home is a document, so a move spans two documents and no Yjs transaction covers both. A field set on a
// note's map is lost when that map is deleted at the same time, and a delete in one document says nothing in
// another. So a device never deletes the copy it moves a note out of:
//
// - The mover writes the note whole into its new document, with a link (FROM_KEY) that names the old copy: its
//   document and its item. In the old document it writes only a leave mark: which copy is leaving, and where to.
//   The old copy itself stays as it is. A link counts only with the leave mark beside the copy it names, so nobody
//   moves or deletes a note in a document they cannot write. Every reader shows the copy at the end of the chain,
//   and hides a copy that is leaving for a document it cannot open.
// - A value flows down a chain of copies: each copy holds what the one above it holds, except in the fields someone
//   set on it or as they moved the note there. Every reader shows the note that way (shownEntry), so an edit that
//   reaches the old copy after the move is in view at once.
// - The server finishes the move, in two passes. First it writes into each copy what flows down to it, under keys
//   of their own (carryKey) so nothing anyone set on the copy is overwritten (planCopySteps), and stores that. Then
//   it deletes each old copy and leaves a tombstone that says which values of that copy it held (planSourceSteps).
//   A tombstone holds none of the note's content.
// - A device that deletes a note says so with a delete mark that names the copy it deleted (deleteEntry). Every
//   reader hides, and the server deletes, every copy that was moved out of that one and the copies that one was
//   moved from.
// - A device that learns its copy of a note left, while it holds a value it set there that the tombstone's writer
//   never held, holds an edit nobody else saw (orphanedEdits). It writes that value as a late field beside the
//   tombstone, under a key that names the value's own item, so two devices never write the same key. The server
//   does the same for the values it held when a device took a copy away (a note moved back into a document that
//   still held an older copy: an unsettled tombstone). A late field flows down like a value set on the copy that
//   left; the server carries it into the note wherever it lives now, and clears it.
// - A leave mark nothing came of (the write to the other document was refused, or never arrived) is dropped by the
//   server once it has stayed a while (staleLeaveMarks).
//
// A device on a build from before this does none of it: it deletes the old copy itself and writes a new one without
// a link, and what raced that move or delete is lost as it always was. Nothing here is worse for it.

import * as Y from "yjs";
import {
  FROM_KEY,
  MARKER_LIMITS,
  isMarkerKey,
  lateFieldJson,
  lateKey,
  lateKeyPrefix,
  moveLinkJson,
  normalizeDeleteMark,
  normalizeLateField,
  normalizeLeaveMark,
  normalizeTombstone,
  parseMarkerKey,
  sameHome,
  sameItem,
  sameOrigin,
  seenHolds,
  tombstoneJson,
  tombstoneKey,
  type EntryOrigin,
  type ItemRef,
  type LateField,
  type MoveLink,
  type Tombstone,
} from "./markers.ts";
import { ENTRY_DATA_FIELDS, ENTRY_FIELDS, normalizeEntry, normalizeEntryField } from "./normalize.ts";
import { entryCopyShownOver } from "./realtime.ts";
import { EPOCH_ISO, timeNow } from "./time.ts";
import type { Entry, EntryDataField } from "./types.ts";
import {
  LOCAL_ORIGIN,
  MAP,
  carryKey,
  deleteEntry,
  entryItem,
  fieldSetHere,
  heldValue,
  leavingFor,
  deleteMarksOf,
  readDeleteMark,
  readEntry,
  readLeaveMark,
  readMoveLink,
  readTombstone,
  writeEntry,
  writeLeaveMark,
  type EntryHome,
} from "./ydoc.ts";

type AnyMap = Y.Map<unknown>;
type FieldValue = [field: EntryDataField, value: Entry[EntryDataField]];
/**
 * A value for a late field. `seen`: the value's own item in the copy's map. `carried`: the copy held it as a value
 * carried over into it (LateField).
 */
export type LateValue = [field: EntryDataField, value: Entry[EntryDataField], seen: ItemRef, carried?: boolean];
const entriesOf = (doc: Y.Doc): AnyMap => doc.getMap<unknown>(MAP.entries);

/** The longest chain of moves that is followed between one copy and the note. */
const MAX_HOPS = 32;
/** The most copies and tombstones looked at around one note. */
const MAX_COPIES = 64;
/** How many values of a note's fields are looked at, at most. */
const MAX_VALUES = 4_096;

const originOf = (home: EntryHome, item: ItemRef): EntryOrigin => ({
  tableId: home.tableId,
  confidential: home.confidential,
  item,
});
const originKey = (o: EntryOrigin): string => `${o.tableId} ${o.confidential ? 1 : 0} ${o.item[0]} ${o.item[1]}`;
const byShown = (x: EntryHome, y: EntryHome): number =>
  entryCopyShownOver(x, y) ? -1 : entryCopyShownOver(y, x) ? 1 : 0;

// ---------------------------------------------------------------- what a copy holds of its own

/** Carry values over into a copy, where nobody set the field on it. The field's own key is left alone (heldValue). */
function carryOver(map: AnyMap, fields: ReadonlyArray<readonly [string, unknown]>): void {
  for (const [f, v] of fields) {
    if (fieldSetHere(map, f) || heldValue(map, f) === v) continue;
    map.set(carryKey(f), v);
  }
}

/** The fields of a copy that someone set on it after it was written, or as they moved it there. */
function changedIn(map: AnyMap | null, link: MoveLink | null): EntryDataField[] {
  if (!map) return [];
  return ENTRY_DATA_FIELDS.filter((f) => fieldSetHere(map, f) || !!link?.own.includes(f));
}

/** What a document holds of a note's values, as a tombstone lists it: per client, the clock past its last one. */
function seenIn(map: AnyMap | null): number[] {
  const ends = new Map<number, number>();
  let budget = MAX_VALUES;
  map?._map.forEach((last) => {
    for (let item: Y.Item | null = last; item && budget > 0; item = item.left, budget--) {
      const end = item.id.clock + item.length;
      if (end > (ends.get(item.id.client) ?? 0)) ends.set(item.id.client, end);
    }
  });
  return [...ends].flat();
}

/** The note's map in this document while it is still the copy with this item. */
function mapOfCopy(doc: Y.Doc, id: string, item: ItemRef): AnyMap | null {
  const value = entriesOf(doc).get(id);
  return value instanceof Y.Map && sameItem(entryItem(doc, id), item) ? (value as AnyMap) : null;
}

/**
 * Delete a copy of a note whose content lives on elsewhere, and leave its tombstone. Call it inside a transaction.
 * False when the document holds no such note.
 *
 * The server calls it once every copy below holds what this one held. A device that moves a note back into a
 * document that still holds an older copy of it cannot wait for that (`unsettled`): it leaves the fields someone set
 * on that copy as late fields, in the same document the copy was in, and they flow down from there.
 */
function retire(doc: Y.Doc, id: string, at: number, unsettled = false): boolean {
  const item = entryItem(doc, id);
  if (!item) return false;
  const entries = entriesOf(doc);
  const value = entries.get(id);
  const map = value instanceof Y.Map ? (value as AnyMap) : null;
  const link = readMoveLink(doc, id);
  const leaving = leavingFor(doc, id, item);
  const tomb: Tombstone = {
    item,
    from: link && originOf(link, link.item),
    seen: seenIn(map),
    own: changedIn(map, link),
    to: leaving.map((l) => l.to),
    at,
    unsettled,
  };
  const late: LateValue[] = [];
  if (unsettled && map) {
    for (const f of ENTRY_DATA_FIELDS) {
      const carried = !tomb.own.includes(f);
      if (carried && !map.has(carryKey(f))) continue;
      const v = normalizeEntryField(f, heldValue(map, f));
      const seen = valueItem(map, carried ? carryKey(f) : f);
      if (v !== undefined && seen) late.push([f, v, seen, carried]);
    }
  }
  entries.delete(id);
  // From here on the tombstone says where the note went.
  for (const l of leaving) entries.delete(l.key);
  entries.set(tombstoneKey(id, item, unsettled), tombstoneJson(tomb));
  putLate(entries, id, item, late);
  return true;
}

/** Leave values beside the tombstone of the copy that held them, each under the key of its own item. */
function putLate(entries: AnyMap, id: string, item: ItemRef, fields: readonly LateValue[]): void {
  for (const [f, v, seen, carried] of fields) {
    const key = lateKey(id, f, seen);
    if (!entries.has(key)) entries.set(key, lateFieldJson({ item, value: v, carried: carried === true }));
  }
}

/** The item of the value a map holds under a key: its last one, where Yjs merged several. */
function valueItem(map: AnyMap, key: string): ItemRef | null {
  const item = map._map.get(key);
  return item ? [item.id.client, item.id.clock + item.length - 1] : null;
}

/** A late field as it waits in a document. */
interface Late extends LateField {
  key: string;
  field: EntryDataField;
  seen: ItemRef;
  raw: unknown;
}

/** Every late field of a note in a document. It reads every key of the document. */
function latesIn(doc: Y.Doc, id: string): Late[] {
  const out: Late[] = [];
  const prefix = lateKeyPrefix(id);
  entriesOf(doc).forEach((raw, key) => {
    if (!key.startsWith(prefix) || out.length >= MAX_VALUES) return;
    const parsed = parseMarkerKey(key);
    const late = parsed?.kind === "late" ? normalizeLateField(raw) : null;
    if (parsed?.kind === "late" && late) out.push({ ...late, key, field: parsed.field, seen: parsed.seen, raw });
  });
  return out;
}

/** Whether the writer of a tombstone held the value a late field speaks for. */
const heldBy = (tomb: Tombstone, late: Late): boolean => seenHolds(tomb.seen, late.seen[0], late.seen[1]);

/**
 * Whether a late field still has something to say. The server's tombstone lists every value the server held when
 * the copy left, and each of those went down the chain first: a late field for one of them is a device's stale
 * word about a copy the server had taken away already.
 */
const lateStands = (tomb: Tombstone, late: Late): boolean => tomb.unsettled || !heldBy(tomb, late);

/**
 * Which of two late fields for one field of one copy says more: a value the tombstone's writer never held over one
 * it held, a value set on the copy over one carried over into it, then the later item.
 */
function lateOver(tomb: Tombstone, x: Late, y: Late): boolean {
  const rank = (l: Late): number[] => [heldBy(tomb, l) ? 0 : 1, l.carried ? 0 : 1, l.seen[1], l.seen[0]];
  const [rx, ry] = [rank(x), rank(y)];
  for (let k = 0; k < rx.length; k++) if (rx[k] !== ry[k]) return rx[k]! > ry[k]!;
  return false;
}

// ---------------------------------------------------------------- the mover

/** What a move takes from the copy it moves a note out of. */
export interface MoveSource {
  /** The link the moved note will carry. */
  link: MoveLink;
}

/**
 * Read, from the document a note is moved out of, what the move needs: the copy's item, the fields whose value the
 * mover is changing as it moves the note, and what the mover's view of the note (`shown`) took from older copies.
 * Null when the document holds no such note.
 */
export function moveSource(doc: Y.Doc, entry: Entry, home: EntryHome, shown: Entry | null = null): MoveSource | null {
  const item = entryItem(doc, entry.id);
  const old = item && readEntry(doc, entry.id, home);
  if (!item || !old) return null;
  const seen = shown ?? old;
  return { link: { ...originOf(home, item), own: ENTRY_DATA_FIELDS.filter((f) => seen[f] !== entry[f]) } };
}

/**
 * Say, in the document a note is moved out of, that the copy the move names is leaving for `to`. The viewer must be
 * able to write this document: that is what lets the move take the note out of it.
 */
export function writeMoveOut(
  doc: Y.Doc,
  id: string,
  source: MoveSource,
  to: EntryHome,
  origin: unknown = LOCAL_ORIGIN,
  at: number = timeNow(),
): void {
  const { item } = source.link;
  doc.transact(() => {
    if (!sameItem(entryItem(doc, id), item)) return;
    writeLeaveMark(doc, id, { tableId: to.tableId, confidential: to.confidential }, { item, at }, origin);
  }, origin);
}

/**
 * Write a moved note into its new document. The copy it was moved out of stays where it is: the server takes it
 * away once this one is stored (planSourceSteps). Without a link this is a plain write.
 *
 * A note moved back before the server took its old copy away finds that copy here. A copy never changes its link,
 * so the note is written as a new copy in its place, and the old copy leaves its tombstone, as if the server had
 * taken it away. The mover's note already holds what that copy held: it flowed down to it.
 */
export function writeMovedEntry(
  doc: Y.Doc,
  entry: Entry,
  link: MoveLink | null,
  origin: unknown = LOCAL_ORIGIN,
  at: number = timeNow(),
): void {
  if (!link) {
    writeEntry(doc, entry, origin);
    return;
  }
  doc.transact(() => {
    retire(doc, entry.id, at, true);
    const fields: Array<[string, unknown]> = ENTRY_FIELDS.map((f) => [f, entry[f]]);
    fields.push([FROM_KEY, moveLinkJson(link)]);
    entriesOf(doc).set(entry.id, new Y.Map<unknown>(fields));
  }, origin);
}

// ---------------------------------------------------------------- copies and chains

/** The documents that may hold a workshop's notes, by where their notes live. */
export interface EntryDocs {
  homes: readonly EntryHome[];
  /** The document, or null when it cannot be read. */
  doc(home: EntryHome): Y.Doc | null;
}

interface Copy extends EntryOrigin {
  home: EntryHome;
  doc: Y.Doc;
  link: MoveLink | null;
  /** The note's map; null for a note a client wrote as a plain object. */
  map: AnyMap | null;
}

/** One step along a chain of moves: a copy that is still there, or the tombstone of one that left. */
interface Hop {
  origin: EntryOrigin;
  copy: Copy | null;
  /** The copy this one was moved out of, as it says. */
  from: EntryOrigin | null;
  /** The fields that were set on this copy rather than carried over from the one before it. */
  changed: readonly EntryDataField[];
  /** For a copy that left: the late fields waiting beside its tombstone, which were set on it, if only now. */
  late?: ReadonlyMap<EntryDataField, { value: Entry[EntryDataField]; carried: boolean }>;
  /** The copy below this one was moved out of a document this reader cannot open, which this one left for. */
  hidden?: boolean;
}

/** The copies of one note that are there, and the documents to look up the ones that left in. */
interface Around {
  id: string;
  docs: EntryDocs;
  live: Copy[];
  /** The copies each copy was moved out of, once worked out. */
  ups: Map<Copy, Hop[]>;
  /** The copies that left, once looked for (goneCopies). */
  gone?: EntryOrigin[];
  /** The note's late fields in each document, once looked for. */
  lates: Map<Y.Doc, Late[]>;
}

function latesOf(a: Around, doc: Y.Doc): Late[] {
  let lates = a.lates.get(doc);
  if (!lates) a.lates.set(doc, (lates = latesIn(doc, a.id)));
  return lates;
}

function around(docs: EntryDocs, id: string): Around {
  const out: Around = { id, docs, live: [], ups: new Map(), lates: new Map() };
  for (const home of docs.homes) {
    if (out.live.length >= MAX_COPIES) break;
    const doc = docs.doc(home);
    const item = doc && entryItem(doc, id);
    if (!doc || !item) continue;
    const value = entriesOf(doc).get(id);
    out.live.push({
      ...originOf(home, item),
      home,
      doc,
      link: readMoveLink(doc, id),
      map: value instanceof Y.Map ? (value as AnyMap) : null,
    });
  }
  return out;
}

const homeOf = (o: EntryHome): EntryHome => ({ tableId: o.tableId, confidential: o.confidential });
const hopOf = (c: Copy): Hop => ({ origin: c, copy: c, from: c.link, changed: changedIn(c.map, c.link) });

/**
 * What the documents hold of the copy `at`: the copy, its tombstone, or nothing. A late field waiting beside a
 * tombstone was set on the copy that left, if only now.
 */
function hopAt(a: Around, at: EntryOrigin): Hop | null {
  const live = a.live.find((c) => sameOrigin(c, at));
  if (live) return hopOf(live);
  const doc = a.docs.doc(homeOf(at));
  const tomb = doc && readTombstone(doc, a.id, at.item);
  if (!doc || !tomb) return null;
  const best = new Map<EntryDataField, Late>();
  for (const l of latesOf(a, doc)) {
    if (!sameItem(l.item, at.item) || !lateStands(tomb, l)) continue;
    if (normalizeEntryField(l.field, l.value) === undefined) continue;
    const other = best.get(l.field);
    if (!other || lateOver(tomb, l, other)) best.set(l.field, l);
  }
  const late = new Map<EntryDataField, { value: Entry[EntryDataField]; carried: boolean }>();
  for (const [f, l] of best) late.set(f, { value: normalizeEntryField(f, l.value)!, carried: l.carried });
  return { origin: at, copy: null, from: tomb.from, changed: tomb.own, late };
}

/**
 * Whether the document of the copy `at` says that copy left, or is leaving, for `to`: by its leave mark while the
 * copy is there, by its tombstone afterwards. Only someone who can write that document can say so.
 */
function leftFor(a: Around, at: EntryOrigin, to: EntryHome): boolean {
  const doc = a.docs.doc(homeOf(at));
  if (!doc) return false;
  const tomb = readTombstone(doc, a.id, at.item);
  if (tomb) return tomb.to.some((h) => sameHome(h, to));
  const mark = readLeaveMark(doc, a.id, homeOf(to));
  return !!mark && sameItem(mark.item, at.item);
}

/** When the document of the copy `at` says that copy left for `to`; 0 when it does not say. */
function leftAt(a: Around, at: EntryOrigin, to: EntryHome): number {
  const doc = a.docs.doc(homeOf(at));
  if (!doc) return 0;
  const tomb = readTombstone(doc, a.id, at.item);
  if (tomb) return tomb.at;
  const mark = readLeaveMark(doc, a.id, homeOf(to));
  return mark && sameItem(mark.item, at.item) ? mark.at : 0;
}

/**
 * Whether a copy that names `from` as where it came from was moved out of `at` by way of a document this reader
 * cannot open: `from` is in such a document, and the document of `at` says `at` left for it. A scribe sees a note
 * leave one table for another table's confidential notes and come back out of them; the two ends are one note.
 */
function throughHidden(a: Around, at: EntryOrigin, from: EntryOrigin): boolean {
  return !sameHome(from, at) && a.docs.doc(homeOf(from)) === null && leftFor(a, at, from);
}

/**
 * The copies a copy was moved out of, nearest first: up its links, as far as each copy's own document says it left
 * for the next one down.
 */
function above(a: Around, start: Hop): Hop[] {
  const seen = new Set<string>([originKey(start.origin)]);
  const out: Hop[] = [];
  let lower = start;
  for (let hop = 0; hop < MAX_HOPS && lower.from; hop++) {
    const at = lower.from;
    let up: Hop | null = null;
    if (a.docs.doc(homeOf(at)) === null) {
      // The copy above is in a document this reader cannot open: a copy that left for there stands in for it.
      // Where the note went there more than once, the copy that left last is the one that came back out.
      const stand = [...a.live, ...goneCopies(a)]
        .filter((c) => !seen.has(originKey(c)) && throughHidden(a, c, at))
        .map((c) => ({ c, left: leftAt(a, c, at) }))
        .sort((x, y) => y.left - x.left)[0]?.c;
      const hop = stand ? hopAt(a, stand) : null;
      up = hop && { ...hop, hidden: true };
    } else if (!seen.has(originKey(at)) && leftFor(a, at, lower.origin)) {
      up = hopAt(a, at);
    }
    if (!up) break;
    seen.add(originKey(up.origin));
    out.push(up);
    lower = up;
  }
  return out;
}

/**
 * Every copy of the note that left a document this reader can open, by its tombstone. It reads every key of those
 * documents, so it is only for a reader who cannot open them all, where a chain runs through one it cannot.
 */
function goneCopies(a: Around): EntryOrigin[] {
  if (a.gone) return a.gone;
  const out: EntryOrigin[] = [];
  for (const home of a.docs.homes) {
    const doc = a.docs.doc(home);
    if (!doc) continue;
    for (const key of entriesOf(doc).keys()) {
      const parsed = key.startsWith("~x~") || key.startsWith("~u~") ? parseMarkerKey(key) : null;
      if (parsed?.kind === "moved" && parsed.id === a.id && out.length < MAX_COPIES)
        out.push(originOf(home, parsed.item));
    }
  }
  return (a.gone = out);
}

/** The copies a copy that is there was moved out of, nearest first. */
function upOf(a: Around, copy: Copy): Hop[] {
  let up = a.ups.get(copy);
  if (!up) a.ups.set(copy, (up = above(a, hopOf(copy))));
  return up;
}

/** Every copy still there that was moved out of `start`, however many moves ago. */
function liveBelow(a: Around, start: EntryOrigin): Copy[] {
  return a.live.filter((c) => !sameOrigin(c, start) && upOf(a, c).some((h) => sameOrigin(h.origin, start)));
}

/**
 * Whether a copy is on its way to a document this reader cannot open, as its own document says. The note is there
 * now for those who can open it; a reader who cannot no longer shows it here. That keeps a note marked confidential
 * out of view at once, before the server takes the public copy away. The server drops a leave mark nothing came of
 * (staleLeaveMarks), and the copy shows again.
 */
function away(a: Around, c: Copy): boolean {
  return leavingFor(c.doc, a.id, c.item).some((l) => a.docs.doc(homeOf(l.to)) === null);
}

/** The copies nothing was moved out of: the note, and any duplicate concurrent moves left. */
function endsOf(a: Around): Copy[] {
  const here = a.live.filter((c) => !away(a, c));
  const ends = here.filter((c) => !liveBelow(a, c).length);
  if (ends.length) return ends;
  // The note went on from every copy this reader holds, and its last move was into a document the reader cannot
  // open (moved to another table, then marked confidential, before the server took the first copy away): the
  // copies it left behind on the way are not the note either.
  if (here.length < a.live.length) return [];
  // Links that lead in a circle are nobody's honest work: then every copy is a candidate.
  return here;
}

/**
 * The copies a delete mark takes with it: those the deleted copy was moved from, and those moved out of it or out
 * of one of them. Two moves at once take a note to two places; whoever deletes it in one deletes the note.
 */
function doomedCopies(a: Around): Set<Copy> {
  const doomed = new Set<Copy>();
  if (!a.live.length) return doomed;
  for (const home of a.docs.homes) {
    const doc = a.docs.doc(home);
    for (const mark of doc ? deleteMarksOf(doc, a.id).slice(0, MAX_COPIES) : []) {
      const deleted: Hop = { origin: originOf(home, mark.item), copy: null, from: mark.from, changed: [] };
      // The deleted copy and the copies it was moved from, as far as each one's own document says it left: a mark
      // reaches up only through documents whose writers let the note go.
      const line = [deleted.origin, ...above(a, deleted).map((h) => h.origin)];
      // Whoever wrote the mark can write this document, so they could have said where the copy left for as well:
      // a copy that says it is one of those moved goes too, leave mark or not, and so does all below it. Such a
      // claim only ever takes the copy that makes it.
      const under = (h: Hop): boolean =>
        line.some((o) => sameOrigin(h.origin, o) || (!!h.from && sameOrigin(h.from, o)));
      for (const c of a.live) if (under(hopOf(c)) || upOf(a, c).some(under)) doomed.add(c);
    }
  }
  return doomed;
}

/** What the documents hold about a note, without the copies a delete mark takes with it. */
function standing(docs: EntryDocs, id: string): { a: Around; doomed: Set<Copy> } {
  const all = around(docs, id);
  const doomed = doomedCopies(all);
  if (!doomed.size) return { a: all, doomed };
  return { a: { ...all, live: all.live.filter((c) => !doomed.has(c)), ups: new Map() }, doomed };
}

/**
 * A copy as it should read: its own value in the fields someone set on it, and in every other field what flows down
 * to it from the copies it was moved out of. A field set on a copy that has left no longer flows from above it: what
 * that copy held went down the chain before it left, or waits beside its tombstone as a late field and flows from
 * there.
 */
function settled(a: Around, copy: Copy): Entry | null {
  const own = readEntry(copy.doc, a.id, copy.home);
  if (!own) return null;
  const flow = new Map<EntryDataField, Entry[EntryDataField]>();
  for (const hop of [...upOf(a, copy)].reverse()) {
    if (!hop.copy) {
      for (const f of hop.changed) flow.delete(f);
      // What was set on the copy that left flows from here; what was only carried over into it, where nothing else
      // flows any more.
      hop.late?.forEach((l, f) => {
        if (!l.carried || !flow.has(f)) flow.set(f, l.value);
      });
    } else {
      const here = readEntry(hop.copy.doc, a.id, hop.copy.home);
      const kept = new Set<string>(hop.changed);
      for (const f of here ? ENTRY_DATA_FIELDS : []) if (kept.has(f) || !flow.has(f)) flow.set(f, here![f]);
    }
    // Nobody here can tell what was set on the copy in between: the copy below it holds what it holds.
    if (hop.hidden) flow.clear();
  }
  if (!flow.size) return own;
  const kept = new Set<string>(changedIn(copy.map, copy.link));
  const out: Record<string, unknown> = { ...own };
  for (const [f, v] of flow) if (!kept.has(f)) out[f] = v;
  return out as unknown as Entry;
}

/** The fields in which a copy does not yet hold what flows down to it. */
function unsettled(a: Around, copy: Copy): FieldValue[] {
  const own = readEntry(copy.doc, a.id, copy.home);
  const want = own && settled(a, copy);
  if (!own || !want) return [];
  return ENTRY_DATA_FIELDS.filter((f) => want[f] !== own[f]).map((f): FieldValue => [f, want[f]]);
}

/**
 * The copies of a note that are the note: those nothing was moved out of. More than one means concurrent moves
 * left a duplicate. Every reader shows the first; the server removes the others on its own schedule.
 */
export function entryCopies(docs: EntryDocs, id: string): EntryHome[] {
  return endsOf(standing(docs, id).a)
    .sort(byShown)
    .map((c) => c.home);
}

/**
 * Whether the copy of a note in `home` is one a delete mark takes with it: every reader hides it, and the server
 * deletes it on its next pass. A note written under the same id meanwhile (an undo of the delete) is not written
 * into that copy: it would go with it.
 */
export function deletedCopy(docs: EntryDocs, id: string, home: EntryHome): boolean {
  for (const c of standing(docs, id).doomed) if (sameHome(c.home, home)) return true;
  return false;
}

/**
 * The copies of a note that led to the copy in `home`, with that one: what a change to that copy must leave alone.
 * Every other copy is a duplicate concurrent moves left.
 */
export function entryLineage(docs: EntryDocs, id: string, home: EntryHome): EntryHome[] {
  const { a } = standing(docs, id);
  const copy = a.live.find((c) => sameHome(c.home, home));
  if (!copy) return [];
  return [copy.home, ...upOf(a, copy).flatMap((h) => (h.copy ? [h.copy.home] : []))];
}

/** What a note's duplicates hold that the copy every reader shows does not (duplicateEdits). */
export interface DuplicateEdits {
  /** The copy every reader shows. */
  home: EntryHome;
  item: ItemRef;
  fields: Array<[field: EntryDataField, value: Entry[EntryDataField]]>;
  /** The duplicates those values are in. */
  from: EntryHome[];
}

/**
 * The changes that would go with a note's duplicates: the fields someone set on a duplicate a move left, or changed
 * as they moved the note there, that nobody set on the copy every reader shows, where a move left that one too. Two
 * moves at once leave a note in two places, and a device that was offline may have moved the note and gone on
 * editing it in the place that loses. The
 * server writes these into the shown copy before it removes the duplicates (writeDuplicateEdits); a device leaves
 * such a duplicate for the server. Null when there is nothing of the kind.
 */
export function duplicateEdits(docs: EntryDocs, id: string): DuplicateEdits | null {
  const { a } = standing(docs, id);
  const [kept, ...others] = endsOf(a).sort(byShown);
  // Only between copies that moves left. A copy written without a link (a note written again, or rescued from a
  // table that is going) holds what its writer meant it to hold, in every field.
  const held = kept?.map && kept.link ? readEntry(kept.doc, id, kept.home) : null;
  if (!kept || !held || !others.length) return null;
  const own = new Set<string>(changedIn(kept.map, kept.link));
  const fields: DuplicateEdits["fields"] = [];
  const from: EntryHome[] = [];
  for (const other of others) {
    const theirs = other.link ? readEntry(other.doc, id, other.home) : null;
    if (!theirs) continue;
    for (const f of changedIn(other.map, other.link)) {
      if (own.has(f) || sameJson(theirs[f], held[f]) || fields.some(([g]) => g === f)) continue;
      fields.push([f, theirs[f]]);
      if (!from.includes(other.home)) from.push(other.home);
    }
  }
  return fields.length ? { home: kept.home, item: kept.item, fields, from } : null;
}

/**
 * Write a duplicate's changes into the copy every reader shows, as values set on it. Call it inside a transaction
 * on that copy's document. False when the document no longer holds that copy: look again.
 */
export function writeDuplicateEdits(doc: Y.Doc, id: string, edits: DuplicateEdits): boolean {
  const map = mapOfCopy(doc, id, edits.item);
  if (!map) return false;
  const own = new Set<string>(changedIn(map, readMoveLink(doc, id)));
  for (const [f, v] of edits.fields) if (!own.has(f)) map.set(f, v);
  return true;
}

/**
 * A note as every reader shows it, from the documents this reader can open: the copy nothing was moved out of,
 * with what flows down to it from the copies it was moved out of. The server writes exactly that into the note
 * before it takes those copies away, so nothing changes in view when it does. Null for a note that is not there, or
 * that was deleted: a copy the deleted one was moved out of is not shown while it waits for the server.
 */
export function shownEntry(docs: EntryDocs, id: string): Entry | null {
  const { a } = standing(docs, id);
  const shown = endsOf(a).sort(byShown)[0];
  return shown ? settled(a, shown) : null;
}

// ---------------------------------------------------------------- the server's two passes

/** One change to one document. `run` is called inside a transaction on that document. */
export interface SettleStep {
  home: EntryHome;
  /** False when the document changed since the plan was made: plan again. */
  run(doc: Y.Doc): boolean;
}

/** A late field the first pass dealt with: the second clears it while it still holds this value. */
export interface HandledLate {
  home: EntryHome;
  key: string;
  value: unknown;
}

export interface CopyPlan {
  steps: SettleStep[];
  late: HandledLate[];
  /** The documents whose copy of a note the second pass relies on: store them first. */
  targets: EntryHome[];
}

/**
 * The first pass. It writes only to copies that stay, and deletes only what was deleted: the copies a delete mark
 * takes with it go, each copy takes what flows down to it from the copies it was moved out of, and a late field
 * goes into the nearest copy below the one it was written for. Run these and store their documents before
 * planSourceSteps: only then may an old copy go.
 */
export function planCopySteps(docs: EntryDocs, ids: Iterable<string>, now: number = timeNow()): CopyPlan {
  const steps: SettleStep[] = [];
  const late: HandledLate[] = [];
  const targets: EntryHome[] = [];
  const aim = (home: EntryHome): void => {
    if (!targets.some((t) => sameHome(t, home))) targets.push(home);
  };
  const carry = (id: string, target: Copy, fields: FieldValue[]): void => {
    aim(target.home);
    if (!fields.length || !target.map) return;
    steps.push({
      home: target.home,
      run: (doc) => {
        const map = mapOfCopy(doc, id, target.item);
        if (!map) return false;
        carryOver(map, fields);
        return true;
      },
    });
  };
  for (const id of ids) {
    const { a, doomed } = standing(docs, id);
    for (const c of doomed) {
      steps.push({
        home: c.home,
        run: (doc) => {
          // With a mark of its own, so a device that held an edit to this copy knows it was deleted.
          if (sameItem(entryItem(doc, id), c.item)) deleteEntry(doc, id, undefined, now);
          return true;
        },
      });
    }
    for (const copy of a.live) {
      if (upOf(a, copy).some((h) => h.copy || h.late?.size)) carry(id, copy, unsettled(a, copy));
    }
    for (const home of docs.homes) {
      const doc = docs.doc(home);
      if (!doc) continue;
      for (const l of latesOf(a, doc)) {
        late.push({ home, key: l.key, value: l.raw });
        // It flows down from the tombstone of the copy it was set on, with everything else (settled). Where that
        // tombstone is gone and the note is back in this document, it goes into the note here.
        const value = normalizeEntryField(l.field, l.value);
        const here = a.live.find((c) => sameHome(c.home, home));
        if (value === undefined || !here || readTombstone(doc, id, l.item)) continue;
        if (!changedIn(here.map, here.link).includes(l.field)) carry(id, here, [[l.field, value]]);
      }
    }
  }
  return { steps, late, targets };
}

export interface SourcePlan {
  steps: SettleStep[];
  /** Something is left for the first pass: plan both again. */
  more: boolean;
}

export interface SourceOptions {
  now?: number;
  /** The most marks and tombstones a document keeps (MARKER_LIMITS.perDocument). */
  markers?: number;
  /**
   * Whether this copy of a note is stored for good. A copy that is not keeps every copy above it: an old copy only
   * goes once what took its place would survive a restart. Without it every copy counts as stored.
   */
  stored?: (home: EntryHome, id: string, item: ItemRef) => boolean;
  /** Whether to drop this note's leave marks that nothing came of (staleLeaveMarks): they have stayed long enough. */
  stale?: (id: string) => boolean;
}

/**
 * The second pass, once the first is stored: delete each copy whose note lives on below it, once every copy below
 * holds what flows down to it, and leave a tombstone; clear the late fields the first pass dealt with; and keep each
 * document's markers within their bounds, the oldest going first.
 */
export function planSourceSteps(
  docs: EntryDocs,
  ids: Iterable<string>,
  handled: readonly HandledLate[] = [],
  opts: SourceOptions = {},
): SourcePlan {
  const now = opts.now ?? timeNow();
  const steps: SettleStep[] = [];
  let more = false;
  for (const id of ids) {
    const { a, doomed } = standing(docs, id);
    if (doomed.size) more = true;
    for (const source of a.live) {
      const lower = liveBelow(a, source);
      if (!lower.length) continue;
      const waits = (c: Copy): boolean => unsettled(a, c).length > 0 || opts.stored?.(c.home, id, c.item) === false;
      if (lower.some((c) => !c.map || waits(c))) {
        // A copy that is no map takes nothing in: the copy above it stays, and both show as one note.
        if (lower.every((c) => c.map)) more = true;
        continue;
      }
      const planned = JSON.stringify(readEntry(source.doc, id, source.home));
      steps.push({
        home: source.home,
        run: (doc) => {
          if (!sameItem(entryItem(doc, id), source.item)) return true;
          // Edited since the plan: the first pass has to see it before the copy goes.
          if (JSON.stringify(readEntry(doc, id, source.home)) !== planned) return false;
          return retire(doc, id, now);
        },
      });
    }
  }
  for (const id of ids) {
    if (opts.stale?.(id) !== true) continue;
    for (const mark of staleLeaveMarks(docs, id)) {
      steps.push({
        home: mark.home,
        run: (doc) => {
          if (sameItem(entryItem(doc, id), mark.item)) entriesOf(doc).delete(mark.key);
          return true;
        },
      });
    }
  }
  for (const late of handled) {
    steps.push({
      home: late.home,
      run: (doc) => {
        const entries = entriesOf(doc);
        if (!entries.has(late.key) || !sameJson(entries.get(late.key), late.value)) return true;
        entries.delete(late.key);
        // The field was set on the copy that left, if only now: nothing from above that copy flows over it.
        const parsed = parseMarkerKey(late.key);
        const field = normalizeLateField(late.value);
        if (parsed?.kind !== "late" || !field || field.carried) return true;
        const { item } = field;
        const tomb = readTombstone(doc, parsed.id, item);
        const stands = tomb && (tomb.unsettled || !seenHolds(tomb.seen, parsed.seen[0], parsed.seen[1]));
        if (tomb && stands && !tomb.own.includes(parsed.field)) {
          const key = tombstoneKey(parsed.id, item, tomb.unsettled);
          entries.set(key, tombstoneJson({ ...tomb, own: [...tomb.own, parsed.field] }));
        }
        return true;
      },
    });
  }
  const limit = opts.markers ?? MARKER_LIMITS.perDocument;
  for (const home of docs.homes) {
    const doc = docs.doc(home);
    const drop = doc ? markersToDrop(doc, limit, now) : [];
    if (!drop.length) continue;
    steps.push({
      home,
      run: (target) => {
        const entries = entriesOf(target);
        for (const key of drop) entries.delete(key);
        return true;
      },
    });
  }
  return { steps, more };
}

const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** A leave mark nothing came of: the copy it names is still the note, and the document it names holds no trace. */
export interface StaleLeaveMark {
  home: EntryHome;
  key: string;
  item: ItemRef;
}

/**
 * The leave marks of a note that nothing came of: the copy is there with nothing moved out of it, and the document
 * it was leaving for is gone, or holds neither a copy that names this one nor the tombstone of one. The move's
 * second write was refused (the document was full), or never arrived. Only a reader that can open every document
 * of the workshop can tell: the server, which drops such a mark once it has stayed a while, so the note shows
 * where it was for everyone again.
 */
export function staleLeaveMarks(docs: EntryDocs, id: string): StaleLeaveMark[] {
  const all = around(docs, id);
  const out: StaleLeaveMark[] = [];
  for (const c of all.live) {
    const leaving = leavingFor(c.doc, id, c.item);
    if (!leaving.length || liveBelow(all, c).length) continue;
    for (const l of leaving) {
      const to = homeOf(l.to);
      const dest = docs.doc(to);
      const arrived =
        dest !== null &&
        (all.live.some((x) => sameHome(x.home, to) && !!x.link && sameOrigin(x.link, c)) ||
          goneCopies(all).some((g) => {
            if (!sameHome(g, to)) return false;
            const from = readTombstone(dest, id, g.item)?.from;
            return !!from && sameOrigin(from, c);
          }));
      if (!arrived) out.push({ home: c.home, key: l.key, item: c.item });
    }
  }
  return out;
}

/**
 * Marker keys a document should lose: ones nobody can read, oversized ones, and the oldest marks and tombstones
 * past the limit. A late field is not among them: it goes with its note's pass.
 */
export function markersToDrop(
  doc: Y.Doc,
  limit: number = MARKER_LIMITS.perDocument,
  now: number = timeNow(),
): string[] {
  const drop: string[] = [];
  const marks: Array<{ key: string; at: number }> = [];
  entriesOf(doc).forEach((value, key) => {
    if (!isMarkerKey(key)) return;
    const parsed = parseMarkerKey(key);
    if (!parsed) {
      drop.push(key);
      return;
    }
    if (parsed.kind === "late") return;
    const mark =
      parsed.kind === "deleted"
        ? normalizeDeleteMark(value)
        : parsed.kind === "leaving"
          ? normalizeLeaveMark(value)
          : normalizeTombstone(value);
    if (!mark || JSON.stringify(value).length > MARKER_LIMITS.bytes) drop.push(key);
    // A leave mark is for a copy that is there. The copy it names came into this document before it did.
    else if (parsed.kind === "leaving" && !sameItem(mark.item, entryItem(doc, parsed.id))) drop.push(key);
    // A time from the future would outlive every honest marker.
    else marks.push({ key, at: Math.min(mark.at, now) });
  });
  if (marks.length > limit) {
    marks.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const m of marks.slice(0, marks.length - limit)) drop.push(m.key);
  }
  return drop;
}

/**
 * Run both passes on documents held in memory, each step in a transaction with `origin`, until nothing is left:
 * what the server does across its stores, for a workspace without one and for tests.
 */
export function settleMoves(docs: EntryDocs, ids: Iterable<string>, origin: unknown, opts: SourceOptions = {}): void {
  const list = [...ids];
  const run = (steps: readonly SettleStep[]): void => {
    for (const step of steps) {
      const doc = docs.doc(step.home);
      if (doc) doc.transact(() => void step.run(doc), origin);
    }
  };
  for (let round = 0; round < MAX_HOPS; round++) {
    const copies = planCopySteps(docs, list, opts.now);
    run(copies.steps);
    const sources = planSourceSteps(docs, list, copies.late, opts);
    run(sources.steps);
    if (!sources.more) return;
  }
}

// ---------------------------------------------------------------- a device whose copy of a note left

/** An edit this device holds to a note whose copy just left its document. `entry` is the note as it held it. */
export type Orphan =
  /** The note moved: these fields hold values nobody else saw. */
  | { kind: "late"; id: string; item: ItemRef; fields: LateValue[]; entry: Entry }
  /** The copy went without a word (a device on an earlier build moved or deleted it, or its tombstone is gone). */
  | { kind: "unknown"; id: string; entry: Entry };

/** The last value a deleted map held under a key, while Yjs still has it. */
export interface OrphanOptions {
  /**
   * Count a value carried over into the copy as one its holder alone may have: for the server, which carries values
   * over and holds every one it confirmed. A device leaves it out: what it holds of those came from the server.
   */
  carried?: boolean;
  /**
   * Whether this device may hold changes to the note that an earlier session of it made and never sent (its list of
   * unconfirmed changes, as it was kept). Without it a device speaks only for the values it set itself, in this
   * session: every other value it holds came from the server, which speaks for those.
   */
  earlier?: (id: string) => boolean;
}

function lastValue(map: AnyMap, key: string): unknown {
  const item = map._map.get(key);
  if (!item || !(item.content instanceof Y.ContentAny)) return undefined;
  return item.content.getContent()[item.length - 1] as unknown;
}

/** What a deleted map held in a field, as heldValue reads a map that is there. */
function lastHeld(map: AnyMap, field: string): unknown {
  const item = map._map.get(field);
  const carried = item && item.origin === null ? lastValue(map, carryKey(field)) : undefined;
  return carried !== undefined ? carried : lastValue(map, field);
}

/**
 * The notes whose copy in this document a transaction from elsewhere just deleted, while this device held it. Call
 * it for every such transaction from the document's "afterTransaction" event, which comes before Yjs drops what the
 * deleted maps held. A note deleted on purpose is not listed: the delete wins, as it always did.
 */
export function orphanedEdits(doc: Y.Doc, tr: Y.Transaction, home: EntryHome, opts: OrphanOptions = {}): Orphan[] {
  const entries = entriesOf(doc);
  const keys = (tr.changed as Map<unknown, Set<string | null>>).get(entries);
  if (!keys) return [];
  const out: Orphan[] = [];
  let budget = MAX_VALUES;
  for (const key of keys) {
    if (key === null || isMarkerKey(key)) continue;
    for (let item = entries._map.get(key) ?? null; item && budget > 0; item = item.left, budget--) {
      if (!item.deleted || !(item.content instanceof Y.ContentType)) continue;
      // Deleted by this transaction, and held before it.
      if (!Y.isDeleted(tr.deleteSet, item.id)) continue;
      if ((tr.beforeState.get(item.id.client) ?? 0) <= item.id.clock) continue;
      const map = item.content.type;
      if (!(map instanceof Y.Map)) continue;
      const orphan = orphanOf(doc, key, [item.id.client, item.id.clock], map as AnyMap, home, opts);
      if (orphan) out.push(orphan);
    }
  }
  return out;
}

function orphanOf(
  doc: Y.Doc,
  id: string,
  item: ItemRef,
  map: AnyMap,
  home: EntryHome,
  opts: OrphanOptions,
): Orphan | null {
  const carried = opts.carried === true;
  if (readDeleteMark(doc, id, item)) return null;
  const raw = Object.fromEntries(ENTRY_FIELDS.map((f) => [f, lastHeld(map, f)]));
  const entry = normalizeEntry(
    { ...raw, id, table: home.tableId, confidential: home.confidential },
    { fallbackAt: EPOCH_ISO },
  );
  if (!entry) return null;
  const tomb = readTombstone(doc, id, item);
  if (!tomb) return { kind: "unknown", id, entry };
  const fields: LateValue[] = [];
  const all = carried || opts.earlier?.(id) === true;
  for (const f of ENTRY_DATA_FIELDS) {
    const own = map._map.get(f);
    const carry = carried && own && own.origin === null ? map._map.get(carryKey(f)) : undefined;
    const current = carry ?? own;
    if (!current || !(current.content instanceof Y.ContentAny)) continue;
    if (seenHolds(tomb.seen, current.id.client, current.id.clock + current.length - 1)) continue;
    // A value someone else set reached this device through the server. Many devices hold it, and not all of them
    // the latest: the server alone says what it was.
    if (!all && current.id.client !== doc.clientID) continue;
    const value = normalizeEntryField(f, lastValue(map, carry ? carryKey(f) : f));
    if (value !== undefined)
      fields.push([f, value, [current.id.client, current.id.clock + current.length - 1], !!carry]);
  }
  return fields.length ? { kind: "late", id, item, fields, entry } : null;
}

/** Write a device's late edits beside the tombstone of the note they were made to: the server takes them on. */
export function writeLateFields(
  doc: Y.Doc,
  id: string,
  item: ItemRef,
  fields: readonly LateValue[],
  origin: unknown = LOCAL_ORIGIN,
): void {
  if (!fields.length) return;
  doc.transact(() => putLate(entriesOf(doc), id, item, fields), origin);
}
