// A workshop's bounds (docs/architecture.md, "Workshop bounds"): a device's update, a suggestion, an import, and a
// merge that would take a workshop past one of them are refused, plainly, and nothing of them is kept; the counts
// survive the workshop's documents unloading; and the workshop's own documents keep their reserve.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  docName,
  GAME_INFO,
  readEntry,
  readMeta,
  readTablesRegistry,
  removeEntry,
  updateEntryField,
  writeEntry,
  writeMetaField,
  type DocKind,
  type Entry,
  type OfflineBackup,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { noteSize, type WorkshopBounds } from "../../src/realtime/bounds.ts";
import { SERVER_WRITE_RESERVE } from "../../src/realtime/cost.ts";
import { errorCode, resetDatabase, testConfig, testPool, type Browser } from "./helpers.ts";
import { craftUpdate, inDays, LiveServer, storedDoc, testEntry, until, updateMessage, type Device } from "./live.ts";

/** Text of the notes that are refused: it never reaches a log. */
const CONTENT = "Margins fall when the depot closes";

let db: Db;
const lines: string[] = [];

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
});

afterAll(async () => {
  await db.end();
});

const name = (workshopId: string, kind: DocKind, tableId?: string) =>
  docName(tableId === undefined ? { kind, workshopId } : { kind, workshopId, tableId });

async function start(bounds: Partial<WorkshopBounds>): Promise<{ server: LiveServer; facilitator: Browser }> {
  const server = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: { bounds, logStream: { write: (line) => void lines.push(line) } },
  });
  const facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
  return { server, facilitator };
}

/** The refusal the server logged for a document's update, parsed. */
function refusalOf(doc: string): Record<string, unknown> | undefined {
  const line = lines.find((l) => l.includes("Refused a realtime update") && l.includes(doc));
  return line === undefined ? undefined : (JSON.parse(line) as Record<string, unknown>);
}

/**
 * Sends `change` to the device's document as a crafted update, as a device whose change the server refuses: the
 * server closes that document of the device with update-refused, applies none of it, and logs the bound it passed.
 */
async function expectRefused(
  server: LiveServer,
  device: Device,
  doc: string,
  change: (doc: Y.Doc) => void,
  bound: string,
) {
  const live = server.realtime.hocuspocus.documents.get(doc)!;
  const before = Y.encodeStateAsUpdate(live);
  // Hocuspocus prints the refusal (a close code and reason) when it closes the connection.
  const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    device.send(updateMessage(doc, craftUpdate(device.doc(doc), change)));
    await until(() => device.closeReasons(doc).includes("update-refused"));
    expect(JSON.stringify(printed.mock.calls)).not.toContain(CONTENT);
  } finally {
    printed.mockRestore();
  }
  expect(Buffer.from(Y.encodeStateAsUpdate(live)).equals(Buffer.from(before))).toBe(true);
  // Only that document of the device closed.
  expect(device.socketCloses).toEqual([]);
  expect(refusalOf(doc)).toMatchObject({ doc, problem: bound });
  expect(lines.join("\n")).not.toContain(CONTENT);
}

/** Writes notes from a device and waits until the server has them. */
async function write(device: Device, doc: string, entries: readonly Entry[]): Promise<void> {
  const ydoc = device.doc(doc);
  ydoc.transact(() => {
    for (const entry of entries) writeEntry(ydoc, entry);
  });
  await device.applied(doc);
}

const notes = (table: string, count: number, text = "A note about the dock", fields: Partial<Entry> = {}) =>
  Array.from({ length: count }, (_, i) => testEntry(table, `${text} ${i}`, fields));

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

const workshopCount = async () =>
  (await db.query<{ count: number }>("SELECT count(*)::int AS count FROM workshops")).rows[0]!.count;

// ---------------------------------------------------------------- notes, a table's notes, and their bytes

describe("a workshop's notes", () => {
  const bounds = { notes: 6, tableNotes: 4, noteBytes: 8_000 };
  let server: LiveServer;
  let facilitator: Browser;

  beforeAll(async () => {
    ({ server, facilitator } = await start(bounds));
  });

  afterAll(async () => {
    await server.close();
  });

  afterEach(() => {
    server.destroyDevices();
  });

  async function workshop(tables = ["Ops", "Finance"]) {
    const created = await facilitator.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: tables.map((t) => ({ name: t })),
    });
    return { id: created.id, tables: created.tables.map((t) => t.id) };
  }

  it("refuses a note past a table's bound, takes it at another table, and takes it once a note is removed", async () => {
    const w = await workshop();
    const [ops, finance] = w.tables as [string, string];
    const opsDoc = name(w.id, "table", ops);
    const financeDoc = name(w.id, "table", finance);
    const device = await server.connect(facilitator, w.id, [opsDoc, financeDoc]);
    const kept = notes(ops, 4);
    await write(device, opsDoc, kept);

    const fifth = testEntry(ops, CONTENT);
    await expectRefused(server, device, opsDoc, (doc) => writeEntry(doc, fifth), "table-notes");
    // Another table has room of its own, and the device's other document keeps syncing.
    await write(device, financeDoc, [testEntry(finance, "Quotes take three days")]);

    // A note removed frees its room.
    const again = await server.connect(facilitator, w.id, [opsDoc]);
    removeEntry(again.doc(opsDoc), kept[0]!.id);
    await again.applied(opsDoc);
    await write(again, opsDoc, [fifth]);
    const live = server.realtime.hocuspocus.documents.get(opsDoc)!;
    expect(readEntry(live, fifth.id, { tableId: ops, confidential: false })?.text).toBe(CONTENT);
    expect((await server.realtime.counts.counts(w.id)).notes).toBe(5);
  });

  it("refuses a note past a workshop's bound, confidential notes included", async () => {
    const w = await workshop();
    const [ops, finance] = w.tables as [string, string];
    const opsDoc = name(w.id, "table", ops);
    const opsPrivate = name(w.id, "private", ops);
    const financeDoc = name(w.id, "table", finance);
    const device = await server.connect(facilitator, w.id, [opsDoc, opsPrivate, financeDoc]);
    await write(device, opsDoc, notes(ops, 3));
    await write(device, opsPrivate, notes(ops, 1, "Overtime budget is frozen", { confidential: true }));
    await write(device, financeDoc, notes(finance, 2));
    expect(await server.realtime.counts.counts(w.id)).toMatchObject({ notes: 6 });

    // Finance has two notes of its four: the workshop's six are the bound it passes.
    await expectRefused(server, device, financeDoc, (doc) => writeEntry(doc, testEntry(finance, CONTENT)), "notes");
    await expectRefused(
      server,
      device,
      opsPrivate,
      (doc) => writeEntry(doc, testEntry(ops, CONTENT, { confidential: true })),
      "notes",
    );
  });

  it("refuses a longer text past the bytes a workshop's notes may take up, and takes it once others are shorter", async () => {
    const w = await workshop(["Ops"]);
    const [ops] = w.tables as [string];
    const opsDoc = name(w.id, "table", ops);
    const home = { tableId: ops, confidential: false };
    const device = await server.connect(facilitator, w.id, [opsDoc]);
    const [long, longer, short] = [
      testEntry(ops, "a".repeat(3_000)),
      testEntry(ops, "b".repeat(3_000)),
      testEntry(ops, "Short"),
    ] as [Entry, Entry, Entry];
    await write(device, opsDoc, [long, longer, short]);
    const bytes = noteSize(long) + noteSize(longer) + noteSize(short);
    expect(bytes).toBeLessThan(bounds.noteBytes);
    expect(await server.realtime.counts.counts(w.id)).toMatchObject({ notes: 3, bytes });

    const longText = `${CONTENT} ${"c".repeat(2_000)}`;
    await expectRefused(
      server,
      device,
      opsDoc,
      (doc) => updateEntryField(doc, short.id, "text", longText),
      "note-bytes",
    );
    // The document as the server holds it now: loaded, or stored once the device's connection to it closed and it
    // unloaded.
    const live = () => server.realtime.hocuspocus.documents.get(opsDoc)!;
    const held = server.realtime.hocuspocus.documents.get(opsDoc) ?? (await storedDoc(db, opsDoc))!;
    expect(readEntry(held, short.id, home)?.text).toBe("Short");

    const again = await server.connect(facilitator, w.id, [opsDoc]);
    updateEntryField(again.doc(opsDoc), long.id, "text", "Shorter now");
    await again.applied(opsDoc);
    updateEntryField(again.doc(opsDoc), short.id, "text", longText);
    await again.applied(opsDoc);
    expect(readEntry(live(), short.id, home)?.text).toBe(longText);
  });

  it("keeps a document's totals in its row, and counts the rows once the workshop's documents unload", async () => {
    const w = await workshop();
    const [ops, finance] = w.tables as [string, string];
    const opsDoc = name(w.id, "table", ops);
    const financeDoc = name(w.id, "table", finance);
    const first = await server.connect(facilitator, w.id, [opsDoc]);
    const written = notes(ops, 4);
    await write(first, opsDoc, written);
    first.destroy();
    await until(() => !server.realtime.hocuspocus.documents.has(opsDoc));
    const row = async () =>
      (
        await db.query<{ cost: number | null; notes: number | null; note_bytes: string | null }>(
          "SELECT cost, notes, note_bytes FROM documents WHERE name = $1",
          [opsDoc],
        )
      ).rows[0]!;
    const stored = await row();
    expect(stored.notes).toBe(4);
    expect(Number(stored.note_bytes)).toBe(written.reduce((sum, e) => sum + noteSize(e), 0));
    expect(stored.cost).toBeGreaterThan(0);

    // Ops is not loaded: its row counts its four notes.
    const second = await server.connect(facilitator, w.id, [financeDoc]);
    await write(second, financeDoc, notes(finance, 2));
    await expectRefused(server, second, financeDoc, (doc) => writeEntry(doc, testEntry(finance, CONTENT)), "notes");
    second.destroy();
    await until(() => !server.realtime.hocuspocus.documents.has(financeDoc));

    // A row written before rows kept their totals is counted from its state.
    await db.query("UPDATE documents SET cost = NULL, notes = NULL, note_bytes = NULL WHERE name = $1", [opsDoc]);
    lines.length = 0;
    const third = await server.connect(facilitator, w.id, [financeDoc]);
    await expectRefused(server, third, financeDoc, (doc) => writeEntry(doc, testEntry(finance, CONTENT)), "notes");
    expect((await row()).notes).toBeNull();
  });

  it("refuses a backup past a workshop's bounds as a new workshop, and imports nothing", async () => {
    const before = await workshopCount();
    const dock = { id: "t_dock", name: "Dock" };
    const sales = { id: "t_sales", name: "Sales" };
    const cases: Array<[Entry[], number, string, string | RegExp]> = [
      [
        [...notes(dock.id, 4), ...notes(sales.id, 3)],
        413,
        "too_many_notes",
        "This backup has 7 notes, and a workshop can have at most 6.",
      ],
      [
        notes(dock.id, 5),
        413,
        "table_too_large",
        'This backup has 5 notes of the table "Dock", and a table can have at most 4.',
      ],
      [
        notes(dock.id, 5, "Overtime budget is frozen", { confidential: true }),
        413,
        "table_too_large",
        'This backup has 5 confidential notes of the table "Dock", and a table can have at most 4.',
      ],
      [
        notes(dock.id, 3, "x".repeat(3_000)),
        413,
        "notes_too_large",
        /^This backup's notes take up 1\d KB, and a workshop's notes can take up at most 8 KB\.$/,
      ],
    ];
    for (const [entries, status, code, message] of cases) {
      const res = await post(facilitator, "/api/workshops/import", backupFile([dock, sales], entries));
      expect(res.statusCode, code).toBe(status);
      expect(errorCode(res)).toBe(code);
      expect(res.json().error.message).toMatch(message);
    }
    expect(await workshopCount()).toBe(before);
  });

  it("refuses to merge a backup past a workshop's bounds, and adds nothing", async () => {
    const w = await workshop();
    const [ops, finance] = w.tables as [string, string];
    const tables = [
      { id: ops, name: "Ops" },
      { id: finance, name: "Finance" },
    ];
    const device = await server.connect(facilitator, w.id, [name(w.id, "table", ops), name(w.id, "table", finance)]);
    await write(device, name(w.id, "table", ops), notes(ops, 3));
    await write(device, name(w.id, "table", finance), notes(finance, 2));
    const merge = (entries: Entry[]) => post(facilitator, `/api/workshops/${w.id}/import`, backupFile(tables, entries));

    const cases: Array<[Entry[], number, string, string | RegExp]> = [
      [
        notes(ops, 2, CONTENT),
        413,
        "table_too_large",
        'A table can have at most 4 notes. This backup would add 2 to the 3 of the table "Ops".',
      ],
      [
        [testEntry(ops, CONTENT), testEntry(finance, CONTENT)],
        409,
        "too_many_notes",
        "A workshop can have at most 6 notes. This backup would add 2 to the 5 it has.",
      ],
      [
        [testEntry(finance, `${CONTENT} ${"x".repeat(3_900)}`, { how: "y".repeat(4_000) })],
        409,
        "notes_too_large",
        /^A workshop's notes can take up at most 8 KB\. This backup's would add 8 KB to the 2 KB they take up now\.$/,
      ],
    ];
    for (const [entries, status, code, message] of cases) {
      const res = await merge(entries);
      expect(res.statusCode, code).toBe(status);
      expect(errorCode(res)).toBe(code);
      expect(res.json().error.message).toMatch(message);
    }
    const exported = (await facilitator.get(`/api/workshops/${w.id}/export.json`)).json() as OfflineBackup;
    expect(exported.workshop.entries).toHaveLength(5);
    expect(JSON.stringify(exported)).not.toContain(CONTENT);
    expect(lines.join("\n")).not.toContain(CONTENT);
  });
});

// ---------------------------------------------------------------- what a workshop's documents cost

describe("a workshop's cost", () => {
  // Room for about a hundred short notes at the tables, the reserve for the workshop's own documents, and of the
  // tables' room, what suggestions leave to the notes.
  const bounds = {
    notes: 100_000,
    tableNotes: 100_000,
    noteBytes: 1e12,
    cost: 60_000,
    reserve: 20_000,
    notesRoom: 15_000,
  };
  let server: LiveServer;
  let facilitator: Browser;

  beforeAll(async () => {
    ({ server, facilitator } = await start(bounds));
  });

  afterAll(async () => {
    await server.close();
  });

  it("refuses what passes it, and the workshop's own documents keep the reserve", async () => {
    const created = await facilitator.createWorkshop({
      client: "Full House",
      date: inDays(5),
      tables: [{ name: "Ops" }],
    });
    const ops = created.tables[0]!.id;
    const opsDoc = name(created.id, "table", ops);
    const meta = name(created.id, "meta");
    const registry = name(created.id, "tables");
    const device = await server.connect(facilitator, created.id, [opsDoc, meta, registry]);
    const room = async () => bounds.cost - bounds.reserve - (await server.realtime.counts.counts(created.id)).cost;
    // The tables' room, used up a few notes at a time.
    while ((await room()) > 5_000) await write(device, opsDoc, notes(ops, 5));
    const held = (await server.realtime.counts.counts(created.id)).notes;

    await expectRefused(
      server,
      device,
      opsDoc,
      (doc) => notes(ops, 20, CONTENT).forEach((e) => writeEntry(doc, e)),
      "workshop-cost",
    );
    expect((await server.realtime.counts.counts(created.id)).notes).toBe(held);

    // The control room and table changes use the reserve.
    writeMetaField(device.doc(meta), "client", "Full House Logistics");
    await device.applied(meta);
    expect(readMeta(server.realtime.hocuspocus.documents.get(meta)!).client).toBe("Full House Logistics");
    const added = await facilitator.post(`/api/workshops/${created.id}/tables`, { name: "Finance" });
    expect(added.statusCode).toBe(201);
    await until(() => readTablesRegistry(device.doc(registry)).some((t) => t.name === "Finance"));
    expect(lines.join("\n")).not.toContain("Realtime hook failed");

    // A suggestion needs room at its table for whatever it may bring, a merge for its notes: both are refused.
    const participant = server.browser();
    await participant.join((await facilitator.createCode(created.id, { kind: "room" })).code, "Pat", ops);
    const suggested = await participant.post(`/api/workshops/${created.id}/suggestions`, {
      tableId: ops,
      kind: "parked",
      text: CONTENT,
    });
    expect(suggested.statusCode).toBe(409);
    expect(suggested.json().error).toEqual({
      code: "workshop_full",
      message: "This workshop can't take more questions or ideas: it holds as much as one workshop can.",
    });
    const merged = await post(
      facilitator,
      `/api/workshops/${created.id}/import`,
      backupFile([{ id: ops, name: "Ops" }], notes(ops, 20, CONTENT)),
    );
    expect(merged.statusCode).toBe(409);
    expect(merged.json().error).toEqual({
      code: "workshop_full",
      message:
        "This workshop holds as much as one workshop can, so nothing was added. Add the backup to a new workshop instead.",
    });
    expect((await server.realtime.counts.counts(created.id)).notes).toBe(held);

    // Deleting a table gives its room back.
    const finance = (await facilitator.get(`/api/workshops/${created.id}`)).json().workshop.tables[1].id as string;
    expect((await facilitator.delete(`/api/workshops/${created.id}/tables/${ops}`)).statusCode).toBe(204);
    const financeDoc = name(created.id, "table", finance);
    const after = await server.connect(facilitator, created.id, [financeDoc]);
    await write(after, financeDoc, notes(finance, 20));
    expect(await room()).toBeGreaterThan(5_000);
    expect(lines.join("\n")).not.toContain(CONTENT);
  });

  it("stops suggestions short of the tables' room, and the notes go on", async () => {
    const created = await facilitator.createWorkshop({
      client: "Busy Room",
      date: inDays(5),
      tables: [{ name: "Ops" }],
    });
    const ops = created.tables[0]!.id;
    const opsDoc = name(created.id, "table", ops);
    const device = await server.connect(facilitator, created.id, [opsDoc]);
    const counted = () => server.realtime.counts.counts(created.id);
    const room = async () => bounds.cost - bounds.reserve - (await counted()).cost;
    const participant = server.browser();
    await participant.join((await facilitator.createCode(created.id, { kind: "room" })).code, "Pat", ops);
    const suggest = () =>
      participant.post(`/api/workshops/${created.id}/suggestions`, { tableId: ops, kind: "parked", text: CONTENT });
    expect((await suggest()).statusCode).toBe(201);

    // A suggestion needs its room at its table and leaves the notes theirs: past that, it is refused.
    while ((await room()) >= SERVER_WRITE_RESERVE + bounds.notesRoom) await write(device, opsDoc, notes(ops, 5));
    const refused = await suggest();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({ code: "workshop_full" });

    // The scribes' notes take the room suggestions left them.
    const before = (await counted()).notes;
    await write(device, opsDoc, notes(ops, 5));
    expect((await counted()).notes).toBe(before + 5);
    expect(await room()).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(CONTENT);
  });

  it("refuses a backup whose documents would cost more than a workshop's tables may, and imports nothing", async () => {
    const before = await workshopCount();
    const res = await post(
      facilitator,
      "/api/workshops/import",
      backupFile([{ id: "t_dock", name: "Dock" }], notes("t_dock", 150)),
    );
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toEqual({
      code: "workshop_too_large",
      message: "This backup holds more than one workshop can hold on this server, so nothing was imported.",
    });
    expect(await workshopCount()).toBe(before);
  });
});
