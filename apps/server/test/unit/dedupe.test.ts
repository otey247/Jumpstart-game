// The duplicate cleaner while the database is out of reach: it backs off and logs rarely, then settles once the
// database answers again.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  docName,
  entryItem,
  hasEntry,
  moveSource,
  normalizeEntry,
  writeEntry,
  writeMovedEntry,
  writeMoveOut,
  type DocRef,
  type Entry,
  type EntryHome,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { DEDUPE_MAX_RETRY_MS, DuplicateCleaner, movedInto } from "../../src/realtime/dedupe.ts";

const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });

describe("the duplicate cleaner during a database outage", () => {
  let down: boolean;
  let queries: number;
  let warnings: Array<{ failures?: unknown }>;
  let cleaner: DuplicateCleaner;

  beforeEach(() => {
    vi.useFakeTimers();
    down = true;
    queries = 0;
    warnings = [];
    const db = {
      query: async () => {
        queries += 1;
        if (down) throw refused;
        return { rows: [] };
      },
    } as unknown as Db;
    cleaner = new DuplicateCleaner(
      {
        db,
        liveDoc: () => null,
        snapshot: async () => null,
        write: async () => true,
        store: async () => true,
        settling: () => false,
        warn: (obj) => void warnings.push(obj as { failures?: unknown }),
      },
      { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 },
    );
  });

  afterEach(() => {
    cleaner.stop();
    vi.useRealTimers();
  });

  it("waits longer after each failed check and logs one a minute, not one a retry", async () => {
    cleaner.note("ws_1", ["e_1", "e_2"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // 1 s, 2 s, 4 s ... up to a minute between checks: 6 checks in the first 63.5 s, then one a minute.
    expect(queries).toBeGreaterThanOrEqual(14);
    expect(queries).toBeLessThanOrEqual(16);
    expect(warnings.length).toBeGreaterThanOrEqual(9);
    expect(warnings.length).toBeLessThanOrEqual(11);
    expect(warnings[0]!.failures).toBe(1);
    expect(cleaner.idle).toBe(false);

    down = false;
    await vi.advanceTimersByTimeAsync(DEDUPE_MAX_RETRY_MS);
    expect(cleaner.idle).toBe(true);
  });

  it("checks at its usual pace again once a check works", async () => {
    cleaner.note("ws_1", ["e_1"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(queries).toBe(1);
    down = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleaner.idle).toBe(true);

    const before = queries;
    cleaner.note("ws_1", ["e_3"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(queries).toBe(before + 1);
    expect(cleaner.idle).toBe(true);
  });
});

// A moved note's old copy only goes once the copy that took its place is in the database: a restart in between
// would otherwise leave the note in neither document.
describe("the duplicate cleaner finishing a move", () => {
  const WS = "ws_1";
  const pub: DocRef = { kind: "table", workshopId: WS, tableId: "t_a" };
  const conf: DocRef = { kind: "private", workshopId: WS, tableId: "t_a" };
  const home = (confidential: boolean): EntryHome => ({ tableId: "t_a", confidential });
  let docs: Map<string, Y.Doc>;
  let storing: boolean;
  let log: string[];
  let cleaner: DuplicateCleaner;
  let note: Entry;

  beforeEach(() => {
    vi.useFakeTimers();
    docs = new Map([pub, conf].map((ref) => [docName(ref), new Y.Doc()]));
    storing = true;
    log = [];
    const db = {
      query: async () => ({ rows: [{ id: "t_a", name: "Table A", position: 0 }] }),
    } as unknown as Db;
    cleaner = new DuplicateCleaner(
      {
        db,
        liveDoc: (name) => docs.get(name) ?? null,
        snapshot: async () => null,
        write: async (ref, fn, options) => {
          const doc = docs.get(docName(ref))!;
          doc.transact(() => fn(doc), { context: options.context });
          log.push(
            `write ${ref.kind}: the old copy is ${hasEntry(docs.get(docName(pub))!, note.id) ? "there" : "gone"}`,
          );
          return true;
        },
        store: async (ref) => {
          log.push(`store ${ref.kind}`);
          return storing;
        },
        settling: () => false,
        warn: () => undefined,
      },
      { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 },
    );
    // A device marks a note confidential: the note whole in the confidential document, a leave mark in the public.
    note = normalizeEntry(
      { id: "e_1", kind: "pain", table: "t_a", text: "A note", at: "2026-01-01T00:00:00.000Z" },
      { fallbackAt: "2026-01-01T00:00:00.000Z" },
    )!;
    writeEntry(docs.get(docName(pub))!, note);
    const moved = { ...note, confidential: true };
    const entryDocs = {
      homes: [home(true), home(false)],
      doc: (h: EntryHome) => docs.get(docName(h.confidential ? conf : pub)) ?? null,
    };
    const source = moveSource(entryDocs, moved, home(false))!;
    writeMoveOut(docs.get(docName(pub))!, note.id, source, home(true));
    writeMovedEntry(docs.get(docName(conf))!, moved, source);
  });

  afterEach(() => {
    cleaner.stop();
    vi.useRealTimers();
  });

  it("stores the document the note moved to before it takes the old copy away", async () => {
    cleaner.note(WS, [note.id]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hasEntry(docs.get(docName(pub))!, note.id)).toBe(false);
    expect(hasEntry(docs.get(docName(conf))!, note.id)).toBe(true);
    const stored = log.indexOf("store private");
    const gone = log.indexOf("write table: the old copy is gone");
    expect(stored).toBeGreaterThanOrEqual(0);
    expect(gone).toBeGreaterThan(stored);
    expect(cleaner.idle).toBe(true);
  });

  it("keeps the old copy for as long as that document cannot be stored", async () => {
    storing = false;
    cleaner.note(WS, [note.id]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toContain("store private");
    expect(hasEntry(docs.get(docName(pub))!, note.id)).toBe(true);
    expect(hasEntry(docs.get(docName(conf))!, note.id)).toBe(true);
    // Once it can be, the move is finished.
    storing = true;
    cleaner.note(WS, [note.id]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hasEntry(docs.get(docName(pub))!, note.id)).toBe(false);
    expect(hasEntry(docs.get(docName(conf))!, note.id)).toBe(true);
  });
});

// Removing a table takes the notes that were moved into it, with the copies they were moved out of. It takes no
// other table's note.
describe("the duplicate cleaner when a table is removed", () => {
  const WS = "ws_1";
  let tables: string[];
  let docs: Map<string, Y.Doc>;
  let cleaner: DuplicateCleaner;
  const home = (tableId: string): EntryHome => ({ tableId, confidential: false });
  const docOf = (h: EntryHome): Y.Doc | null =>
    docs.get(docName({ kind: h.confidential ? "private" : "table", workshopId: WS, tableId: h.tableId })) ?? null;
  const note = normalizeEntry(
    { id: "e_1", kind: "pain", table: "t_a", text: "A note", at: "2026-01-01T00:00:00.000Z" },
    { fallbackAt: "2026-01-01T00:00:00.000Z" },
  )!;
  const where = (): string[] => ["t_a", "t_b", "t_c"].filter((t) => hasEntry(docOf(home(t)) ?? new Y.Doc(), note.id));

  beforeEach(() => {
    vi.useFakeTimers();
    tables = ["t_a", "t_b", "t_c"];
    docs = new Map(
      tables.flatMap((tableId) =>
        (["table", "private"] as const).map((kind) => [docName({ kind, workshopId: WS, tableId }), new Y.Doc()]),
      ),
    );
    writeEntry(docOf(home("t_a"))!, note);
    const db = {
      query: async (sql: string) => ({
        rows: /documents/.test(sql) ? [] : tables.map((id, position) => ({ id, name: id, position })),
      }),
    } as unknown as Db;
    cleaner = new DuplicateCleaner(
      {
        db,
        liveDoc: (name) => docs.get(name) ?? null,
        snapshot: async () => null,
        write: async (ref, fn, options) => {
          const doc = docs.get(docName(ref));
          doc?.transact(() => fn(doc), { context: options.context });
          return doc !== undefined;
        },
        store: async () => true,
        settling: () => false,
        warn: () => undefined,
      },
      { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 },
    );
  });
  afterEach(() => {
    cleaner.stop();
    vi.useRealTimers();
  });

  /** Two people who have not heard of each other move the note out of table A. */
  const plan = (to: string): (() => void) => {
    const own = new Y.Doc();
    Y.applyUpdate(own, Y.encodeStateAsUpdate(docOf(home("t_a"))!));
    const entryDocs = { homes: [home("t_a")], doc: () => own };
    const moved = { ...note, table: to };
    const source = moveSource(entryDocs, moved, home("t_a"))!;
    return () => {
      writeMoveOut(docOf(home("t_a"))!, note.id, source, home(to));
      writeMovedEntry(docOf(home(to))!, moved, source);
    };
  };
  const removeTable = async (tableId: string): Promise<void> => {
    const moved = movedInto(docOf(home(tableId))!, tableId);
    tables = tables.filter((t) => t !== tableId);
    for (const kind of ["table", "private"] as const) docs.delete(docName({ kind, workshopId: WS, tableId }));
    await cleaner.tableRemoved(WS, moved);
    cleaner.note(WS, [note.id]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  };

  it("takes a note that was just moved into it", async () => {
    plan("t_c")();
    await removeTable("t_c");
    expect(where()).toEqual([]);
  });

  it("leaves a note that someone else moved to another table at the same time", async () => {
    const [toB, toC] = [plan("t_b"), plan("t_c")];
    toB();
    toC();
    await removeTable("t_c");
    expect(where()).toEqual(["t_b"]);
  });

  it("leaves a note that a copy in it only says it was moved out of", async () => {
    const item = entryItem(docOf(home("t_a"))!, note.id)!;
    const from = { ...home("t_a"), item, move: [1, 1] as const, count: 1, path: [], also: [] };
    writeEntry(docOf(home("t_c"))!, { ...note, table: "t_c", text: "Forged" }, "x", { from });
    await removeTable("t_c");
    expect(where()).toEqual(["t_a"]);
  });
});
