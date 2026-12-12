// A workshop's bounds (docs/architecture.md, "Workshop bounds"): what a note takes up, what an update can add, the
// counts kept against the bounds, and that a workshop at its bounds exports and imports again.

import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  ACTION_IDS,
  ENTRY_TYPE_IDS,
  FIND_GROUP_IDS,
  LENSES,
  LENS_IDS,
  OUTCOME_IDS,
  SESSION_IDS,
  TAG_IDS,
} from "@gt/content";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  docName,
  ENTRY_DATA_FIELDS,
  EPOCH_ISO,
  fromOfflineBackup,
  GAME_INFO,
  importDocWrites,
  initTableDoc,
  materialize,
  normalizeEntry,
  planImport,
  removeEntry,
  toOfflineBackup,
  updateEntryField,
  writeEntry,
  type DocRef,
  type Entry,
  type EntryDataField,
} from "@gt/model";
import {
  countNotes,
  DEFAULT_WORKSHOP_BOUNDS,
  LARGEST_FIXED_SIZE,
  noteGrowth,
  noteSize,
  WorkshopCounts,
  type Totals,
} from "../../src/realtime/bounds.ts";
import { CostTracker, DOC_COST_BUDGET, DocumentCost, SERVER_WRITE_RESERVE } from "../../src/realtime/cost.ts";
import { inspectUpdate, MAX_STEP2_BYTES } from "../../src/realtime/validate.ts";
import { BACKUP_BODY_LIMIT } from "../../src/routes/backup.ts";
import { MAX_TABLES } from "../../src/workshops/queries.ts";

// ---------------------------------------------------------------- helpers

const TABLE = "t_table";
const HOME = { tableId: TABLE, confidential: false };
const AT = "2026-12-11T09:00:00.000Z";

function entry(id: string, fields: Partial<Record<keyof Entry, unknown>> = {}): Entry {
  const e = normalizeEntry({ id, table: TABLE, at: AT, text: `Note ${id}`, ...fields }, { requireId: true });
  if (!e) throw new Error("bad test entry");
  return e;
}

/** A device's document, sending each change as an update. */
function device(server: Y.Doc, id: number): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  doc.clientID = id;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  return { doc, updates };
}

function serverDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 999_999;
  initTableDoc(doc, {}, "server");
  return doc;
}

/** What the server would hold for an update, then what applying it changed: the growth must bound the change. */
function applyChecked(
  server: Y.Doc,
  update: Uint8Array,
): { growth: { notes: number; bytes: number }; notes: number; bytes: number } {
  const inspected = inspectUpdate(update, "table", server, MAX_STEP2_BYTES);
  expect(inspected.problem).toBeNull();
  const growth = noteGrowth(server, HOME, inspected.writes!);
  const before = countNotes(server, HOME);
  Y.applyUpdate(server, update);
  const after = countNotes(server, HOME);
  return { growth, notes: after.notes - before.notes, bytes: after.bytes - before.bytes };
}

const last = <T>(list: T[]): T => list[list.length - 1]!;

/** A seeded generator, so a failing run can be replayed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const ALL_CARDS = LENSES.flatMap((l) => l.cards.map((c) => `${l.code}${c.n}`));

// ---------------------------------------------------------------- what a note takes up

describe("what a note takes up", () => {
  it("is the bytes it adds to a backup's list of notes, as compact JSON", () => {
    const notes = [entry("a"), entry("b", { text: "Ünïcödé “quotes” and \\ slashes 🚚", who: "Zoë" }), entry("c")];
    const total = notes.reduce((sum, e) => sum + noteSize(e), 0);
    // The list's brackets, less the comma after the last note.
    expect(Buffer.byteLength(JSON.stringify(notes))).toBe(total + 1);
  });

  it("besides its free text, is never more than the largest note's fixed fields", () => {
    const empty = { text: "", who: "", askWho: "", owner: "", due: "", how: "", result: "" };
    const choices: Array<[EntryDataField | "confidential", readonly unknown[]]> = [
      ["session", SESSION_IDS],
      ["card", ALL_CARDS],
      ["action", [...ACTION_IDS, null]],
      ["lens", [...LENS_IDS, null]],
      ["type", ENTRY_TYPE_IDS],
      ["fromType", [...ENTRY_TYPE_IDS, null]],
      ["outcome", OUTCOME_IDS],
      ["tag", [...TAG_IDS, null]],
      ["group", [...FIND_GROUP_IDS, ""]],
      ["source", ["log", "spotlight"]],
      ["starred", [true, false]],
      ["confidential", [true, false]],
      ["link", ["x".repeat(64), null]],
    ];
    let largest = 0;
    for (const [field, values] of choices) {
      for (const value of values) {
        const e = normalizeEntry(
          { ...empty, id: "i".repeat(64), table: "t".repeat(64), at: AT, card: "W10", [field]: value },
          { requireId: true },
        )!;
        largest = Math.max(largest, noteSize(e));
      }
    }
    expect(largest).toBeLessThanOrEqual(LARGEST_FIXED_SIZE);
  });
});

// ---------------------------------------------------------------- what an update can add

describe("what an update can add to a document's notes", () => {
  it("counts a new note once, and no less than it takes up", () => {
    const server = serverDoc();
    const a = device(server, 1);
    writeEntry(a.doc, entry("n1", { text: "x".repeat(900), who: "Priya" }));
    const applied = applyChecked(server, last(a.updates));
    expect(applied.growth.notes).toBe(1);
    expect(applied.notes).toBe(1);
    expect(applied.growth.bytes).toBeGreaterThanOrEqual(applied.bytes);
  });

  it("counts what a longer text adds exactly, and a shorter text, a removal, or a repeat as nothing", () => {
    const server = serverDoc();
    const a = device(server, 1);
    writeEntry(a.doc, entry("n1", { text: "short" }));
    applyChecked(server, last(a.updates));

    updateEntryField(a.doc, "n1", "text", "a much longer text than before");
    const longer = applyChecked(server, last(a.updates));
    expect(longer.growth).toEqual({ notes: 0, bytes: longer.bytes });
    expect(longer.bytes).toBeGreaterThan(0);

    updateEntryField(a.doc, "n1", "text", "tiny");
    expect(applyChecked(server, last(a.updates)).growth).toEqual({ notes: 0, bytes: 0 });

    const sent = last(a.updates);
    const again = inspectUpdate(sent, "table", server, MAX_STEP2_BYTES);
    expect(noteGrowth(server, HOME, again.writes!)).toEqual({ notes: 0, bytes: 0 });

    removeEntry(a.doc, "n1");
    const removed = applyChecked(server, last(a.updates));
    expect(removed.growth).toEqual({ notes: 0, bytes: 0 });
    expect(removed.notes).toBe(-1);
  });

  it("counts a card that brings its lens with it", () => {
    const server = serverDoc();
    const a = device(server, 1);
    writeEntry(a.doc, entry("n1", { type: "answer", lens: null, card: null }));
    applyChecked(server, last(a.updates));
    updateEntryField(a.doc, "n1", "card", "W4");
    const applied = applyChecked(server, last(a.updates));
    expect(applied.bytes).toBeGreaterThan(0);
    expect(applied.growth.bytes).toBeGreaterThanOrEqual(applied.bytes);
  });

  it("counts what a note's fields falling back to their defaults can add, when a crafted client removes them", () => {
    const server = serverDoc();
    const a = device(server, 1);
    // Each of these reads longer once removed: the default session, type and outcome are longer, a star reads false,
    // and the default type brings the card's lens.
    const short = { session: "full", type: "cause", outcome: "name-it", starred: true, card: "O1", lens: null };
    for (let i = 0; i < 20; i += 1) writeEntry(a.doc, entry(`n${i}`, short));
    for (const update of a.updates.splice(0)) applyChecked(server, update);
    a.doc.transact(() => {
      for (let i = 0; i < 20; i += 1) {
        const note = a.doc.getMap<Y.Map<unknown>>("entries").get(`n${i}`)!;
        for (const field of ["session", "type", "outcome", "starred", "lens"]) note.delete(field);
      }
    });
    const removed = applyChecked(server, Y.mergeUpdates(a.updates.splice(0)));
    expect(removed.bytes).toBeGreaterThan(20 * 10);
    expect(removed.notes).toBe(0);
    expect(removed.growth.bytes).toBeGreaterThanOrEqual(removed.bytes);
  });

  it("counts removing a note as nothing, along with the fields it takes with it", () => {
    const server = serverDoc();
    const a = device(server, 1);
    writeEntry(a.doc, entry("n1"));
    applyChecked(server, last(a.updates));
    // Another device set the fields, so the update removes them before it removes the note.
    const b = device(server, 2);
    updateEntryField(b.doc, "n1", "session", "full");
    updateEntryField(b.doc, "n1", "type", "cause");
    applyChecked(server, Y.mergeUpdates(b.updates));
    // A crafted client may remove the fields and the note in one update.
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(server));
    a.updates.length = 0;
    a.doc.transact(() => {
      const note = a.doc.getMap<Y.Map<unknown>>("entries").get("n1")!;
      for (const field of ["session", "type"]) note.delete(field);
      a.doc.getMap("entries").delete("n1");
    });
    const removed = applyChecked(server, Y.mergeUpdates(a.updates));
    expect(removed.notes).toBe(-1);
    expect(removed.growth).toEqual({ notes: 0, bytes: 0 });
  });

  it("counts a note sent as a plain object, as a crafted client may, exactly", () => {
    const server = serverDoc();
    const a = device(server, 1);
    a.doc.getMap("entries").set("n1", { text: "y".repeat(300), who: "Sam", type: "answer" });
    const applied = applyChecked(server, last(a.updates));
    expect(applied.notes).toBe(1);
    expect(applied.growth).toEqual({ notes: 1, bytes: applied.bytes });
  });

  it("counts nothing under a key that is not a note's id", () => {
    const server = serverDoc();
    const a = device(server, 1);
    a.doc.getMap("entries").set("not an id!", { text: "z".repeat(300) });
    expect(applyChecked(server, last(a.updates))).toEqual({ growth: { notes: 0, bytes: 0 }, notes: 0, bytes: 0 });
  });

  it("never counts less than any change of three devices adds, over a long random session", () => {
    // One of them is crafted, and also removes fields from notes, which the app never does.
    const rand = random(20261211);
    const server = serverDoc();
    const devices = [device(server, 1), device(server, 2), device(server, 3)];
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const text = () => "w".repeat(Math.floor(rand() * 1_200));
    const fields: Array<[EntryDataField, () => unknown]> = [
      ["text", text],
      ["who", () => "n".repeat(Math.floor(rand() * 130))],
      ["how", text],
      ["card", () => pick([...ALL_CARDS, null, "bogus"])],
      ["type", () => pick(ENTRY_TYPE_IDS)],
      ["lens", () => pick([...LENS_IDS, null])],
      ["tag", () => pick([...TAG_IDS, null])],
      ["starred", () => rand() < 0.5],
      ["link", () => pick(["x".repeat(64), null, 7])],
      ["session", () => pick(SESSION_IDS)],
      ["outcome", () => pick(OUTCOME_IDS)],
    ];
    let notes = 0;
    for (let step = 0; step < 600; step += 1) {
      const d = pick(devices);
      // What the server has reaches the device first, as it would over its connection.
      Y.applyUpdate(d.doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(d.doc)));
      const sent = d.updates.length;
      const ids = [...d.doc.getMap("entries").keys()];
      const roll = rand();
      if (roll < 0.3 || ids.length === 0) writeEntry(d.doc, entry(`n${step}`, { text: text() }));
      else if (roll < 0.8) {
        const [field, value] = pick(fields);
        updateEntryField(d.doc, pick(ids), field, value() as never);
      } else if (roll < 0.9 && d === devices[2]) {
        const note = d.doc.getMap<unknown>("entries").get(pick(ids));
        if (note instanceof Y.Map) note.delete(pick([...ENTRY_DATA_FIELDS]));
      } else removeEntry(d.doc, pick(ids));
      for (const update of d.updates.slice(sent)) {
        const applied = applyChecked(server, update);
        expect(applied.growth.notes).toBeGreaterThanOrEqual(applied.notes);
        expect(applied.growth.bytes).toBeGreaterThanOrEqual(applied.bytes);
        notes += applied.notes;
      }
    }
    expect(countNotes(server, HOME).notes).toBe(notes);
  });
});

// ---------------------------------------------------------------- the counts

// Tables' documents may cost 1,000 together; the workshop's own documents may use 200 more.
const BOUNDS = { notes: 10, tableNotes: 6, noteBytes: 10_000, cost: 1_200, reserve: 200, notesRoom: 300 };
const ws = "ws_1";
const tableDoc = (tableId: string): DocRef => ({ kind: "table", workshopId: ws, tableId });

function counts(rows: Array<[string, Totals]> = [], bounds = BOUNDS) {
  let reads = 0;
  const workshopCounts = new WorkshopCounts({
    bounds,
    stored: async () => {
      reads += 1;
      return new Map(rows);
    },
    warn: () => undefined,
  });
  return { counts: workshopCounts, reads: () => reads };
}

const adds = (name: string, notes: number, bytes = 0, cost = 0) =>
  new Map<string, Totals>([[name, { notes, bytes, cost }]]);

describe("a workshop's counts", () => {
  it("count its stored documents from their rows, and refuse what would pass each bound", async () => {
    const t1 = docName(tableDoc("t1"));
    const t2 = docName(tableDoc("t2"));
    const { counts: c } = counts([
      [t1, { notes: 5, bytes: 5_000, cost: 400 }],
      [t2, { notes: 3, bytes: 1_000, cost: 300 }],
    ]);
    expect((await c.hold(ws, adds(t1, 2))).refused).toBe("table-notes");
    expect((await c.hold(ws, adds(t2, 3))).refused).toBe("notes");
    expect((await c.hold(ws, adds(t2, 1, 4_001))).refused).toBe("note-bytes");
    expect((await c.hold(ws, adds(t2, 0, 0, 301))).refused).toBe("workshop-cost");
    // What frees room, or adds nothing, is never refused, and holds nothing.
    const frees = await c.hold(ws, adds(t1, -1, -100, 0));
    expect(frees.refused).toBeNull();

    const held = await c.hold(ws, adds(t2, 2, 1_000, 100));
    expect(held.refused).toBeNull();
    // Held room counts until it is released.
    expect((await c.hold(ws, adds(t2, 1))).refused).toBe("notes");
    expect((await c.hold(ws, adds(t2, 0, 0, 201))).refused).toBe("workshop-cost");
    held.release!();
    frees.release!();
    const after = await c.hold(ws, adds(t2, 1));
    expect(after.refused).toBeNull();
    after.release!();
  });

  it("leave the reserve to the workshop's own documents", async () => {
    const t1 = docName(tableDoc("t1"));
    const meta = docName({ kind: "meta", workshopId: ws });
    const registry = docName({ kind: "tables", workshopId: ws });
    const { counts: c } = counts([[t1, { notes: 1, bytes: 100, cost: 1_000 }]]);
    // The tables used up their room: their documents take nothing more, the workshop's own take the reserve.
    expect((await c.hold(ws, adds(t1, 0, 0, 1))).refused).toBe("workshop-cost");
    const control = await c.hold(ws, adds(meta, 0, 0, 150));
    expect(control.refused).toBeNull();
    expect((await c.hold(ws, adds(registry, 0, 0, 51))).refused).toBe("workshop-cost");
    const registryWrite = await c.hold(ws, adds(registry, 0, 0, 50));
    expect(registryWrite.refused).toBeNull();
    control.release!();
    registryWrite.release!();
    // An addition to a table's document and to the workshop's own gets the tables' room.
    const both = new Map<string, Totals>([
      [registry, { notes: 0, bytes: 0, cost: 10 }],
      [t1, { notes: 0, bytes: 0, cost: 1 }],
    ]);
    expect((await c.hold(ws, both)).refused).toBe("workshop-cost");
  });

  it("leave the room an addition asks them to leave, without holding it", async () => {
    const t1 = docName(tableDoc("t1"));
    const { counts: c } = counts([[t1, { notes: 1, bytes: 100, cost: 400 }]]);
    // The tables have 600 units of room left: a suggestion, which leaves the notes 300 of them, takes 300 at most.
    expect((await c.hold(ws, adds(t1, 0, 0, 301), BOUNDS.notesRoom)).refused).toBe("workshop-cost");
    const suggestion = await c.hold(ws, adds(t1, 0, 0, 300), BOUNDS.notesRoom);
    expect(suggestion.refused).toBeNull();
    // What it leaves is not held: a note may still take it.
    const note = await c.hold(ws, adds(t1, 1, 100, 300));
    expect(note.refused).toBeNull();
    suggestion.release!();
    note.release!();
  });

  it("follow a loaded document as it changes, keep it when it unloads, then count again from the rows", async () => {
    const name = docName(tableDoc(TABLE));
    const { counts: c, reads } = counts([[name, { notes: 0, bytes: 0, cost: 0 }]]);
    const doc = new Y.Doc();
    let cost = 100;
    c.track(tableDoc(TABLE), name, doc, () => cost);
    writeEntry(doc, entry("n1"));
    writeEntry(doc, entry("n2"));
    cost = 250;
    const live = await c.counts(ws);
    expect(live).toMatchObject({ notes: 2, cost: 250 });
    expect(live.bytes).toBe(noteSize(entry("n1")) + noteSize(entry("n2")));
    expect(reads()).toBe(1);

    doc.destroy();
    // Nothing needs the counts once the document unloads: the next asks the rows again.
    await c.counts(ws);
    expect(reads()).toBe(2);
  });

  it("forget a deleted table's documents", async () => {
    const t1 = docName(tableDoc("t1"));
    const { counts: c } = counts([[t1, { notes: 6, bytes: 600, cost: 600 }]]);
    expect((await c.hold(ws, adds(t1, 1))).refused).toBe("table-notes");
    const doc = new Y.Doc();
    c.track(
      { kind: "spotlight", workshopId: ws, tableId: "t1" },
      docName({ kind: "spotlight", workshopId: ws, tableId: "t1" }),
      doc,
      () => 300,
    );
    c.forgetTable(ws, "t1");
    expect(await c.counts(ws)).toMatchObject({ notes: 0, bytes: 0, cost: 0 });
    doc.destroy();
  });

  it("decide nothing for a workshop before its rows are counted", async () => {
    const t1 = docName(tableDoc("t1"));
    const { counts: c } = counts([[t1, { notes: 1, bytes: 1, cost: 1 }]]);
    // A device's document loads first, then its update waits for the count.
    const doc = new Y.Doc();
    c.track(tableDoc("t2"), docName(tableDoc("t2")), doc, () => 0);
    const counting = c.pending(ws);
    expect(counting).not.toBeNull();
    expect(c.tryHold(ws, adds(t1, 1)).refused).toBe("workshop-cost");
    await counting;
    expect(c.pending(ws)).toBeNull();
    const held = c.tryHold(ws, adds(t1, 1));
    expect(held.refused).toBeNull();
    held.release!();
    doc.destroy();
  });

  it("count the rows again in the background when a count fails, and only for a workshop still counted", async () => {
    vi.useFakeTimers();
    try {
      const t1 = docName(tableDoc("t1"));
      let failures = 2;
      let reads = 0;
      const warnings: string[] = [];
      const c = new WorkshopCounts({
        bounds: BOUNDS,
        stored: async () => {
          reads += 1;
          if (failures > 0) {
            failures -= 1;
            throw new Error("The database is away");
          }
          return new Map([[t1, { notes: 6, bytes: 600, cost: 600 }]]);
        },
        warn: (_obj, msg) => warnings.push(msg),
      });
      const doc = new Y.Doc();
      c.track(tableDoc("t2"), docName(tableDoc("t2")), doc, () => 0);
      // Until a count works, the loaded documents alone count: the workshop goes on.
      const meanwhile = await c.hold(ws, adds(t1, 1));
      expect(meanwhile.refused).toBeNull();
      meanwhile.release!();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads).toBe(2);
      // The next try waits twice as long; then the rows count.
      await vi.advanceTimersByTimeAsync(1_999);
      expect(reads).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toBe(3);
      expect(warnings).toEqual(["Could not count a workshop's documents", "Could not count a workshop's documents"]);
      expect((await c.hold(ws, adds(t1, 1))).refused).toBe("table-notes");
      expect(await c.counts(ws)).toMatchObject({ notes: 6, bytes: 600, cost: 600 });
      doc.destroy();

      // A workshop dropped before its next try is counted afresh when it is next needed, never in the background.
      failures = 1;
      const other = new Y.Doc();
      c.track(tableDoc("t2"), docName(tableDoc("t2")), other, () => 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(4);
      other.destroy();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reads).toBe(4);
      expect((await c.hold(ws, adds(t1, 1))).refused).toBe("table-notes");
      expect(reads).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------- a workshop at its bounds

/** The most a workshop holds besides notes: every table at its longest, and a Spotlight with its longest deck. */
function fullWorkshop(entries: Entry[], tables = MAX_TABLES): unknown {
  const long = (n: number) => "m".repeat(n);
  const lines = Array.from({ length: 30 }, () => Array.from({ length: 30 }, () => long(1_000)));
  const ids = Array.from({ length: tables }, (_, i) => `t_${String(i).padStart(2, "0")}${"t".repeat(60)}`);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { ...GAME_INFO },
    exportedAt: AT,
    workshop: {
      id: "ws_offline",
      client: long(500),
      date: "2026-12-11",
      session: "use-cases",
      challenge: { front: lines },
      tables: ids.map((id) => ({
        id,
        name: long(500),
        players: Array.from({ length: 60 }, () => long(500)),
        useCase: lines,
      })),
      entries: entries.map((e, i) => ({ ...e, table: ids[i % ids.length] })),
      spotlight: {
        session: "use-cases",
        table: ids[0],
        order: Array.from({ length: 1_000 }, () => "build-on-it#99"),
        phase: "read",
      },
      ui: {},
      createdAt: AT,
      updatedAt: AT,
    },
  };
}

/** Notes of `count`, each taking up `size` bytes (within a few), of text and names at their longest. */
function notesOfSize(count: number, size: number): Entry[] {
  const base = entry("x".repeat(64), { text: "", at: AT, table: "t".repeat(64) });
  const room = size - noteSize(base);
  const parts = { text: 4_000, how: 4_000, result: 4_000, who: 120, askWho: 120, owner: 120, due: 120 };
  return Array.from({ length: count }, (_, i) => {
    let left = room;
    const fields: Partial<Record<keyof Entry, string>> = {};
    for (const [field, most] of Object.entries(parts)) {
      const n = Math.max(0, Math.min(most, left));
      fields[field as keyof Entry] = "q".repeat(n);
      left -= n;
    }
    return entry(`${String(i).padStart(6, "0")}${"x".repeat(58)}`, { ...fields, table: "t".repeat(64) });
  });
}

/** The documents an import builds for a backup, by name. */
function imported(backup: unknown): Map<string, { ref: DocRef; state: Uint8Array }> {
  const plan = planImport(fromOfflineBackup(backup));
  const docs = new Map<string, { ref: DocRef; state: Uint8Array }>();
  for (const write of importDocWrites("ws_import", plan)) {
    const doc = new Y.Doc();
    write.apply(doc);
    docs.set(write.name, { ref: write.ref, state: Y.encodeStateAsUpdate(doc) });
    doc.destroy();
  }
  return docs;
}

/** The workshop's backup as the server exports it, from its documents. */
function exported(docs: Map<string, { ref: DocRef; state: Uint8Array }>): string {
  const open = new Map<string, Y.Doc>();
  for (const [name, { state }] of docs) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    open.set(name, doc);
  }
  try {
    const workshop = materialize(
      { doc: (ref) => open.get(docName(ref)) ?? null, access: () => "write" },
      { workshopId: "ws_import" },
    );
    return JSON.stringify(toOfflineBackup(workshop));
  } finally {
    for (const doc of open.values()) doc.destroy();
  }
}

const BACKUP_DOC_LIMIT = DOC_COST_BUDGET - SERVER_WRITE_RESERVE;

/**
 * One table of a heavy workshop over two days, as the server tracks its documents while devices write them: 150
 * notes a day of 1,000 characters, typed by three devices (600 characters, then 800, then all), starred, some tagged,
 * a tenth confidential and a few moved, and on the second day a third of the first day's notes edited again. The
 * documents load from their state each morning. Returns the most its two documents cost together, and its notes.
 */
function heavyTable(seed: number): { cost: number; notes: number; bytes: number } {
  const rand = random(seed);
  const prose = (n: number, i: number) =>
    `${i} the handoff between intake and review loses context every time a case changes owner `.repeat(20).slice(0, n);
  let states = [Y.encodeStateAsUpdate(serverDoc()), Y.encodeStateAsUpdate(new Y.Doc())];
  const firstDay: string[] = [];
  let peak = 0;
  for (let day = 0; day < 2; day += 1) {
    const docs = states.map((state) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      return { doc, cost: new DocumentCost(doc, CostTracker.fromState(state, Infinity).tracker!) };
    });
    const devices = [1, 2, 3].map((id) => docs.map(({ doc }) => device(doc, day * 10 + id)));
    /** A device writes to one of the table's documents (0: its notes, 1: its confidential notes) and sends it. */
    const write = (by: number, home: number, change: (doc: Y.Doc) => void) => {
      const d = devices[by]![home]!;
      const server = docs[home]!.doc;
      Y.applyUpdate(d.doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(d.doc)));
      const sent = d.updates.length;
      change(d.doc);
      for (const update of d.updates.slice(sent)) Y.applyUpdate(server, update);
    };
    const anyone = () => Math.floor(rand() * 3);
    for (let i = 0; i < 150; i += 1) {
      const home = rand() < 0.1 ? 1 : 0;
      const full = prose(1_000, i);
      const e = entry(`d${day}n${i}`, {
        text: full.slice(0, 600),
        who: "Priya Raman",
        askWho: "Claims lead",
        card: "W4",
        confidential: home === 1,
      });
      const by = anyone();
      write(by, home, (d) => writeEntry(d, e));
      write(by, home, (d) => updateEntryField(d, e.id, "text", full.slice(0, 800)));
      write(anyone(), home, (d) => updateEntryField(d, e.id, "text", full));
      write(anyone(), home, (d) => updateEntryField(d, e.id, "starred", true));
      if (rand() < 0.3) write(by, home, (d) => updateEntryField(d, e.id, "tag", TAG_IDS[0]));
      if (rand() < 0.05) {
        write(by, home, (d) => removeEntry(d, e.id));
        write(by, 1 - home, (d) => writeEntry(d, { ...e, text: full, starred: true, confidential: home === 0 }));
      } else if (home === 0 && day === 0) firstDay.push(e.id);
      if (day > 0 && rand() < 0.3) {
        const old = firstDay[Math.floor(rand() * firstDay.length)]!;
        write(by, 0, (d) => updateEntryField(d, old, "text", prose(1_000, i + 7)));
        write(by, 0, (d) => updateEntryField(d, old, "starred", false));
      }
    }
    peak = Math.max(peak, docs[0]!.cost.total + docs[1]!.cost.total);
    states = docs.map(({ doc }) => Y.encodeStateAsUpdate(doc));
    for (const list of devices) for (const d of list) d.doc.destroy();
    for (const { doc, cost } of docs) {
      cost.destroy();
      doc.destroy();
    }
  }
  const counted = states.map((state, home) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const count = countNotes(doc, { tableId: TABLE, confidential: home === 1 });
    doc.destroy();
    return count;
  });
  return {
    cost: peak,
    notes: counted[0]!.notes + counted[1]!.notes,
    bytes: counted[0]!.bytes + counted[1]!.bytes,
  };
}

describe("a workshop at its bounds", () => {
  const bounds = DEFAULT_WORKSHOP_BOUNDS;

  it("holds a heavy workshop five times over", () => {
    // Two days at 10 tables, each like this one: 300 notes of 1,000 characters.
    const table = heavyTable(7);
    expect(table.notes).toBe(300);
    expect(bounds.notes).toBeGreaterThanOrEqual(5 * 10 * table.notes);
    expect(bounds.tableNotes).toBeGreaterThanOrEqual(5 * table.notes);
    expect(bounds.noteBytes).toBeGreaterThanOrEqual(5 * 10 * table.bytes);
    // Its tables' documents within the tables' room; the workshop's own documents (the control room and the
    // registry, about 20,000 units over two days) within the reserve.
    expect(5 * 10 * table.cost).toBeLessThanOrEqual(bounds.cost - bounds.reserve);
    expect(5 * 20_000).toBeLessThanOrEqual(bounds.reserve);
    // Builds and edits two documents over two days with the server's cost tracking: a few seconds, longer while
    // other test files run.
  }, 60_000);

  it("exports within the import's body limit, and its backup imports again within the room of its tables", () => {
    // As many notes as a workshop may have, taking up all the bytes it may, over every table it may have, and the
    // longest of everything else.
    const notes = notesOfSize(bounds.notes, Math.floor(bounds.noteBytes / bounds.notes));
    expect(notes.reduce((sum, e) => sum + noteSize(e), 0)).toBeLessThanOrEqual(bounds.noteBytes);
    const docs = imported(fullWorkshop(notes));
    const json = exported(docs);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(BACKUP_BODY_LIMIT);

    // The export, imported again: every document within its budget, and all of them within the workshop's.
    const again = imported(JSON.parse(json));
    let notesAgain = 0;
    let cost = 0;
    for (const [name, { ref, state }] of again) {
      const counted = CostTracker.fromState(state, BACKUP_DOC_LIMIT);
      expect(counted.tracker, name).not.toBeNull();
      cost += counted.cost;
      if (ref.kind === "table" || ref.kind === "private") {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, state);
        notesAgain += countNotes(doc, { tableId: ref.tableId!, confidential: ref.kind === "private" }).notes;
        doc.destroy();
      }
    }
    expect(notesAgain).toBe(bounds.notes);
    // Within the tables' room: an import leaves the reserve, as every addition to a table does.
    expect(cost).toBeLessThanOrEqual(bounds.cost - bounds.reserve);
    // Builds, exports and imports again 15,000 notes and 25 MB: about four seconds alone, longer while other test
    // files run.
  }, 60_000);

  it("imports one table at its bounds within its document's budget", () => {
    // As many notes as one table may have, taking up all the bytes the workshop may.
    const notes = notesOfSize(bounds.tableNotes, Math.floor(bounds.noteBytes / bounds.tableNotes));
    expect(notes.reduce((sum, e) => sum + noteSize(e), 0)).toBeLessThanOrEqual(bounds.noteBytes);
    const docs = imported(fullWorkshop(notes, 1));
    const table = [...docs.values()].find((d) => d.ref.kind === "table")!;
    const counted = CostTracker.fromState(table.state, BACKUP_DOC_LIMIT);
    expect(counted.tracker).not.toBeNull();
    expect(counted.cost).toBeLessThanOrEqual(BACKUP_DOC_LIMIT);
  });

  it("counts the notes of a stored document as an export reads them", () => {
    const doc = new Y.Doc();
    const notes = [entry("a", { text: "one" }), entry("b", { text: "two", confidential: true })];
    for (const e of notes) writeEntry(doc, e);
    const counted = countNotes(doc, HOME);
    expect(counted.notes).toBe(2);
    // The document decides table and confidentiality, as an export reads them.
    const read = notes.map((e) => ({ ...e, table: TABLE, confidential: false }));
    expect(counted.bytes).toBe(read.reduce((sum, e) => sum + noteSize(e), 0));
    expect(EPOCH_ISO).toHaveLength(AT.length);
  });
});
