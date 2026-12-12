// What a workshop holds, and the bounds that keep every workshop the server holds small enough to export, to import
// its backup again, and to hold in memory (docs/architecture.md, "Workshop bounds").
//
// Four measures, each with a bound: the notes of a workshop; the notes of one document (a table's notes, or its
// confidential notes); the bytes the workshop's notes take up in its backup, as compact JSON; and the cost of all of
// its documents (cost.ts), which is what they take up in memory once loaded: 35 to 60 bytes of heap a unit, and 65
// to 75 bytes of the process's resident memory, whatever the documents hold. Of that cost, a reserve is left to the
// workshop's own documents (the control room's and the table registry), which only facilitators and the server
// write, so scribes who fill their tables never stop the game; and suggestions, which anyone with the room code can
// send, stop short of the tables' room, so they never stop the notes. Every place that adds to a workshop checks
// them: a device's update before it is applied (realtime/server.ts refuses it as it refuses any other update), a
// server-side write such as a suggestion, and an import or a merge before it writes anything (routes/backup.ts).
//
// Loaded documents are counted as they change. Each stored row keeps its document's totals as they were when it was
// written (migration 004), so a workshop's other documents are counted from their rows, when the first of its
// documents loads or a merge asks; a count that fails is tried again in the background, and until it works only the
// loaded documents count. The counts stay current through this process's own changes, which are all the changes
// there are while the app runs as one replica.

import type * as Y from "yjs";
import { ACTION_IDS, ENTRY_TYPE_IDS, FIND_GROUP_IDS, LENS_IDS, OUTCOME_IDS, SESSION_IDS, TAG_IDS } from "@gt/content";
import {
  docName,
  ENTRY_DATA_FIELDS,
  EPOCH_ISO,
  hasEntry,
  HOSTED_WORKSHOP_LIMITS,
  isId,
  isRecord,
  MAP,
  normalizeEntry,
  parseDocName,
  readEntry,
  type DocRef,
  type Entry,
  type EntryDataField,
  type EntryHome,
} from "@gt/model";

export interface WorkshopBounds {
  /** Notes in one workshop, confidential ones included. */
  notes: number;
  /** Notes in one document: a table's notes, or the same table's confidential notes. */
  tableNotes: number;
  /** Bytes a workshop's notes take up in its backup, as compact JSON. */
  noteBytes: number;
  /** Cost units (cost.ts) of all of a workshop's documents together. */
  cost: number;
  /**
   * Of `cost`, the units only the workshop's own documents may use: the control room's, and the table registry the
   * server keeps. A workshop whose tables used up their room still runs its clock and rounds, and takes table changes.
   */
  reserve: number;
  /**
   * Of the tables' room (`cost` less `reserve`), the units suggestions leave to the notes: a suggestion is refused
   * once the workshop's documents are this close to that room's end, so people who keep sending suggestions never
   * stop the scribes' notes.
   */
  notesRoom: number;
}

/**
 * Five times a heavy workshop at least: two days at 10 tables, 300 notes a table of 1,000 characters each, typed by
 * three devices a table and edited, is 3,000 notes taking up 4.2 MB, and its documents reach 1.8 million units by
 * the end of the second day (about 85 MB of heap). The same workshop played entirely in Spotlight, every note an
 * answer to a card, reaches 4.1 million (about 170 MB): Spotlight writes its whole state with every card and every
 * timer step, about 800 units a card, so the cost bound holds it 2.3 times over. A higher bound would let one
 * workshop take more than a default container can spare: at these bounds a workshop takes about 600 MiB of the
 * process's resident memory, 700 while it exports, and a default container (2 GiB) holds two open and exporting at
 * once (docs/capacity.md, "Workshops at their bounds"). A workshop at these bounds exports within the import's body
 * limit, and its backup imports again within every document's budget and within the room of its tables (6.9
 * million units at most): test/unit/bounds.test.ts proves both, and the heavy workshop's margins.
 */
export const DEFAULT_WORKSHOP_BOUNDS: Readonly<WorkshopBounds> = Object.freeze({
  // 15,000, the number hosted views quote when they refuse a backup.
  notes: HOSTED_WORKSHOP_LIMITS.notes,
  tableNotes: 2_000,
  noteBytes: 25_000_000,
  cost: 10_000_000,
  // Thousands of the control room's changes, or table changes, at a few hundred units each.
  reserve: 500_000,
  // More than a heavy workshop's notes reach over two days.
  notesRoom: 2_000_000,
});

/** The documents of the workshop itself, which only facilitators and the server write: they may use the reserve. */
const WORKSHOP_DOC_KINDS: ReadonlySet<string> = new Set<DocRef["kind"]>(["meta", "live", "tables"]);

/** The most a workshop's documents may cost together once an addition to this document is made. */
export const costLimit = (bounds: WorkshopBounds, name: string): number =>
  WORKSHOP_DOC_KINDS.has(parseDocName(name)?.kind ?? "") ? bounds.cost : bounds.cost - bounds.reserve;

/** Notes and the bytes they take up. */
export interface NoteCount {
  notes: number;
  bytes: number;
}

/** What a document holds, or what a change adds to it: its notes, their bytes, and its cost. */
export interface Totals extends NoteCount {
  cost: number;
}

/** The bound an addition would pass. */
export type Bound = "notes" | "table-notes" | "note-bytes" | "workshop-cost";

const utf8 = (text: string): number => Buffer.byteLength(text, "utf8");

/** The bytes a note takes up in a backup: its compact JSON, and the comma that follows it in the list. */
export const noteSize = (entry: Entry): number => utf8(JSON.stringify(entry)) + 1;

const longest = (ids: readonly string[]): string => ids.reduce((a, b) => (b.length > a.length ? b : a), "");
const LONGEST_ID = "x".repeat(64);

/** A note with every free-text field empty and everything else at its longest. */
const LARGEST_FIXED: { [F in keyof Entry]: unknown } = {
  id: LONGEST_ID,
  at: EPOCH_ISO,
  session: longest(SESSION_IDS),
  table: LONGEST_ID,
  // A lens letter and a card number of one or two digits.
  card: "X99",
  action: longest(ACTION_IDS),
  lens: longest(LENS_IDS),
  type: longest(ENTRY_TYPE_IDS),
  fromType: longest(ENTRY_TYPE_IDS),
  outcome: longest(OUTCOME_IDS),
  text: "",
  who: "",
  tag: longest(TAG_IDS),
  confidential: false,
  starred: false,
  link: LONGEST_ID,
  askWho: "",
  owner: "",
  due: "",
  group: longest(FIND_GROUP_IDS),
  how: "",
  result: "",
  source: "spotlight",
};

/** The most a note takes up besides its free text. */
export const LARGEST_FIXED_SIZE = noteSize(LARGEST_FIXED as Entry);

/** The fields people type into; every other field holds an id, a time, a choice, or a flag. */
const FREE_TEXT: ReadonlySet<string> = new Set<EntryDataField>([
  "text",
  "who",
  "askWho",
  "owner",
  "due",
  "how",
  "result",
]);
/** A note without a valid lens shows its card's lens: a change of either, or of its type, can change the lens. */
const MOVES_LENS: ReadonlySet<string> = new Set<EntryDataField>(["lens", "card", "type"]);
/** The fields a note's map holds besides table and confidential, which come from its document. */
const DATA_FIELDS: ReadonlySet<string> = new Set<string>(ENTRY_DATA_FIELDS);

/** The bytes a value takes up in a note, normalized as an export normalizes it. */
const sizeOf = (value: unknown): number => utf8(JSON.stringify(value));
/** The bytes a value of a free-text field takes up, normalized as an export normalizes it. */
const textSize = (field: EntryDataField, raw: unknown): number =>
  sizeOf(normalizeEntry({ [field]: raw }, { fallbackAt: EPOCH_ISO })![field]);
const largestFieldSize = (field: EntryDataField): number => sizeOf(LARGEST_FIXED[field]);
const LENS_ROOM = largestFieldSize("lens") - sizeOf(null);
const EMPTY_TEXT = sizeOf("");

/** The notes of one table or private document, and what they take up. */
export function countNotes(doc: Y.Doc, home: EntryHome): NoteCount {
  const count: NoteCount = { notes: 0, bytes: 0 };
  doc.getMap<unknown>(MAP.entries).forEach((_value, key) => {
    const entry = isId(key) ? readEntry(doc, key, home) : null;
    if (!entry) return;
    count.notes += 1;
    count.bytes += noteSize(entry);
  });
  return count;
}

/**
 * One value an update writes into the entries of a table or private document, or one field it removes from a note it
 * keeps (validate.ts finds them).
 */
export interface EntryWrite {
  /** The note's key in the entries map: its id. */
  key: string;
  /** The field of the note's map, or null for the note's whole value. */
  field: string | null;
  /** The JSON value written; nothing for a new map, or for a field removed, which reads as its default. */
  value?: unknown;
  /** A new map: a note whose fields come as values of their own. */
  map: boolean;
  /** For a field: whether the note's map was in the document before the update. */
  existing: boolean;
}

/**
 * The most an update can add to the notes of its document (whose notes live at `home`) and to the bytes they take
 * up, before it is applied: a note for each key that holds no note yet, and for each value written the most it can
 * take up beyond the value it replaces. A field removed from a note counts as a write of nothing: the note then reads
 * the field's default, which can be longer than the value was. Removing a note and shortening a value count as
 * nothing, so a change that frees room is never refused, and the count only overestimates.
 */
export function noteGrowth(doc: Y.Doc, home: EntryHome, writes: readonly EntryWrite[]): NoteCount {
  const added = new Set<string>();
  let bytes = 0;
  /** Per note the document holds, per field: the largest value written. */
  const largest = new Map<string, Map<EntryDataField, number>>();
  for (const write of writes) {
    // A key that is not an id never reads as a note.
    if (!isId(write.key)) continue;
    if (write.field === null) {
      if (!write.map && !isRecord(write.value)) continue;
      if (!hasEntry(doc, write.key)) added.add(write.key);
      bytes += write.map
        ? LARGEST_FIXED_SIZE
        : noteSize(
            normalizeEntry(
              {
                ...(write.value as Record<string, unknown>),
                id: write.key,
                table: home.tableId,
                confidential: home.confidential,
              },
              { fallbackAt: EPOCH_ISO },
            )!,
          );
      continue;
    }
    if (!DATA_FIELDS.has(write.field)) continue;
    const field = write.field as EntryDataField;
    if (!write.existing) {
      // A field of a map this update brings: the note's other fields are counted with it, at their largest.
      if (FREE_TEXT.has(field)) bytes += textSize(field, write.value) - EMPTY_TEXT;
      continue;
    }
    const size = FREE_TEXT.has(field)
      ? textSize(field, write.value)
      : largestFieldSize(field) + (MOVES_LENS.has(field) ? LENS_ROOM : 0);
    let fields = largest.get(write.key);
    if (!fields) largest.set(write.key, (fields = new Map()));
    fields.set(field, Math.max(fields.get(field) ?? 0, size));
  }
  for (const [key, fields] of largest) {
    // As an export reads it; a value that does not read as a note takes up nothing yet.
    const current = readEntry(doc, key, home);
    for (const [field, size] of fields) bytes += Math.max(0, size - (current ? sizeOf(current[field]) : 0));
  }
  return { notes: added.size, bytes };
}

/** Keeps a loaded document's count of notes current as it changes. */
class LiveCount {
  private readonly sizes = new Map<string, number>();
  private readonly entries: Y.Map<unknown>;
  readonly count: NoteCount = { notes: 0, bytes: 0 };

  constructor(
    private readonly doc: Y.Doc,
    private readonly home: EntryHome,
    private readonly changed: (notes: number, bytes: number) => void,
    private readonly failed: (err: unknown) => void,
  ) {
    this.entries = doc.getMap<unknown>(MAP.entries);
    for (const key of this.entries.keys()) this.recount(key);
    this.entries.observeDeep(this.observe);
  }

  private readonly observe = (events: Array<Y.YEvent<Y.AbstractType<unknown>>>): void => {
    try {
      const keys = new Set<string>();
      for (const event of events) {
        if (event.target === this.entries) for (const key of (event as Y.YMapEvent<unknown>).keysChanged) keys.add(key);
        else if (typeof event.path[0] === "string") keys.add(event.path[0]);
      }
      const { notes, bytes } = this.count;
      for (const key of keys) this.recount(key);
      if (this.count.notes !== notes || this.count.bytes !== bytes) {
        this.changed(this.count.notes - notes, this.count.bytes - bytes);
      }
    } catch (err) {
      this.failed(err);
    }
  };

  private recount(key: string): void {
    const before = this.sizes.get(key);
    const entry = isId(key) ? readEntry(this.doc, key, this.home) : null;
    if (before !== undefined) {
      this.count.notes -= 1;
      this.count.bytes -= before;
      this.sizes.delete(key);
    }
    if (!entry) return;
    const size = noteSize(entry);
    this.count.notes += 1;
    this.count.bytes += size;
    this.sizes.set(key, size);
  }

  stop(): void {
    this.entries.unobserveDeep(this.observe);
  }
}

/** A loaded document: its notes as they change, and its tracked cost. */
interface LiveDoc {
  notes: LiveCount | null;
  cost: () => number;
}

const NO_NOTES: Readonly<NoteCount> = Object.freeze({ notes: 0, bytes: 0 });

/** One workshop's counts, per document, with the room held for changes on their way. */
class WorkshopCount {
  /** Documents not loaded, as their rows hold them or as they were when they unloaded. */
  readonly stored = new Map<string, Totals>();
  readonly live = new Map<string, LiveDoc>();
  /** Documents deleted with their table: the count of the rows leaves them out. */
  readonly gone = new Set<string>();
  /** Per document: notes held for changes not written yet. */
  readonly heldNotes = new Map<string, number>();
  /** Notes and their bytes, loaded documents' and the others' together. */
  readonly notes: NoteCount = { notes: 0, bytes: 0 };
  /** The cost of the documents not loaded; loaded ones' is read as it stands. */
  storedCost = 0;
  readonly held: Totals = { notes: 0, bytes: 0, cost: 0 };
  holds = 0;
  /** Settles once the rows have been counted. */
  ready: Promise<void> = Promise.resolve();
  counted = false;

  cost(): number {
    let cost = this.storedCost;
    for (const doc of this.live.values()) cost += doc.cost();
    return cost;
  }

  docNotes(name: string): number {
    return this.live.get(name)?.notes?.count.notes ?? this.stored.get(name)?.notes ?? 0;
  }

  addNotes(notes: number, bytes: number): void {
    this.notes.notes += notes;
    this.notes.bytes += bytes;
  }

  store(name: string, totals: Totals): void {
    this.unstore(name);
    this.stored.set(name, totals);
    this.addNotes(totals.notes, totals.bytes);
    this.storedCost += totals.cost;
  }

  unstore(name: string): void {
    const before = this.stored.get(name);
    if (!before) return;
    this.stored.delete(name);
    this.addNotes(-before.notes, -before.bytes);
    this.storedCost -= before.cost;
  }

  /** Stops counting a loaded document; returns what it holds. */
  unload(name: string): Totals | null {
    const doc = this.live.get(name);
    if (!doc) return null;
    this.live.delete(name);
    doc.notes?.stop();
    const notes = doc.notes?.count ?? NO_NOTES;
    this.addNotes(-notes.notes, -notes.bytes);
    return { notes: notes.notes, bytes: notes.bytes, cost: doc.cost() };
  }

  forget(name: string): void {
    this.unstore(name);
    this.unload(name);
    this.gone.add(name);
  }

  /**
   * The bound adding these would pass, or null. A change that adds nothing to a measure never passes its bound.
   * `leave`: cost units the addition must leave under the cost bound besides what it adds.
   */
  over(adds: ReadonlyMap<string, Totals>, bounds: WorkshopBounds, leave: number): Bound | null {
    let notes = 0;
    let bytes = 0;
    let cost = 0;
    let costs = bounds.cost;
    for (const [name, add] of adds) {
      notes += add.notes;
      bytes += add.bytes;
      cost += add.cost;
      if (add.cost > 0) costs = Math.min(costs, costLimit(bounds, name));
      if (add.notes <= 0) continue;
      if (this.docNotes(name) + (this.heldNotes.get(name) ?? 0) + add.notes > bounds.tableNotes) return "table-notes";
    }
    if (notes > 0 && this.notes.notes + this.held.notes + notes > bounds.notes) return "notes";
    if (bytes > 0 && this.notes.bytes + this.held.bytes + bytes > bounds.noteBytes) return "note-bytes";
    if (cost > 0 && this.cost() + this.held.cost + cost + leave > costs) return "workshop-cost";
    return null;
  }
}

export interface WorkshopCountsDeps {
  bounds: WorkshopBounds;
  /** What each stored document of the workshop holds, by name. */
  stored(workshopId: string): Promise<Map<string, Totals>>;
  warn(obj: object, msg: string): void;
}

/** Room held for an addition: release it once the addition is written or refused. */
export type Hold = { refused: null; release: () => void } | { refused: Bound; release?: undefined };

/** Nothing to hold. */
export const NOTHING_HELD: Hold = Object.freeze({ refused: null, release: () => undefined });

/** After a failed count of a workshop's rows: the wait before the next, doubled after each failure up to the last. */
const RECOUNT_FIRST_MS = 1_000;
const RECOUNT_LAST_MS = 60_000;

/** The counts of every workshop with a loaded document or room held, against the bounds. */
export class WorkshopCounts {
  private readonly workshops = new Map<string, WorkshopCount>();

  constructor(private readonly deps: WorkshopCountsDeps) {}

  get bounds(): WorkshopBounds {
    return this.deps.bounds;
  }

  /** Counts a document that just loaded, from now until it is destroyed. `cost`: its tracked cost as it stands. */
  track(ref: DocRef, name: string, doc: Y.Doc, cost: () => number): void {
    const workshop = this.workshop(ref.workshopId);
    // A table added again under the id of one deleted: its documents count again.
    workshop.gone.delete(name);
    workshop.unstore(name);
    workshop.unload(name);
    let notes: LiveCount | null = null;
    const live: LiveDoc = { notes: null, cost };
    if (ref.kind === "table" || ref.kind === "private") {
      notes = new LiveCount(
        doc,
        { tableId: ref.tableId!, confidential: ref.kind === "private" },
        (added, bytes) => {
          if (workshop.live.get(name) === live && this.workshops.get(ref.workshopId) === workshop) {
            workshop.addNotes(added, bytes);
          }
        },
        (err) => this.deps.warn({ err, doc: name }, "Could not count a document's notes"),
      );
      live.notes = notes;
      workshop.addNotes(notes.count.notes, notes.count.bytes);
    }
    workshop.live.set(name, live);
    doc.once("destroy", () => {
      if (workshop.live.get(name) !== live) {
        notes?.stop();
        return;
      }
      // Stored just before it unloaded: its row holds what it holds now.
      const totals = workshop.unload(name);
      if (totals) workshop.store(name, totals);
      this.release(ref.workshopId, workshop);
    });
  }

  /** What a loaded document holds now, for its row; null when it is not counted. */
  totals(ref: DocRef, name: string): Totals | null {
    const doc = this.workshops.get(ref.workshopId)?.live.get(name);
    if (!doc) return null;
    const notes = doc.notes?.count ?? NO_NOTES;
    return { notes: notes.notes, bytes: notes.bytes, cost: doc.cost() };
  }

  /** Null once the workshop's rows are counted; otherwise a promise that settles when they are. */
  pending(workshopId: string): Promise<void> | null {
    const workshop = this.workshop(workshopId);
    if (workshop.counted) return null;
    workshop.holds += 1;
    return workshop.ready.finally(() => {
      workshop.holds -= 1;
      this.release(workshopId, workshop);
    });
  }

  /**
   * Holds room for what is about to be added to a workshop's documents (by name), against its bounds and the room
   * already held, once its rows are counted. A workshop not counted yet holds nothing and is refused as at its cost
   * bound: call pending() first. `leave`: cost units to leave under the cost bound besides what is added, for an
   * addition that must not take the last of it (a suggestion leaves the notes their room).
   */
  tryHold(workshopId: string, additions: ReadonlyMap<string, Totals>, leave = 0): Hold {
    const workshop = this.workshops.get(workshopId);
    if (!workshop?.counted) return { refused: "workshop-cost" };
    // Only what is added is held: what a change frees is free once it is applied, and counted then.
    const adds = new Map<string, Totals>();
    for (const [name, add] of additions) {
      adds.set(name, { notes: Math.max(0, add.notes), bytes: Math.max(0, add.bytes), cost: Math.max(0, add.cost) });
    }
    const refused = workshop.over(adds, this.deps.bounds, leave);
    if (refused) return { refused };
    workshop.holds += 1;
    for (const [name, add] of adds) {
      if (add.notes > 0) workshop.heldNotes.set(name, (workshop.heldNotes.get(name) ?? 0) + add.notes);
      workshop.held.notes += add.notes;
      workshop.held.bytes += add.bytes;
      workshop.held.cost += add.cost;
    }
    let released = false;
    return {
      refused: null,
      release: () => {
        if (released) return;
        released = true;
        for (const [name, add] of adds) {
          const left = (workshop.heldNotes.get(name) ?? 0) - add.notes;
          if (left > 0) workshop.heldNotes.set(name, left);
          else workshop.heldNotes.delete(name);
          workshop.held.notes -= add.notes;
          workshop.held.bytes -= add.bytes;
          workshop.held.cost -= add.cost;
        }
        workshop.holds -= 1;
        this.release(workshopId, workshop);
      },
    };
  }

  /** tryHold, once the workshop's rows are counted. */
  async hold(workshopId: string, adds: ReadonlyMap<string, Totals>, leave = 0): Promise<Hold> {
    const workshop = this.workshop(workshopId);
    workshop.holds += 1;
    try {
      if (!workshop.counted) await workshop.ready;
      return this.tryHold(workshopId, adds, leave);
    } finally {
      workshop.holds -= 1;
      this.release(workshopId, workshop);
    }
  }

  /** The workshop's totals as they stand, with each document's, once its rows are counted. For tests and logs. */
  async counts(workshopId: string): Promise<Totals & { documents: ReadonlyMap<string, Totals> }> {
    const workshop = this.workshop(workshopId);
    workshop.holds += 1;
    try {
      if (!workshop.counted) await workshop.ready;
      const documents = new Map<string, Totals>();
      for (const [name, totals] of workshop.stored) documents.set(name, { ...totals });
      for (const name of workshop.live.keys()) documents.set(name, this.totals(parseDocName(name)!, name)!);
      return { ...workshop.notes, cost: workshop.cost(), documents };
    } finally {
      workshop.holds -= 1;
      this.release(workshopId, workshop);
    }
  }

  /** A table was deleted, with its documents. */
  forgetTable(workshopId: string, tableId: string): void {
    const workshop = this.workshops.get(workshopId);
    if (!workshop) return;
    for (const kind of ["table", "private", "spotlight"] as const)
      workshop.forget(docName({ kind, workshopId, tableId }));
    this.release(workshopId, workshop);
  }

  forgetWorkshop(workshopId: string): void {
    const workshop = this.workshops.get(workshopId);
    if (!workshop) return;
    for (const doc of workshop.live.values()) doc.notes?.stop();
    workshop.live.clear();
    this.workshops.delete(workshopId);
  }

  private workshop(workshopId: string): WorkshopCount {
    let workshop = this.workshops.get(workshopId);
    if (workshop) return workshop;
    workshop = new WorkshopCount();
    this.workshops.set(workshopId, workshop);
    const counting = workshop;
    counting.ready = this.countStored(workshopId, counting).then(
      () => {
        counting.counted = true;
        this.release(workshopId, counting);
      },
      (err: unknown) => {
        // Changes go on, checked against the loaded documents alone, while the rows are counted again in the
        // background: a database that is away for a moment does not stop the workshop.
        this.deps.warn({ err }, "Could not count a workshop's documents");
        counting.counted = true;
        this.countLater(workshopId, counting, RECOUNT_FIRST_MS);
        this.release(workshopId, counting);
      },
    );
    return workshop;
  }

  /** Counts a workshop's rows again after a failed count, waiting longer after each failure. */
  private countLater(workshopId: string, workshop: WorkshopCount, delayMs: number): void {
    const timer = setTimeout(() => {
      // Dropped meanwhile: its rows are counted afresh when it is next needed.
      if (this.workshops.get(workshopId) !== workshop) return;
      this.countStored(workshopId, workshop).catch((err: unknown) => {
        this.deps.warn({ err }, "Could not count a workshop's documents");
        this.countLater(workshopId, workshop, Math.min(delayMs * 2, RECOUNT_LAST_MS));
      });
    }, delayMs);
    timer.unref();
  }

  /** Counts the rows of the workshop's documents that are not loaded. */
  private async countStored(workshopId: string, workshop: WorkshopCount): Promise<void> {
    const rows = await this.deps.stored(workshopId);
    for (const [name, totals] of rows) {
      // A loaded document counts itself as it changes; one that unloaded or was deleted meanwhile is counted.
      if (workshop.live.has(name) || workshop.stored.has(name) || workshop.gone.has(name)) continue;
      workshop.store(name, totals);
    }
  }

  /** Drops a workshop's counts once nothing needs them: they are counted again from the rows. */
  private release(workshopId: string, workshop: WorkshopCount): void {
    if (workshop.live.size > 0 || workshop.holds > 0 || !workshop.counted) return;
    if (this.workshops.get(workshopId) === workshop) this.workshops.delete(workshopId);
  }
}
