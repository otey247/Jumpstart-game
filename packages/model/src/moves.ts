// Moving a note between documents, and deleting one, without losing what someone else did to it meanwhile
// (docs/architecture.md, "Moves and deletes").
//
// A note's home is a document, so a move spans two documents and no Yjs transaction covers both. A field set on a
// note's map is lost when that map is deleted at the same time, and a delete in one document says nothing in
// another. So a device never deletes the copy it moves a note out of, and no copy of a note goes without a word:
//
// - The mover writes the note whole into its new document, with a link (FROM_KEY) that names the old copy: its
//   document and its item. In the old document it writes only a leave mark: which copy is leaving, and where to.
//   A link counts only with the leave mark beside the copy it names, so nobody moves or deletes a note in a document
//   they cannot write. Other copies of the note the mover saw are named and marked the same way (MoveLink.also).
// - Links and leave marks make a note's copies, those that are there and those that are gone, one group (groupsOf).
//   So does being in one document: whoever can write one of them can write the others. Several people may move one
//   note at once, to several places or to one, from copies the others never saw: it stays one group.
// - Of a group's copies one is the note (standingCopy): one that nothing else was moved out of, of the latest
//   life (LIFE_KEY), the confidential one first, then the one moved last (MoveLink.count), then by table id. Every
//   reader and the server pick the same one from the same documents.
// - Every value of a field has a version, one past the value its writer saw there (ydoc.ts, versionOf). The note
//   holds the latest value of each field any copy of its group holds, so an edit that reaches an old copy after the
//   move is in view at once, and no value ever comes back over one whose writer had seen it.
// - The server finishes the move, in two passes. First the copy that is the note takes the values it lacks, under
//   keys of their own (carryKey) so nothing anyone sets on it is overwritten (planCopySteps), and is stored. Then
//   the server deletes each other copy and leaves a tombstone that says where it came from, where it left for, and
//   which values of it the server held (planSourceSteps). A tombstone holds none of the note's content.
// - When two devices write one note into one document at once, Yjs keeps one of the two maps and drops the other.
//   Whoever sees that happen while they still hold the dropped one (the server, or the device that made it) leaves a
//   tombstone for it (orphanedEdits), so what names it still finds the note.
// - A device that learns its copy of a note is gone, while it holds a value it set there that the tombstone's writer
//   never held, writes that value as a late field beside the tombstone, under a key that names the value's own item.
//   The server does the same for the values it held when a device took a copy away. A late field counts like a value
//   of the copy it was set on; the server carries it into the note wherever it lives now, and clears it.
// - A device that deletes a note says so with a delete mark that names the copy it deleted (deleteEntry). Every
//   reader hides, and the server deletes, every copy of the group. A note written again after that is a new life of
//   the note (LIFE_KEY), which the mark does not reach.
// - A reader who cannot open a confidential document that a public copy left for shows no public copy of the group:
//   someone may have marked the note confidential while someone else moved it on (hiddenFrom). The server, which can open them all,
//   says when that is over: the note is back in a public document, or never arrived where it was leaving for.
// - A leave mark nothing came of (the write to the other document was refused, or never arrived) is dropped by the
//   server once it has stayed a while (staleLeaveMarks).
//
// A device on a build from before this does none of it: it deletes the old copy itself and writes a new one without
// a link, and what raced that move or delete is lost as it always was. Nothing here is worse for it.

import * as Y from "yjs";
import {
  FROM_KEY,
  LIFE_KEY,
  MARKER_LIMITS,
  MAX_ALSO,
  MAX_LEFT_FOR,
  isMarkerKey,
  lateFieldJson,
  lateKey,
  leaveMarkJson,
  normalizeDeleteMark,
  normalizeLateField,
  normalizeLeaveMark,
  normalizeMoveLink,
  normalizeTombstone,
  parseMarkerKey,
  readCount,
  sameHome,
  sameItem,
  seenHolds,
  tombstoneJson,
  tombstoneKey,
  type EntryOrigin,
  type ItemRef,
  type MarkerKey,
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
  carryValue,
  deleteEntry,
  entryItem,
  heldKey,
  heldVersion,
  leavingFor,
  newCopy,
  readDeleteMark,
  readEntry,
  readLife,
  readMoveLink,
  readTombstone,
  unversioned,
  versionOf,
  writeEntry,
  writeLeaveMark,
  type CopyStart,
  type EntryHome,
  type FieldVersions,
} from "./ydoc.ts";

type AnyMap = Y.Map<unknown>;
type Value = Entry[EntryDataField];
/** A value of a field, with its version (ydoc.ts, versionOf). */
export type FieldValue = [field: EntryDataField, value: Value, version: number];
/** A value for a late field. `seen`: the value's own item in the copy's map. */
export type LateValue = [field: EntryDataField, value: Value, version: number, seen: ItemRef];
const entriesOf = (doc: Y.Doc): AnyMap => doc.getMap<unknown>(MAP.entries);

/**
 * The most copies of one note looked at in one document, those that are gone included: the latest ones. Counted for
 * each document, so whoever fills one they can write takes nothing out of view that another one says.
 */
const MAX_COPIES = 256;
/** How many values of a note's fields are looked at in one document, at most. */
const MAX_VALUES = 4_096;
/**
 * How far past a field's own version what other copies say can push the next one. Far more than anyone sets while a
 * move is on its way, and far too little for a forged version to use up the numbers (MAX_COUNT).
 */
const MAX_VERSION_LEAP = 1_000;

const homeOf = (o: EntryHome): EntryHome => ({ tableId: o.tableId, confidential: o.confidential });
const originOf = (home: EntryHome, item: ItemRef): EntryOrigin => ({ ...homeOf(home), item });
const originKey = (o: EntryOrigin): string => `${homeKey(o)} ${o.item[0]} ${o.item[1]}`;
const homeKey = (o: EntryHome): string => `${o.tableId} ${o.confidential ? 1 : 0}`;
const moveKey = (move: ItemRef): string => `${move[0]} ${move[1]}`;
const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- one copy, as it goes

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

/** The last value a map held under a key, or holds: a deleted map keeps it until Yjs drops it. */
function lastValue(map: AnyMap, key: string): unknown {
  const item = map._map.get(key);
  if (!item || !(item.content instanceof Y.ContentAny)) return undefined;
  return item.content.getContent()[item.length - 1] as unknown;
}

/** The item of the value a map holds, or held, under a key: its last one, where Yjs merged several. */
function valueItem(map: AnyMap, key: string): ItemRef | null {
  const item = map._map.get(key);
  return item ? [item.id.client, item.id.clock + item.length - 1] : null;
}

/** What a copy holds, or held, in its fields that is later than these versions. */
function valuesAbove(map: AnyMap, versions: FieldVersions): LateValue[] {
  const out: LateValue[] = [];
  for (const f of ENTRY_DATA_FIELDS) {
    const version = heldVersion(map, f);
    if (version <= (versions[f] ?? 0)) continue;
    const key = heldKey(map, f);
    const value = normalizeEntryField(f, unversioned(lastValue(map, key)));
    const seen = valueItem(map, key);
    if (value !== undefined && seen) out.push([f, value, version, seen]);
  }
  return out;
}

const versionsIn = (map: AnyMap | null): FieldVersions =>
  map ? Object.fromEntries(ENTRY_DATA_FIELDS.map((f) => [f, heldVersion(map, f)])) : {};

/** The highest version among them. */
const highest = (versions: FieldVersions): number => Math.max(0, ...Object.values(versions));

/**
 * Delete a copy of a note that lives on in another one, and leave its tombstone. Call it inside a transaction.
 * False when the document holds no such note.
 *
 * The server calls it once the copy that is the note holds what this one held. A device cannot wait for that: it
 * gives the versions of the copy that takes over (`over`), and what this one holds beyond them waits beside the
 * tombstone as late fields.
 */
function retire(doc: Y.Doc, id: string, at: number, over: FieldVersions | null = null): boolean {
  const item = entryItem(doc, id);
  if (!item) return false;
  const entries = entriesOf(doc);
  const value = entries.get(id);
  const map = value instanceof Y.Map ? (value as AnyMap) : null;
  // From here on the server's tombstone says where the note went, and the marks it has no room for stay beside it. A
  // device's says nothing of that and leaves them all: another device may write its own for this copy at the same
  // time, knowing of other marks, and only one of the two stays.
  const listed = over ? [] : leavingFor(doc, id, item).slice(0, MAX_LEFT_FOR);
  const tomb: Tombstone = {
    item,
    from: readMoveLink(doc, id),
    seen: seenIn(map),
    to: listed.map((l) => ({ ...homeOf(l.to), move: l.move, over: l.mark.over })),
    at,
    life: readLife(doc, id),
    version: highest(versionsIn(map)),
    unsettled: over !== null,
  };
  const late = over && map ? valuesAbove(map, over) : [];
  entries.delete(id);
  for (const l of listed) entries.delete(l.key);
  entries.set(tombstoneKey(id, item, tomb.unsettled), tombstoneJson(tomb));
  putLate(entries, id, item, late);
  return true;
}

/** Leave values beside the tombstone of the copy that held them, each under the key of its own item. */
function putLate(entries: AnyMap, id: string, item: ItemRef, fields: readonly LateValue[]): void {
  for (const [f, value, version, seen] of fields) {
    const key = lateKey(id, f, seen);
    if (!entries.has(key)) entries.set(key, lateFieldJson({ item, value, version }));
  }
}

/**
 * Clear a late field once the note holds its value. Its tombstone keeps the value's version: whoever hears of this
 * before the note's own document reached them still goes past it with what they set next.
 */
function clearLate(entries: AnyMap, key: string): void {
  const late = normalizeLateField(entries.get(key));
  const id = parseMarkerKey(key)?.id;
  entries.delete(key);
  if (!late || id === undefined) return;
  for (const unsettled of [false, true]) {
    const at = tombstoneKey(id, late.item, unsettled);
    const tomb = normalizeTombstone(entries.get(at), unsettled);
    if (tomb && tomb.version < late.version) entries.set(at, tombstoneJson({ ...tomb, version: late.version }));
  }
}

// ---------------------------------------------------------------- a note's copies

/** The documents that may hold a workshop's notes, by where their notes live. */
export interface EntryDocs {
  homes: readonly EntryHome[];
  /** The document, or null when it cannot be read. */
  doc(home: EntryHome): Y.Doc | null;
}

interface Marker {
  key: string;
  parsed: MarkerKey;
  raw: unknown;
}

/**
 * What the documents' markers say, by note. It reads each document's markers once, so it is made anew for every
 * question asked of the documents as they are now.
 */
class Markers {
  private readonly byDoc = new Map<Y.Doc, Map<string, Marker[]>>();

  constructor(readonly docs: EntryDocs) {}

  of(doc: Y.Doc, id: string): readonly Marker[] {
    let byId = this.byDoc.get(doc);
    if (!byId) {
      byId = new Map();
      this.byDoc.set(doc, byId);
      for (const [key, raw] of entriesOf(doc).entries()) {
        const parsed = isMarkerKey(key) ? parseMarkerKey(key) : null;
        if (!parsed) continue;
        const list = byId.get(parsed.id);
        if (list) list.push({ key, parsed, raw });
        else byId.set(parsed.id, [{ key, parsed, raw }]);
      }
    }
    return byId.get(id) ?? [];
  }
}

/** A document a copy left for, as its own document says. */
interface Departure {
  to: EntryHome;
  move: ItemRef;
  over: boolean;
  /** The leave mark that says so; null when the copy's tombstone does. */
  key: string | null;
}

/** A copy of a note: one that is there, or one that left, was deleted, or is only spoken of. */
interface Copy extends EntryOrigin {
  doc: Y.Doc;
  live: boolean;
  /** The note's map; null for a copy that is gone, or a note a client wrote as a plain object. */
  map: AnyMap | null;
  from: MoveLink | null;
  to: Departure[];
  /** Which life of the note it is of; null when nothing says. */
  life: number | null;
  /** The highest version it held, for one that is gone. */
  version: number;
  deleted: boolean;
  /** When it went; 0 for one that is there. */
  at: number;
  /** The copies it came from, by its link or by taking their place in its document. */
  above: Copy[];
  /** The one of those that its link names. */
  via: Copy | null;
  /** The highest life of the note that a delete mark says went, for this copy; -1 without one. */
  gone: number;
  /** The copy its link says it came from, where that copy's document does not say so (yet). */
  claims: Copy | null;
  group: Group | null;
}

/** A field of a note that waits beside the tombstone of the copy it was set on. */
interface Late {
  home: EntryHome;
  key: string;
  raw: unknown;
  copy: Copy;
  field: EntryDataField;
  value: Value | undefined;
  version: number;
}

/** The copies of a note that are one note, as far as a reader can tell. */
interface Group {
  copies: Copy[];
  /** The copies that are there and that no delete mark takes. */
  live: Copy[];
  /** The copies a delete mark takes with it: every reader hides them, and the server deletes them. */
  doomed: Copy[];
  lates: Late[];
}

function copiesOf(markers: Markers, id: string): { copies: Copy[]; lates: Late[] } {
  const copies: Copy[] = [];
  const lates: Late[] = [];
  const { docs } = markers;
  for (const home of docs.homes) {
    const doc = docs.doc(home);
    if (!doc) continue;
    const all = new Map<string, Copy>();
    let budget = MAX_VALUES;
    const at = (item: ItemRef): Copy => {
      const key = moveKey(item);
      let c = all.get(key);
      if (!c) {
        c = {
          ...originOf(home, item),
          doc,
          live: false,
          map: null,
          from: null,
          to: [],
          life: null,
          version: 0,
          deleted: false,
          at: 0,
          above: [],
          via: null,
          gone: -1,
          claims: null,
          group: null,
        };
        all.set(key, c);
      }
      return c;
    };
    const here = entryItem(doc, id);
    if (here) {
      const value = entriesOf(doc).get(id);
      const map = value instanceof Y.Map ? (value as AnyMap) : null;
      Object.assign(at(here), { live: true, map, from: readMoveLink(doc, id), life: readLife(doc, id) });
    }
    for (const { key, parsed, raw } of markers.of(doc, id)) {
      if (parsed.kind === "late") {
        const late = normalizeLateField(raw);
        if (!late || budget-- <= 0) continue;
        const value = normalizeEntryField(parsed.field, late.value);
        const copy = at(late.item);
        lates.push({ home: homeOf(home), key, raw, copy, field: parsed.field, value, version: late.version });
      } else if (parsed.kind === "leaving") {
        const mark = normalizeLeaveMark(raw);
        if (mark && sameItem(mark.item, parsed.item))
          at(parsed.item).to.push({ to: parsed.to, move: parsed.move, over: mark.over, key });
      } else if (parsed.kind === "deleted") {
        const mark = normalizeDeleteMark(raw);
        if (!mark || !sameItem(mark.item, parsed.item)) continue;
        const c = at(parsed.item);
        Object.assign(c, { deleted: true, from: mark.from ?? c.from, life: mark.life, at: mark.at });
      } else {
        const tomb = normalizeTombstone(raw, parsed.unsettled === true);
        if (!tomb || !sameItem(tomb.item, parsed.item)) continue;
        const c = at(parsed.item);
        c.from ??= tomb.from;
        c.life ??= tomb.life;
        c.version = Math.max(c.version, tomb.version);
        c.at = Math.max(c.at, tomb.at);
        for (const h of tomb.to) c.to.push({ to: homeOf(h), move: h.move, over: h.over, key: null });
      }
    }
    const found = [...all.values()];
    if (found.length > MAX_COPIES) found.sort((x, y) => Number(y.live) - Number(x.live) || y.at - x.at);
    copies.push(...found.slice(0, MAX_COPIES));
  }
  return { copies, lates };
}

/** Whether the document of a copy says that a move took that copy to `to`. */
const leftFor = (c: Copy, to: EntryHome, move: ItemRef): boolean =>
  c.to.some((d) => sameHome(d.to, to) && sameItem(d.move, move));

/**
 * The copies of a note, in groups that are each one note. Two copies are one note when one was moved out of the
 * other, as both their documents say, or when they are in one document. What a copy's link says that the other
 * document does not confirm (`claims`: its leave mark has not arrived, or never will) counts against that copy only:
 * it goes when the note it says it was is deleted, and is hidden when that one is.
 *
 * A reader who cannot open the document a copy came out of takes the last copy they can see on its way there in its
 * place: the link names the moves in between. Nobody can confirm that to them, so what was deleted takes the copies
 * that say they came from it, and never the other way round.
 */
function groupsOf(markers: Markers, id: string): Group[] {
  const { copies, lates } = copiesOf(markers, id);
  const byOrigin = new Map(copies.map((c) => [originKey(c), c]));
  const byMove = new Map<string, Copy[]>();
  for (const c of copies) {
    for (const d of c.to) {
      const list = byMove.get(moveKey(d.move));
      if (list) list.push(c);
      else byMove.set(moveKey(d.move), [c]);
    }
  }
  const { find, join } = sets(copies);

  const inDoc = new Map<string, Copy[]>();
  for (const c of copies) {
    const list = inDoc.get(homeKey(c));
    if (list) list.push(c);
    else inDoc.set(homeKey(c), [c]);
  }
  for (const list of inDoc.values()) {
    const here = list.find((c) => c.live);
    for (const c of list) {
      join(c, list[0]!);
      // The copy that is there took the place of every other one its document speaks of.
      if (here && c !== here) here.above.push(c);
    }
  }
  /** The links that only the moves in between vouch for. */
  const unseen: Array<[c: Copy, up: Copy]> = [];
  for (const c of copies) {
    const { from } = c;
    if (!from) continue;
    /** The last copy this reader can see that the note was before one of the moves this copy went through. */
    const before = (): Copy | undefined => {
      for (const move of from.path) {
        const left = byMove.get(moveKey(move))?.find((x) => x !== c);
        if (left) return left;
      }
      return undefined;
    };
    const readable = markers.docs.doc(homeOf(from)) !== null;
    const up = readable ? byOrigin.get(originKey(from)) : before();
    if (up && up !== c && (!readable || leftFor(up, c, from.move))) {
      c.above.push(up);
      c.via = up;
      if (readable) join(c, up);
      else unseen.push([c, up]);
    } else if (up !== c) {
      c.claims = up ?? before() ?? null;
    }
    // The other copies the same move took along, each one that its own document says it did.
    for (const origin of from.also) {
      const other = byOrigin.get(originKey(origin));
      if (!other || other === c || !leftFor(other, c, from.move)) continue;
      c.above.push(other);
      join(c, other);
    }
  }

  const gone = new Map<Copy, number>();
  const deleted = (c: Copy): number => gone.get(find(c)) ?? -1;
  const raise = (c: Copy, life: number): void => void gone.set(find(c), Math.max(deleted(c), life));
  for (const c of copies) if (c.deleted) raise(c, c.life ?? 0);
  for (const [c, up] of unseen) raise(c, deleted(up));
  for (const c of copies) c.gone = Math.max(deleted(c), c.claims ? deleted(c.claims) : -1);
  for (const [c, up] of unseen) join(c, up);

  const groups = new Map<Copy, Group>();
  for (const c of copies) {
    const r = find(c);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { copies: [], live: [], doomed: [], lates: [] }));
    g.copies.push(c);
    c.group = g;
    if (c.live) ((c.life ?? 0) <= c.gone ? g.doomed : g.live).push(c);
  }
  for (const l of lates) l.copy.group?.lates.push(l);
  return [...groups.values()];
}

/** Sets of copies that grow together. */
function sets(copies: readonly Copy[]): { find: (c: Copy) => Copy; join: (a: Copy, b: Copy) => void } {
  const root = new Map<Copy, Copy>(copies.map((c) => [c, c]));
  const find = (c: Copy): Copy => {
    let r = c;
    while (root.get(r) !== r) r = root.get(r)!;
    for (let x = c; x !== r;) {
      const next = root.get(x)!;
      root.set(x, r);
      x = next;
    }
    return r;
  };
  return { find, join: (a, b) => void root.set(find(a), find(b)) };
}

/** Every copy this one came from, however many moves ago. */
function ancestors(c: Copy): Set<Copy> {
  const seen = new Set<Copy>();
  const next = [...c.above];
  for (let up = next.pop(); up; up = next.pop()) {
    if (seen.has(up)) continue;
    seen.add(up);
    next.push(...up.above);
  }
  return seen;
}

/**
 * Which of two copies is the note. It holds between copies nothing ties together too: there a later life or a later
 * move often is all that tells a note put back, or moved on, from an old copy whose other half has not arrived.
 */
const byShown = (x: Copy, y: Copy): number =>
  (y.life ?? 0) - (x.life ?? 0) ||
  Number(y.confidential) - Number(x.confidential) ||
  (y.from?.count ?? 0) - (x.from?.count ?? 0) ||
  (entryCopyShownOver(x, y) ? -1 : entryCopyShownOver(y, x) ? 1 : 0);

/**
 * The copies of a group that may be the note, the first one being it: those nothing else was moved out of. Copies
 * that each came from the other (two devices moved the note around in documents that reached them in another order)
 * are each as good.
 */
function endsOf(g: Group): Copy[] {
  if (g.live.length < 2) return g.live;
  const up = new Map(g.live.map((c) => [c, ancestors(c)]));
  return g.live.filter((c) => !g.live.some((d) => d !== c && up.get(d)!.has(c) && !up.get(c)!.has(d))).sort(byShown);
}

/**
 * The copies that are there and do not say (yet) that this one, or one it came from, was moved out of them. Until
 * they do, or that has taken too long, this may be where the note is, and the server leaves it alone.
 */
const halfMoved = (c: Copy): Copy[] =>
  [c, ...ancestors(c)].flatMap((up) => (up.claims?.live && up.claims !== c ? [up.claims] : []));

/** The copy of a group that is the note: the one the server keeps. Null when none is there, or it was deleted. */
const standingCopy = (g: Group): Copy | null => endsOf(g)[0] ?? null;

/**
 * Whether a reader shows nothing of a public copy because the note may be confidential by now: a public copy of the
 * group left for a confidential document they cannot open, and this copy did not come back out of it. That keeps a note
 * marked confidential out of view at once, wherever someone else moved it at the same time. The server says when it
 * no longer counts (planSourceSteps). A confidential copy is in a document its readers may open, and never hidden.
 */
function hiddenFrom(docs: EntryDocs, g: Group, c: Copy): boolean {
  if (c.confidential) return false;
  /** The moves this copy went through itself: not those of copies whose place it took in a document. */
  const went = new Set<string>();
  const line = new Set<Copy>();
  for (let up: Copy | null = c; up && !line.has(up); up = up.via) {
    line.add(up);
    if (up.from) for (const move of [up.from.move, ...up.from.path]) went.add(moveKey(move));
  }
  const groups = new Set([g]);
  for (const up of [c, ...ancestors(c)]) if (up.claims?.group) groups.add(up.claims.group);
  const hides = (d: Departure): boolean =>
    d.to.confidential && !d.over && !went.has(moveKey(d.move)) && docs.doc(d.to) === null;
  return [...groups].some((of) =>
    of.copies.some((x) => !x.confidential && (x.life === null || x.life >= (c.life ?? 0)) && x.to.some(hides)),
  );
}

/** The copy of a group this reader shows, if any. */
const shownCopy = (docs: EntryDocs, g: Group): Copy | null => endsOf(g).find((c) => !hiddenFrom(docs, g, c)) ?? null;

// ---------------------------------------------------------------- a note's values

/**
 * The latest value of each field a group holds, for the copy that is the note. Between values of one version, set at
 * the same time by people who had not seen each other's, the copy's own stands, then one every reader picks alike.
 */
function latestValues(id: string, g: Group, note: Copy): Map<EntryDataField, FieldValue> {
  const out = new Map<EntryDataField, FieldValue & { rank?: string }>();
  const rank = new Map<EntryDataField, string>();
  const offer = (f: EntryDataField, value: Value, version: number, by: string): void => {
    const best = out.get(f);
    if (best && (best[2] > version || (best[2] === version && rank.get(f)! <= by))) return;
    out.set(f, [f, value, version]);
    rank.set(f, by);
  };
  const life = note.life ?? 0;
  for (const c of g.live) {
    const held = (c.life ?? 0) >= life ? readEntry(c.doc, id, c) : null;
    if (!held) continue;
    for (const f of ENTRY_DATA_FIELDS) {
      offer(f, held[f], c.map ? heldVersion(c.map, f) : 0, c === note ? "" : originKey(c));
    }
  }
  for (const l of g.lates) {
    if (l.value !== undefined && (l.copy.life ?? life) >= life) offer(l.field, l.value, l.version, `~${l.key}`);
  }
  return out;
}

/** The values the copy that is the note does not hold yet. */
function lacking(id: string, g: Group, note: Copy): FieldValue[] {
  const held = readEntry(note.doc, id, note);
  if (!held) return [];
  return [...latestValues(id, g, note).values()].filter(
    ([f, value, version]) =>
      version > (note.map ? heldVersion(note.map, f) : 0) && !(note.map === null && held[f] === value),
  );
}

/** A note as a reader sees it. */
export interface ShownNote {
  entry: Entry;
  /** The version of each value. */
  versions: FieldVersions;
  /**
   * What the version of a new value of each field has to go past: that of any value this reader holds of the note, in
   * copies nothing links to this one yet too, and what copies that are gone held (Tombstone.version), up to
   * MAX_VERSION_LEAP.
   */
  above: FieldVersions;
  /** Which life of the note it is. */
  life: number;
}

function readShown(markers: Markers, id: string): { shown: ShownNote; copy: Copy; group: Group } | null {
  let best: { group: Group; copy: Copy } | null = null;
  const groups = groupsOf(markers, id);
  for (const group of groups) {
    const copy = shownCopy(markers.docs, group);
    if (copy && (!best || byShown(copy, best.copy) < 0)) best = { group, copy };
  }
  const entry = best && readEntry(best.copy.doc, id, best.copy);
  if (!best || !entry) return null;
  const values = latestValues(id, best.group, best.copy);
  const life = best.copy.life ?? 0;
  const ofLife = groups.flatMap((g) => g.copies).filter((c) => (c.life ?? life) >= life);
  const lates = groups.flatMap((g) => g.lates);
  const versions: FieldVersions = {};
  const above: FieldVersions = {};
  const fields: Record<string, unknown> = { ...entry };
  for (const [f, value, version] of values.values()) {
    fields[f] = value;
    versions[f] = version;
    let next = version;
    for (const c of ofLife) next = Math.max(next, c.live && c.map ? heldVersion(c.map, f) : c.version);
    for (const l of lates) if (l.field === f) next = Math.max(next, l.version);
    above[f] = Math.min(next, version + MAX_VERSION_LEAP);
  }
  return { ...best, shown: { entry: fields as unknown as Entry, versions, above, life } };
}

/**
 * A note as every reader shows it, from the documents this reader can open, with the versions of its values. The
 * server writes exactly that into the note before it takes the other copies away, so nothing changes in view when it
 * does. Null for a note that is not there, that was deleted, or that may be where this reader cannot look.
 */
export const shownNote = (docs: EntryDocs, id: string): ShownNote | null =>
  readShown(new Markers(docs), id)?.shown ?? null;

/** shownNote, for a reader of the note alone. */
export const shownEntry = (docs: EntryDocs, id: string): Entry | null => shownNote(docs, id)?.entry ?? null;

/** Reads many notes from the documents as they are now. */
export interface NoteReader {
  /** Whether the documents say more about a note than its copies do: then `shown` tells what a reader sees of it. */
  marked(id: string): boolean;
  shown(id: string): Entry | null;
}

export function noteReader(docs: EntryDocs): NoteReader {
  const markers = new Markers(docs);
  const all = docs.homes.flatMap((home) => docs.doc(home) ?? []);
  return {
    marked: (id) => all.some((doc) => markers.of(doc, id).length > 0),
    shown: (id) => readShown(markers, id)?.shown.entry ?? null,
  };
}

/**
 * The copies of a note that are the note, one for each group: more than one means copies nothing links yet. The
 * first is the one every reader who can open every document shows.
 */
export function entryCopies(docs: EntryDocs, id: string): EntryHome[] {
  return groupsOf(new Markers(docs), id)
    .flatMap((g) => standingCopy(g) ?? [])
    .sort(byShown)
    .map(homeOf);
}

/** What a note starts with that is written anew, not moved: a life past that of every copy its writer knows of. */
export function freshStart(docs: EntryDocs, id: string): CopyStart {
  const { copies } = copiesOf(new Markers(docs), id);
  return { life: copies.length ? 1 + Math.max(...copies.map((c) => c.life ?? 0)) : 0 };
}

// ---------------------------------------------------------------- the mover

/** What a move takes from the note as the mover sees it. */
export interface MoveSource {
  /** The link the moved note will carry. */
  link: MoveLink;
  at: number;
  /** The versions of the values the moved note is written with. */
  versions: FieldVersions;
  life: number;
}

/**
 * Read what a move needs of the note it moves out of `home`: the copy there, and the versions of the values the
 * moved note takes along or changes. Null when that document holds no such note.
 */
export function moveSource(docs: EntryDocs, entry: Entry, home: EntryHome, at: number = timeNow()): MoveSource | null {
  const doc = docs.doc(home);
  const item = doc && entryItem(doc, entry.id);
  const old = item && readEntry(doc, entry.id, home);
  if (!doc || !item || !old) return null;
  const shown = shownNote(docs, entry.id) ?? { entry: old, versions: {} as FieldVersions, above: {} as FieldVersions };
  const versions: FieldVersions = {};
  for (const f of ENTRY_DATA_FIELDS) {
    versions[f] = sameJson(shown.entry[f], entry[f]) ? (shown.versions[f] ?? 0) : 1 + (shown.above[f] ?? 0);
  }
  const before = readMoveLink(doc, entry.id);
  const move: ItemRef = [doc.clientID, Y.getState(doc.store, doc.clientID)];
  const path = before ? [before.move, ...before.path] : [];
  const { copies } = copiesOf(new Markers(docs), entry.id);
  const count = 1 + Math.max(0, ...copies.map((c) => c.from?.count ?? 0));
  const to: EntryHome = { tableId: entry.table, confidential: entry.confidential };
  const also = otherCopies(docs, entry.id, home, to);
  return { link: { ...originOf(home, item), move, count, path, also }, at, versions, life: readLife(doc, entry.id) };
}

/**
 * Say, in a document a note is moved out of, that the copy the move names there is leaving for `to`: the copy the
 * note is moved from, or another one the move takes along (MoveLink.also). The viewer must be able to write this
 * document: that is what lets the move take the note out of it.
 */
export function writeMoveOut(
  doc: Y.Doc,
  id: string,
  source: MoveSource,
  to: EntryHome,
  origin: unknown = LOCAL_ORIGIN,
  from: EntryHome = source.link,
): void {
  const { move, also } = source.link;
  const item = [source.link, ...also].find((o) => sameHome(o, from))?.item;
  doc.transact(() => {
    if (!item) return;
    if (!sameItem(entryItem(doc, id), item)) return;
    writeLeaveMark(doc, id, homeOf(to), move, { item, at: source.at, over: false }, origin);
  }, origin);
}

/**
 * Write a moved note into its new document. The copy it was moved out of stays where it is: the server takes it
 * away once this one is stored (planSourceSteps).
 *
 * A note moved to a document that holds another copy of it already takes that copy's place, and the other one leaves
 * its tombstone, with whatever it held that the mover had not seen.
 */
export function writeMovedEntry(
  doc: Y.Doc,
  entry: Entry,
  source: MoveSource,
  origin: unknown = LOCAL_ORIGIN,
  at: number = timeNow(),
): void {
  doc.transact(() => {
    retire(doc, entry.id, at, source.versions);
    const start = { from: source.link, versions: source.versions, life: source.life };
    entriesOf(doc).set(entry.id, newCopy(entry, start));
  }, origin);
}

/**
 * The other copies of a note that a move from `home` to `to` takes along, or the note would show where one of them is
 * instead of where it was moved to. The mover says so of each one, as of the copy in `home`, and takes none away: the
 * move's documents arrive one by one, and the server may keep one of these until it has heard of the move. The copies
 * that led to the one in `home` need no such word. Neither do copies nothing links to the note yet: their documents
 * may still say what they are, and the moved note, moved last, shows before them meanwhile.
 */
export function otherCopies(docs: EntryDocs, id: string, home: EntryHome, to: EntryHome): EntryOrigin[] {
  const out: EntryOrigin[] = [];
  for (const g of groupsOf(new Markers(docs), id)) {
    const moved = g.live.find((c) => sameHome(c, home));
    // Being in one document makes copies one note: so will this move, with whatever `to` holds or held.
    if (!moved && !g.copies.some((c) => sameHome(c, to))) continue;
    const line = moved ? ancestors(moved) : null;
    for (const c of g.live) if (c !== moved && !line?.has(c) && !sameHome(c, to)) out.push(originOf(c, c.item));
  }
  return out.slice(0, MAX_ALSO);
}

// ---------------------------------------------------------------- copies nothing links

/** What a copy nothing links to the note holds that the note does not (duplicateEdits). */
export interface DuplicateEdits {
  /** The copy every reader shows. */
  home: EntryHome;
  item: ItemRef;
  fields: FieldValue[];
  /** The copies those values are in. */
  from: EntryHome[];
}

/**
 * The changes that would go with copies of a note that nothing links to it: values later than the note's, where
 * moves left both. (A link counts only with its leave mark, and either may be missing: a document that has not
 * arrived, markers past their number.) The server writes these into the shown copy before it removes the others
 * (writeDuplicateEdits). Null when there is nothing of the kind.
 */
export function duplicateEdits(docs: EntryDocs, id: string): DuplicateEdits | null {
  const [kept, ...others] = groupsOf(new Markers(docs), id)
    .flatMap((g) => standingCopy(g) ?? [])
    .sort(byShown);
  // Only between copies that moves left. A copy written without a link (a note written again, or rescued from a
  // table that is going) holds what its writer meant it to hold, in every field.
  if (!kept?.map || !kept.from) return null;
  const fields = new Map<EntryDataField, FieldValue>();
  const from: EntryHome[] = [];
  for (const other of others) {
    if (!other.map || !other.from || other.life !== kept.life) continue;
    const held = versionsIn(kept.map);
    for (const [f, value, version] of valuesAbove(other.map, held)) {
      if (version > (fields.get(f)?.[2] ?? 0)) fields.set(f, [f, value, version]);
      if (!from.some((h) => sameHome(h, other))) from.push(homeOf(other));
    }
  }
  return fields.size ? { home: homeOf(kept), item: kept.item, fields: [...fields.values()], from } : null;
}

/**
 * Write a duplicate's changes into the copy every reader shows. Call it inside a transaction on that copy's
 * document. False when the document no longer holds that copy: look again.
 */
export function writeDuplicateEdits(doc: Y.Doc, id: string, edits: DuplicateEdits): boolean {
  const map = mapOfCopy(doc, id, edits.item);
  if (!map) return false;
  for (const [f, value, version] of edits.fields) carryValue(map, f, value, version);
  return true;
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
 * takes with it go, and the copy that is the note takes the values that only other copies, or late fields, hold.
 * Run these and store their documents before planSourceSteps: only then may another copy go.
 */
export function planCopySteps(docs: EntryDocs, ids: Iterable<string>, now: number = timeNow()): CopyPlan {
  const steps: SettleStep[] = [];
  const late: HandledLate[] = [];
  const targets: EntryHome[] = [];
  const markers = new Markers(docs);
  for (const id of ids) {
    for (const g of groupsOf(markers, id)) {
      for (const c of g.doomed) {
        steps.push({
          home: homeOf(c),
          run: (doc) => {
            // With a mark of its own, so a device that held an edit to this copy knows it was deleted.
            if (sameItem(entryItem(doc, id), c.item)) deleteEntry(doc, id, undefined, now);
            return true;
          },
        });
      }
      const note = standingCopy(g);
      // A late field waits for the copy its note went to, which may still be on its way, unless the note was deleted.
      for (const l of g.lates) {
        if (note || (l.copy.life ?? 0) <= l.copy.gone) late.push({ home: l.home, key: l.key, value: l.raw });
      }
      if (!note || (g.live.length < 2 && !g.lates.length)) continue;
      if (!targets.some((t) => sameHome(t, note))) targets.push(homeOf(note));
      const fields = lacking(id, g, note);
      if (!fields.length || !note.map) continue;
      steps.push({
        home: homeOf(note),
        run: (doc) => {
          const map = mapOfCopy(doc, id, note.item);
          if (!map) return false;
          for (const [f, value, version] of fields) carryValue(map, f, value, version);
          return true;
        },
      });
    }
  }
  return { steps, late, targets };
}

export interface SourcePlan {
  steps: SettleStep[];
  /** Something is left for the first pass, or for this one once these steps are done: plan both again. */
  more: boolean;
}

export interface SourceOptions {
  now?: number;
  /** The most marks and tombstones a document keeps (MARKER_LIMITS.perDocument). */
  markers?: number;
  /**
   * Whether this copy of a note is stored for good. A copy that is not keeps every other one: an old copy only goes
   * once what took its place would survive a restart. Without it every copy counts as stored.
   */
  stored?: (home: EntryHome, id: string, item: ItemRef) => boolean;
  /** Whether what nothing came of (staleLeaveMarks) has stayed long enough for this note. */
  stale?: (id: string) => boolean;
}

/**
 * The second pass, once the first is stored: delete each copy that is not the note, once the note holds what it
 * holds, and leave a tombstone; say which documents the note no longer is in; clear the late fields the first pass
 * dealt with; and keep each document's markers within their bounds, the oldest going first.
 */
export function planSourceSteps(
  docs: EntryDocs,
  ids: Iterable<string>,
  handled: readonly HandledLate[] = [],
  opts: SourceOptions = {},
): SourcePlan {
  const now = opts.now ?? timeNow();
  const steps: SettleStep[] = [];
  const markers = new Markers(docs);
  let more = false;
  for (const id of ids) {
    for (const g of groupsOf(markers, id)) {
      if (g.doomed.length) more = true;
      const note = standingCopy(g);
      if (!note) continue;
      if (g.live.length < 2) {
        if (!g.doomed.length) steps.push(...departureSteps(id, g, note, opts.stale?.(id) === true));
        continue;
      }
      // A copy that is no map takes nothing in: the others stay, and all of them show as one note.
      if (!note.map) continue;
      if (lacking(id, g, note).length || opts.stored?.(homeOf(note), id, note.item) === false) {
        more = true;
        continue;
      }
      // Once these are gone, what the copies say they left for is looked at.
      if (g.copies.some((c) => c.to.some((d) => outdated(c, d, note)))) more = true;
      for (const c of g.live) {
        if (c === note) continue;
        if (halfMoved(c).length && opts.stale?.(id) !== true) continue;
        const planned = JSON.stringify(readEntry(c.doc, id, c));
        steps.push({
          home: homeOf(c),
          run: (doc) => {
            if (!sameItem(entryItem(doc, id), c.item)) return true;
            // Edited since the plan: the first pass has to see it before the copy goes.
            if (JSON.stringify(readEntry(doc, id, c)) !== planned) return false;
            return retire(doc, id, now);
          },
        });
      }
    }
  }
  for (const l of handled) {
    steps.push({
      home: l.home,
      run: (doc) => {
        const entries = entriesOf(doc);
        if (entries.has(l.key) && sameJson(entries.get(l.key), l.value)) clearLate(entries, l.key);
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

/** A document a copy of a note left for, with nothing to show for it yet. */
export interface StaleLeaveMark {
  home: EntryHome;
  item: ItemRef;
  to: EntryHome;
}

/** Whether what a copy says it left for no longer fits where the note is. */
const outdated = (copy: Copy, { to, over }: Departure, note: Copy): boolean =>
  copy === note || (to.confidential && over === note.confidential);

interface DepartureNews {
  /** The departures to drop or to mark over, by copy. */
  done: Array<{ copy: Copy; departure: Departure }>;
  /** Those that may still come to something. */
  waiting: Array<{ copy: Copy; departure: Departure }>;
}

/**
 * What the copies of a note say they left for, once one copy is left. The note itself left for nowhere. The others
 * hide it from whoever cannot open a confidential document they left for, until the note is known to be public:
 * it came back out of there, or gave way, or never arrived. `waiting` is what never arrived so far.
 */
function departures(g: Group, note: Copy): DepartureNews {
  const out: DepartureNews = { done: [], waiting: [] };
  for (const copy of g.copies) {
    for (const departure of copy.to) {
      const { move, over } = departure;
      if (!outdated(copy, departure, note)) continue;
      const arrived = g.copies.some((x) => x.from !== null && sameItem(x.from.move, move));
      const news = arrived || over ? out.done : out.waiting;
      news.push({ copy, departure });
    }
  }
  return out;
}

function departureSteps(id: string, g: Group, note: Copy, stale: boolean): SettleStep[] {
  const { done, waiting } = departures(g, note);
  return [...done, ...(stale ? waiting : [])].map(({ copy, departure }) => ({
    home: homeOf(copy),
    run: (doc) => {
      const entries = entriesOf(doc);
      const { key, move } = departure;
      if (copy === note) {
        if (key !== null && sameItem(entryItem(doc, id), copy.item)) entries.delete(key);
        return true;
      }
      const over = !note.confidential;
      if (key !== null) {
        const mark = normalizeLeaveMark(entries.get(key));
        if (mark && mark.over !== over) entries.set(key, leaveMarkJson({ ...mark, over }));
        return true;
      }
      for (const unsettled of [false, true]) {
        const at = tombstoneKey(id, copy.item, unsettled);
        const tomb = normalizeTombstone(entries.get(at), unsettled);
        if (!tomb?.to.some((h) => sameItem(h.move, move) && h.over !== over)) continue;
        const left = tomb.to.map((h) => (sameItem(h.move, move) ? { ...h, over } : h));
        entries.set(at, tombstoneJson({ ...tomb, to: left }));
      }
      return true;
    },
  }));
}

/**
 * What of a note's moves only half arrived. The documents its copies left for that nothing arrived in: the move's second write was refused (the document
 * was full), or is on its way. Only a reader that can open every document of the workshop can tell: the server,
 * which drops such a leave mark once it has stayed a while, so the note shows where it is for everyone again. And the copies that arrived while
 * the one they were moved out of does not say so: the server takes those away after the same time.
 */
export function staleLeaveMarks(docs: EntryDocs, id: string): StaleLeaveMark[] {
  return groupsOf(new Markers(docs), id).flatMap((g) => {
    const note = standingCopy(g);
    if (!note || g.doomed.length) return [];
    if (g.live.length > 1) {
      return g.live.flatMap((c) =>
        c === note ? [] : halfMoved(c).map((from) => ({ home: homeOf(from), item: from.item, to: homeOf(c) })),
      );
    }
    return departures(g, note).waiting.map(({ copy, departure }) => ({
      home: homeOf(copy),
      item: copy.item,
      to: departure.to,
    }));
  });
}

/**
 * Marker keys a document should lose: ones nobody can read, oversized ones, and the oldest marks and tombstones
 * past the limit. A late field goes with its note's pass, or with the tombstone it waits beside.
 */
export function markersToDrop(
  doc: Y.Doc,
  limit: number = MARKER_LIMITS.perDocument,
  now: number = timeNow(),
): string[] {
  const drop: string[] = [];
  const marks: Array<{ key: string; at: number }> = [];
  const lates: Array<{ key: string; id: string; item: ItemRef | null }> = [];
  entriesOf(doc).forEach((value, key) => {
    if (!isMarkerKey(key)) return;
    const parsed = parseMarkerKey(key);
    if (!parsed) {
      drop.push(key);
      return;
    }
    if (parsed.kind === "late") {
      lates.push({ key, id: parsed.id, item: normalizeLateField(value)?.item ?? null });
      return;
    }
    const mark =
      parsed.kind === "deleted"
        ? normalizeDeleteMark(value)
        : parsed.kind === "leaving"
          ? normalizeLeaveMark(value)
          : normalizeTombstone(value);
    if (!mark || !sameItem(mark.item, parsed.item) || JSON.stringify(value).length > MARKER_LIMITS.bytes)
      drop.push(key);
    // A time from the future would outlive every honest marker.
    else marks.push({ key, at: Math.min(mark.at, now) });
  });
  if (marks.length > limit) {
    marks.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const m of marks.slice(0, marks.length - limit)) drop.push(m.key);
  }
  const gone = new Set(drop);
  const kept = (key: string): boolean => entriesOf(doc).has(key) && !gone.has(key);
  for (const { key, id, item } of lates) {
    if (!item || !(kept(tombstoneKey(id, item)) || kept(tombstoneKey(id, item, true)))) drop.push(key);
  }
  return drop;
}

/** How often settleMoves plans again before it leaves a note as every reader already shows it. */
const MAX_ROUNDS = 32;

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
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const copies = planCopySteps(docs, list, opts.now);
    run(copies.steps);
    const sources = planSourceSteps(docs, list, copies.late, opts);
    run(sources.steps);
    if (!sources.more) return;
  }
}

// ---------------------------------------------------------------- whoever sees a copy of a note go

/** A copy of a note that went from a document while this device, or the server, held it. `entry`: as it held it. */
export type Orphan =
  /**
   * Two people set one field of this copy at once, and Yjs kept the value of the one who had seen less. These are the
   * other's, to be carried into the copy.
   */
  | { kind: "value"; id: string; item: ItemRef; fields: FieldValue[]; entry: Entry }
  /**
   * The note lives on in another copy. These fields hold values nobody else saw; `tomb` is the copy's tombstone,
   * where nobody wrote one: Yjs dropped it for another copy that someone wrote at the same time.
   */
  | { kind: "late"; id: string; item: ItemRef; fields: LateValue[]; tomb: Tombstone | null; entry: Entry }
  /**
   * Yjs dropped the note for a copy that is gone itself, one that left the document or was deleted before the note
   * was written again: it is put back as it was, with the tombstone of the copy that was dropped.
   */
  | { kind: "restore"; id: string; item: ItemRef; tomb: Tombstone; start: CopyStart; entry: Entry }
  /** The copy went without a word (a device on an earlier build moved or deleted it, or its tombstone is gone). */
  | { kind: "unknown"; id: string; entry: Entry };

export interface OrphanOptions {
  /**
   * For the server: it holds every value it confirmed, whoever set it, and speaks for all of them; and it speaks for
   * a copy that was dropped as it arrived. A device leaves it out.
   */
  server?: boolean;
  /**
   * Whether this device may hold changes to the note that an earlier session of it made and never sent (its list of
   * unconfirmed changes, as it was kept). Without it a device speaks only for the values it set itself, in this
   * session: every other value it holds came from the server, which speaks for those.
   */
  earlier?: (id: string) => boolean;
  now?: number;
}

/**
 * The notes of which a copy in this document was just deleted by a transaction from elsewhere. Call it for every such
 * transaction from the document's "afterTransaction" event, which comes before Yjs drops what the deleted maps held,
 * and write each one that can be written (writeOrphan). A note deleted on purpose is not listed: the delete wins.
 */
export function orphanedEdits(doc: Y.Doc, tr: Y.Transaction, home: EntryHome, opts: OrphanOptions = {}): Orphan[] {
  const entries = entriesOf(doc);
  const changed = tr.changed as Map<unknown, Set<string | null>>;
  const out = droppedValues(doc, tr, home, opts);
  const keys = changed.get(entries);
  if (!keys) return out;
  let budget = MAX_VALUES;
  for (const key of keys) {
    if (key === null || isMarkerKey(key)) continue;
    for (let item = entries._map.get(key) ?? null; item && budget > 0; item = item.left, budget--) {
      if (!item.deleted || !(item.content instanceof Y.ContentType)) continue;
      if (!Y.isDeleted(tr.deleteSet, item.id)) continue;
      const held = (tr.beforeState.get(item.id.client) ?? 0) > item.id.clock;
      if (!held && !opts.server) continue;
      const map = item.content.type;
      if (!(map instanceof Y.Map)) continue;
      const orphan = orphanOf(doc, key, item, map as AnyMap, home, opts);
      if (orphan) out.push(orphan);
    }
  }
  return out;
}

/** The values a transaction from elsewhere dropped from copies that are still there, for ones that came before them. */
function droppedValues(doc: Y.Doc, tr: Y.Transaction, home: EntryHome, opts: OrphanOptions): Orphan[] {
  const entries = entriesOf(doc);
  const out: Orphan[] = [];
  for (const [type, keys] of tr.changed as Map<unknown, Set<string | null>>) {
    if (!(type instanceof Y.Map) || !type._item || type._item.deleted || type._item.parent !== entries) continue;
    const id = type._item.parentSub;
    const map = type as AnyMap;
    if (id === null || isMarkerKey(id)) continue;
    const all = opts.server === true || opts.earlier?.(id) === true;
    const fields: FieldValue[] = [];
    for (const f of ENTRY_DATA_FIELDS) {
      let best: FieldValue | null = null;
      for (const key of [f, carryKey(f)]) {
        if (!keys.has(key)) continue;
        for (let item = map._map.get(key)?.left ?? null; item; item = item.left) {
          if (!Y.isDeleted(tr.deleteSet, item.id)) break;
          if (!all && item.id.client !== doc.clientID) continue;
          const version = versionOf(item);
          if (version <= (best ? best[2] : heldVersion(map, f)) || !(item.content instanceof Y.ContentAny)) continue;
          const value = normalizeEntryField(f, unversioned(item.content.getContent()[item.length - 1]));
          if (value !== undefined) best = [f, value, version];
        }
      }
      if (best) fields.push(best);
    }
    const entry = fields.length ? readEntry(doc, id, home) : null;
    if (entry) out.push({ kind: "value", id, item: [type._item.id.client, type._item.id.clock], fields, entry });
  }
  return out;
}

/** The last copy a document held under a note's key: which life of the note it is of, and its versions if it is there. */
function lastCopy(doc: Y.Doc, id: string): { item: ItemRef; life: number | null; map: AnyMap | null } | null {
  const last = entriesOf(doc)._map.get(id);
  if (!last) return null;
  const item: ItemRef = [last.id.client, last.id.clock];
  if (!last.deleted) {
    const value = entriesOf(doc).get(id);
    return { item, life: readLife(doc, id), map: value instanceof Y.Map ? (value as AnyMap) : null };
  }
  const gone = readDeleteMark(doc, id, item) ?? readTombstone(doc, id, item);
  return { item, life: gone ? gone.life : null, map: null };
}

function orphanOf(
  doc: Y.Doc,
  id: string,
  held: Y.Item,
  map: AnyMap,
  home: EntryHome,
  opts: OrphanOptions,
): Orphan | null {
  const item: ItemRef = [held.id.client, held.id.clock];
  if (readDeleteMark(doc, id, item)) return null;
  const raw = Object.fromEntries(ENTRY_FIELDS.map((f) => [f, unversioned(lastValue(map, heldKey(map, f)))]));
  const entry = normalizeEntry(
    { ...raw, id, table: home.tableId, confidential: home.confidential },
    { fallbackAt: EPOCH_ISO },
  );
  if (!entry) return null;
  const all = opts.server === true || opts.earlier?.(id) === true;
  const written = readTombstone(doc, id, item);
  if (written) {
    const fields = valuesAbove(map, {}).filter(
      ([, , , seen]) =>
        !seenHolds(written.seen, seen[0], seen[1]) &&
        // A value someone else set reached this device through the server. Many devices hold it, and not all of them
        // the latest: the server alone says what it was.
        (all || seen[0] === doc.clientID),
    );
    return fields.length ? { kind: "late", id, item, fields, tomb: null, entry } : null;
  }
  const last = lastCopy(doc, id);
  const life = readCount(lastValue(map, LIFE_KEY));
  const from = normalizeMoveLink(lastValue(map, FROM_KEY));
  if (!last || last.life === null || sameItem(last.item, item)) return { kind: "unknown", id, entry };
  // Another copy took its place. Whoever wrote that one over this one would have left its tombstone, so the two were
  // written at the same time, and only those who hold this one can say that it was there.
  const mine = all || held.id.client === doc.clientID;
  if (life < last.life) return null;
  const versions = versionsIn(map);
  const at = opts.now ?? timeNow();
  const tomb: Tombstone = {
    item,
    from,
    seen: seenIn(map),
    to: [],
    at,
    life,
    version: highest(versions),
    unsettled: true,
  };
  // The copy that took its place went on to another document, or gave way, and is not the note any more. This one was
  // moved in without knowing of it, and is, unless it was moved on itself.
  const free = !entriesOf(doc).has(id) && !readDeleteMark(doc, id, last.item);
  if (!leavingFor(doc, id, item).length && (life > last.life || free)) {
    return mine ? { kind: "restore", id, item, tomb, start: { from, life, versions }, entry } : null;
  }
  // What a copy of an earlier life holds says nothing of this one's values.
  const fields = valuesAbove(map, life > last.life ? {} : versionsIn(last.map));
  if (!mine && !fields.some(([, , , seen]) => seen[0] === doc.clientID)) return null;
  return { kind: "late", id, item, fields, tomb, entry };
}

/**
 * Say what an orphan holds that nobody else can: its values beside the tombstone of the copy they were set on, with
 * that tombstone where nobody wrote one, or the note itself, put back. The server takes it from there.
 */
export function writeOrphan(doc: Y.Doc, orphan: Orphan, origin: unknown = LOCAL_ORIGIN): void {
  if (orphan.kind === "unknown") return;
  const { id } = orphan;
  doc.transact(() => {
    const entries = entriesOf(doc);
    if (orphan.kind === "value") {
      const map = mapOfCopy(doc, id, orphan.item);
      if (map) for (const [f, value, version] of orphan.fields) carryValue(map, f, value, version);
      return;
    }
    const key = tombstoneKey(id, orphan.item, true);
    if (orphan.tomb && !entries.has(key)) entries.set(key, tombstoneJson(orphan.tomb));
    if (orphan.kind === "restore") {
      if (entries.has(id)) deleteEntry(doc, id, origin);
      writeEntry(doc, orphan.entry, origin, orphan.start);
      return;
    }
    putLate(entries, id, orphan.item, orphan.fields);
  }, origin);
}
