// Server-side writes and reads against the documents' cost budgets (docs/security.md, "Realtime cost and message
// budgets"): backups, suggestions, and the tables registry never take a document over its budget, and a document
// already over it answers a plain error.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  docName,
  GAME_INFO,
  newId,
  upsertRegistryTable,
  writeEntry,
  writeSuggestion,
  type DocRef,
  type Entry,
  type OfflineBackup,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { CostTracker, DOC_COST_BUDGET, SERVER_WRITE_RESERVE } from "../../src/realtime/cost.ts";
import { errorCode, resetDatabase, startServer, testConfig, testPool, type Browser } from "./helpers.ts";
import { inDays, LiveServer, storedState, testEntry } from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
const lines: string[] = [];

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: {
      logStream: { write: (line) => void lines.push(line) },
      // Bounds no test here reaches: within a workshop's bounds every backup fits its documents' budgets
      // (workshop-bounds.test.ts), so only the budgets refuse here.
      bounds: { notes: 1_000_000, tableNotes: 1_000_000, noteBytes: 1e12, cost: 1e12 },
    },
  });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

const costOf = (state: Uint8Array) => CostTracker.fromState(state, Infinity).cost;

/** Notes for one table, `count` of them, each with a short text. */
const notes = (table: string, count: number, prefix: string): Entry[] =>
  Array.from({ length: count }, (_, i) => testEntry(table, `${prefix} note number ${i} about the depot`));

/** How many such notes fill a table document to `share` of its budget, measured on a sample. */
function notesFor(share: number): number {
  const doc = new Y.Doc();
  for (const e of notes("t_sample", 400, "Sample")) writeEntry(doc, e);
  const each = costOf(Y.encodeStateAsUpdate(doc)) / 400;
  doc.destroy();
  return Math.ceil((share * DOC_COST_BUDGET) / each);
}

function backupFile(tables: Array<{ id: string; name: string }>, entries: Entry[]): OfflineBackup {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { ...GAME_INFO },
    exportedAt: new Date().toISOString(),
    workshop: {
      id: "ws_offline",
      client: "Harbor Foods",
      date: inDays(20),
      session: "use-cases",
      challenge: { front: [] },
      tables: tables.map((t) => ({ id: t.id, name: t.name, players: [], useCase: [] })),
      entries,
      spotlight: null,
      ui: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

const post = (browser: Browser, url: string, body: unknown) =>
  browser.request("POST", url, body as Record<string, unknown>);

/** Stores a document's state directly, as if written before the bounds existed. */
async function storeState(ref: DocRef, state: Uint8Array): Promise<void> {
  await db.query(
    `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET state = EXCLUDED.state`,
    [docName(ref), ref.workshopId, state],
  );
}

/** Whether a document's stored state is still exactly `state` (compared as bytes, to keep failures short). */
async function unchanged(ref: DocRef, state: Uint8Array): Promise<boolean> {
  const stored = await storedState(db, docName(ref));
  return stored !== null && Buffer.from(stored).equals(Buffer.from(state));
}

/** A document state costing `target` or a little more (one item's worth), built from `add` called with 0, 1, 2, ... */
function stateCosting(target: number, add: (doc: Y.Doc, i: number) => void): Uint8Array {
  const doc = new Y.Doc();
  try {
    let i = 0;
    const start = costOf(Y.encodeStateAsUpdate(doc));
    for (; i < 100; i += 1) add(doc, i);
    let state = Y.encodeStateAsUpdate(doc);
    let cost = costOf(state);
    const each = (cost - start) / 100;
    while (cost < target) {
      // Most of the way each time, then one item at a time.
      const step = Math.max(1, Math.floor(((target - cost) / each) * 0.9));
      for (let j = 0; j < step; j += 1) add(doc, i++);
      state = Y.encodeStateAsUpdate(doc);
      cost = costOf(state);
    }
    return state;
  } finally {
    doc.destroy();
  }
}

/** A suggestion, as the suggestions route writes one. */
const suggestion = (i: number) => ({
  id: newId("sg"),
  kind: "parked" as const,
  text: `Parked idea ${i}`,
  name: "Pat",
  at: new Date().toISOString(),
  status: "new" as const,
  entryId: null,
  decidedBy: "",
  decidedAt: "",
});

describe("a backup", () => {
  it("imported with more for one table than its document allows is refused, naming the table", async () => {
    const ops = newId("t");
    const count = notesFor(1.05);
    const body = backupFile(
      [
        { id: ops, name: "Ops" },
        { id: newId("t"), name: "Finance" },
      ],
      notes(ops, count, "Imported"),
    );
    expect(JSON.stringify(body).length).toBeLessThan(10 * 1024 * 1024);
    const before = (await db.query("SELECT count(*)::int AS n FROM workshops")).rows[0].n;

    const res = await post(facilitator, "/api/workshops/import", body);
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({
      error: {
        code: "table_too_large",
        message: 'The backup holds more for the table "Ops" than one table can hold, so nothing was imported.',
      },
    });
    expect((await db.query("SELECT count(*)::int AS n FROM workshops")).rows[0].n).toBe(before);
  });

  it("merged into a workshop is refused before anything is written when a table would go over", async () => {
    const ops = newId("t");
    const half = notesFor(0.55);
    const imported = await post(
      facilitator,
      "/api/workshops/import",
      backupFile([{ id: ops, name: "Ops" }], notes(ops, half, "First")),
    );
    expect(imported.statusCode).toBe(201);
    const workshopId = imported.json().workshop.id as string;
    const table: DocRef = { kind: "table", workshopId, tableId: ops };
    const stateBefore = await storedState(db, docName(table));
    expect(costOf(stateBefore!)).toBeLessThan(DOC_COST_BUDGET);

    // The same table again, with as many new notes, and a new table besides.
    const extra = newId("t");
    const res = await post(
      facilitator,
      `/api/workshops/${workshopId}/import`,
      backupFile(
        [
          { id: ops, name: "Ops" },
          { id: extra, name: "Extra" },
        ],
        [...notes(ops, half, "Second"), ...notes(extra, 3, "Extra")],
      ),
    );
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toEqual({
      code: "table_too_large",
      message: 'The backup holds more for the table "Ops" than one table can hold, so nothing was added.',
    });
    expect(await unchanged(table, stateBefore!)).toBe(true);
    const tables = await db.query("SELECT id FROM workshop_tables WHERE workshop_id = $1", [workshopId]);
    expect(tables.rows.map((r) => r.id)).toEqual([ops]);

    // A smaller merge still fits.
    const fits = await post(
      facilitator,
      `/api/workshops/${workshopId}/import`,
      backupFile([{ id: ops, name: "Ops" }], notes(ops, 20, "Third")),
    );
    expect(fits.statusCode).toBe(200);
    expect(fits.json().added).toEqual({ tables: 0, entries: 20 });
  });

  it("lets the server get on with other work between the documents it counts, on import and on merge", async () => {
    // A backup of many tables, each within its budget, would otherwise hold every room on the server while all of
    // its documents are built and counted: about 2 seconds for 10 MiB of short notes over 50 tables.
    const tables = Array.from({ length: 8 }, (_, i) => ({ id: newId("t"), name: `Table ${i + 1}` }));
    const file = (prefix: string) => backupFile(tables, [...tables.flatMap((t) => notes(t.id, 10, prefix))]);
    // Counts the turns of the event loop, and which turn each of the backup's counts ran in.
    let turns = 0;
    let spinning = true;
    const spin = () => {
      turns += 1;
      if (spinning) setImmediate(spin);
    };
    const counted: number[] = [];
    const fromState = CostTracker.fromState.bind(CostTracker);
    const spy = vi.spyOn(CostTracker, "fromState").mockImplementation((state, limit) => {
      if (limit === DOC_COST_BUDGET - SERVER_WRITE_RESERVE) counted.push(turns);
      return fromState(state, limit);
    });
    setImmediate(spin);
    try {
      const imported = await post(facilitator, "/api/workshops/import", file("Imported"));
      expect(imported.statusCode).toBe(201);
      expect(counted.length).toBeGreaterThan(tables.length);
      expect(new Set(counted).size).toBe(counted.length);

      counted.length = 0;
      const merged = await post(facilitator, `/api/workshops/${imported.json().workshop.id}/import`, file("Merged"));
      expect(merged.statusCode).toBe(200);
      expect(merged.json().added).toEqual({ tables: 0, entries: 80 });
      expect(counted.length).toBe(tables.length);
      expect(new Set(counted).size).toBe(counted.length);
    } finally {
      spinning = false;
      spy.mockRestore();
    }
  });
});

describe("suggestions", () => {
  it("never take a table's private document over its budget", async () => {
    const workshop = await facilitator.createWorkshop({
      client: "Full House",
      date: inDays(5),
      tables: [{ name: "Ops" }],
    });
    const tableId = workshop.tables[0]!.id;
    const ref: DocRef = { kind: "private", workshopId: workshop.id, tableId };
    // Within the budget, but with less room left than a suggestion needs.
    const state = stateCosting(DOC_COST_BUDGET - SERVER_WRITE_RESERVE / 2, (doc, i) =>
      writeSuggestion(doc, suggestion(i)),
    );
    expect(costOf(state)).toBeLessThanOrEqual(DOC_COST_BUDGET);
    await storeState(ref, state);

    const participant = server.browser();
    await participant.join((await facilitator.createCode(workshop.id, { kind: "room" })).code, "Pat", tableId);
    const res = await post(participant, `/api/workshops/${workshop.id}/suggestions`, {
      tableId,
      kind: "parked",
      text: "One more idea",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "document_full",
      message: "This table can't take more questions or ideas: it holds as much as one table can.",
    });
    expect(await unchanged(ref, state)).toBe(true);
  });

  it("are refused the same way without the realtime server", async () => {
    const apiOnly = await startServer(db);
    try {
      const workshop = await facilitator.createWorkshop({
        client: "Full House",
        date: inDays(5),
        tables: [{ name: "Ops" }],
      });
      const tableId = workshop.tables[0]!.id;
      const ref: DocRef = { kind: "private", workshopId: workshop.id, tableId };
      const state = stateCosting(DOC_COST_BUDGET - SERVER_WRITE_RESERVE / 2, (doc, i) =>
        writeSuggestion(doc, suggestion(i)),
      );
      await storeState(ref, state);
      const participant = apiOnly.browser();
      await participant.join((await facilitator.createCode(workshop.id, { kind: "room" })).code, "Pat", tableId);
      const res = await post(participant, `/api/workshops/${workshop.id}/suggestions`, {
        tableId,
        kind: "parked",
        text: "One more idea",
      });
      expect(res.statusCode).toBe(409);
      expect(errorCode(res)).toBe("document_full");
      expect(await unchanged(ref, state)).toBe(true);
    } finally {
      await apiOnly.close();
    }
  });
});

describe("the tables registry", () => {
  it("is not changed when it has no room left, and the table change still happens", async () => {
    const workshop = await facilitator.createWorkshop({
      client: "Many Moves",
      date: inDays(5),
      tables: [{ name: "Ops" }],
    });
    const tableId = workshop.tables[0]!.id;
    const ref: DocRef = { kind: "tables", workshopId: workshop.id };
    const state = stateCosting(DOC_COST_BUDGET - SERVER_WRITE_RESERVE / 2, (doc, i) =>
      upsertRegistryTable(doc, { id: i === 0 ? tableId : `t_gone${i}`, name: `Table ${i}`, position: i }),
    );
    await storeState(ref, state);
    lines.length = 0;

    const res = await facilitator.patch(`/api/workshops/${workshop.id}/tables/${tableId}`, { name: "Operations" });
    expect(res.statusCode).toBe(200);
    expect(await unchanged(ref, state)).toBe(true);
    const failure = lines.find((line) => line.includes("Realtime hook failed"));
    expect(failure).toBeDefined();
    expect(failure).not.toContain("Operations");
  });
});

describe("a document already over its budget", () => {
  it("answers a plain error to an export, a merge, and a suggestion, naming the table", async () => {
    const workshop = await facilitator.createWorkshop({
      client: "Old Data",
      date: inDays(5),
      tables: [{ name: "Ops" }, { name: "Finance" }],
    });
    const ops = workshop.tables[0]!.id;
    const over = stateCosting(DOC_COST_BUDGET * 1.02, (doc, i) => writeSuggestion(doc, suggestion(i)));
    await storeState({ kind: "private", workshopId: workshop.id, tableId: ops }, over);
    lines.length = 0;

    const message =
      `The table "Ops" holds more than the server can open at once, so this workshop can't be read in full. ` +
      "An administrator can recover it.";
    const exported = await facilitator.get(`/api/workshops/${workshop.id}/export.json`);
    expect(exported.statusCode).toBe(409);
    expect(exported.json().error).toEqual({ code: "document_too_large", message });

    const merged = await post(facilitator, `/api/workshops/${workshop.id}/import`, backupFile([], []));
    expect(merged.statusCode).toBe(409);
    expect(merged.json().error).toEqual({ code: "document_too_large", message });

    const participant = server.browser();
    await participant.join((await facilitator.createCode(workshop.id, { kind: "room" })).code, "Pat", ops);
    const suggested = await post(participant, `/api/workshops/${workshop.id}/suggestions`, {
      tableId: ops,
      kind: "parked",
      text: "Anyone there?",
    });
    expect(suggested.statusCode).toBe(409);
    expect(errorCode(suggested)).toBe("document_too_large");

    expect(lines.some((line) => line.includes("Request failed"))).toBe(false);
  });
});
