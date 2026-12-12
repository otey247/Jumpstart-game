// Offline companion backups: a new workshop from one, one merged into a workshop, and one of what the caller can read.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import {
  BACKUP_FORMAT,
  BACKUP_MESSAGES,
  BACKUP_VERSION,
  docName,
  GAME_INFO,
  hasEntry,
  readEntries,
  readTableDoc,
  writeEntry,
  type DocKind,
  type Entry,
  type OfflineBackup,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_WORKSHOP_BOUNDS } from "../../src/realtime/bounds.ts";
import {
  auditRows,
  errorCode,
  resetDatabase,
  testConfig,
  testPool,
  type Browser,
  type WorkshopJson,
} from "./helpers.ts";
import { inDays, LiveServer, storedDoc, testEntry, until } from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let lines: string[];

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  lines = [];
  server = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: { logStream: { write: (line) => void lines.push(line) } },
  });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

afterEach(() => {
  server.destroyDevices();
});

const name = (workshopId: string, kind: DocKind, tableId?: string) =>
  docName(tableId === undefined ? { kind, workshopId } : { kind, workshopId, tableId });

interface OfflineTableInput {
  id: string;
  name: string;
  players?: string[];
}

/** A companion backup file. */
function backupFile(tables: OfflineTableInput[], entries: Entry[], client = "Harbor Foods"): OfflineBackup {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { ...GAME_INFO },
    exportedAt: new Date().toISOString(),
    workshop: {
      id: "ws_offline",
      client,
      date: inDays(20),
      session: "use-cases",
      challenge: { front: [] },
      tables: tables.map((t) => ({ id: t.id, name: t.name, players: t.players ?? [], useCase: [] })),
      entries,
      spotlight: null,
      ui: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

const importBackup = (browser: Browser, body: unknown) =>
  browser.request("POST", "/api/workshops/import", body as Record<string, unknown>);

const exportOf = async (browser: Browser, workshopId: string) => {
  const res = await browser.get(`/api/workshops/${workshopId}/export.json`);
  expect(res.statusCode).toBe(200);
  return res.json() as OfflineBackup;
};

const texts = (entries: readonly Entry[]) => entries.map((e) => e.text).sort();

describe("importing a backup as a new workshop", () => {
  it("creates the workshop, its tables, and its notes, with the importer as facilitator", async () => {
    const notes = [
      testEntry("t_dock", "Trucks wait two hours at the dock", { who: "Dana" }),
      testEntry("t_dock", "Overtime budget is frozen", { confidential: true }),
      testEntry("t_sales", "Quotes take three days"),
      testEntry("t_gone", "Belongs to a table the file lost"),
    ];
    const res = await importBackup(
      facilitator,
      backupFile(
        [
          { id: "t_dock", name: "Dock", players: ["Dana", "Lee"] },
          { id: "t_sales", name: "Sales" },
        ],
        notes,
      ),
    );
    expect(res.statusCode).toBe(201);
    const { workshop } = res.json() as { workshop: WorkshopJson & { session: string } };
    expect(workshop).toMatchObject({
      title: "Harbor Foods",
      date: inDays(20),
      session: "use-cases",
      role: "facilitator",
    });
    expect(workshop.tables.map((t) => [t.id, t.name, t.position])).toEqual([
      ["t_dock", "Dock", 0],
      ["t_sales", "Sales", 1],
    ]);

    const device = await server.connect(facilitator, workshop.id, [
      name(workshop.id, "table", "t_dock"),
      name(workshop.id, "private", "t_dock"),
    ]);
    expect(readTableDoc(device.doc(name(workshop.id, "table", "t_dock"))).players).toEqual(["Dana", "Lee"]);
    expect(
      texts(readEntries(device.doc(name(workshop.id, "private", "t_dock")), { tableId: "t_dock", confidential: true })),
    ).toEqual(["Overtime budget is frozen"]);
    // A note whose table is not in the file goes to the first table.
    expect(
      texts(readEntries(device.doc(name(workshop.id, "table", "t_dock")), { tableId: "t_dock", confidential: false })),
    ).toEqual(["Belongs to a table the file lost", "Trucks wait two hours at the dock"]);
    expect(texts((await exportOf(facilitator, workshop.id)).workshop.entries)).toEqual(texts(notes));

    const audit = await auditRows(db, workshop.id);
    expect(audit.map((r) => [r.action, r.detail])).toEqual([
      ["workshop.imported", { tables: 2, entries: 4 }],
      ["workshop.exported", { tables: 2, entries: 4 }],
    ]);
    expect(lines.join("\n")).not.toContain("Overtime");
  });

  it("refuses a file that is not a backup, with the companion's message", async () => {
    const cases: Array<[unknown, string]> = [
      [{ hello: "world" }, BACKUP_MESSAGES.notBackup],
      ["not json at all", BACKUP_MESSAGES.notJson],
      [{ ...backupFile([{ id: "t_a", name: "A" }], []), version: BACKUP_VERSION + 1 }, BACKUP_MESSAGES.newer],
    ];
    for (const [body, message] of cases) {
      const res = await importBackup(facilitator, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({ code: "invalid_backup", message });
    }
    const guest = server.browser();
    expect((await importBackup(guest, backupFile([{ id: "t_a", name: "A" }], []))).statusCode).toBe(401);
  });

  it("refuses a backup past the format's limits with what a workshop here can hold", async () => {
    // 201 tables is past what any backup holds (BACKUP_LIMITS); the companion's message would give those limits.
    const tables = Array.from({ length: 201 }, (_, i) => ({ id: `t_${i}`, name: `Table ${i + 1}` }));
    const res = await importBackup(facilitator, backupFile(tables, []));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "invalid_backup",
      message: "That backup is too large to import. A workshop can have up to 50 tables and 15,000 notes.",
    });
  });

  it("leaves nothing behind when the import fails partway", async () => {
    const client = "Atomic Imports Ltd";
    const imports = async () =>
      (await db.query("SELECT 1 FROM audit_events WHERE action = 'workshop.imported'")).rowCount;
    const importsBefore = await imports();
    await db.query(`
      CREATE FUNCTION fail_import() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM workshops w WHERE w.id = NEW.workshop_id AND w.title = '${client}') THEN
          RAISE EXCEPTION 'import blocked by the test';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_import BEFORE INSERT ON documents FOR EACH ROW EXECUTE FUNCTION fail_import();
    `);
    try {
      const res = await importBackup(
        facilitator,
        backupFile([{ id: "t_one", name: "One" }], [testEntry("t_one", "Never stored anywhere")], client),
      );
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain("Never stored");
    } finally {
      await db.query("DROP TRIGGER fail_import ON documents; DROP FUNCTION fail_import();");
    }
    const { rows } = await db.query("SELECT id FROM workshops WHERE title = $1", [client]);
    expect(rows).toEqual([]);
    const tables = await db.query("SELECT 1 FROM workshop_tables WHERE id = 't_one'");
    expect(tables.rowCount).toBe(0);
    expect(await imports()).toBe(importsBefore);
    expect(lines.join("\n")).not.toContain("Never stored");
  });
});

describe("merging a backup into a workshop", () => {
  let workshop: WorkshopJson;
  let ops: string;
  let finance: string;

  beforeEach(async () => {
    workshop = await facilitator.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: [{ name: "Ops" }, { name: "Finance" }],
    });
    [ops, finance] = workshop.tables.map((t) => t.id) as [string, string];
  });

  const merge = (browser: Browser, body: unknown) =>
    browser.request("POST", `/api/workshops/${workshop.id}/import`, body as Record<string, unknown>);

  it("adds new tables and notes, matches tables by id or name, and adds nothing the second time", async () => {
    const existing = testEntry(ops, "Already in the workshop");
    const device = await server.connect(facilitator, workshop.id, [
      name(workshop.id, "table", ops),
      name(workshop.id, "tables"),
    ]);
    writeEntry(device.doc(name(workshop.id, "table", ops)), existing);
    await device.applied(name(workshop.id, "table", ops));

    const file = backupFile(
      [
        { id: "t_offline_ops", name: "OPS" },
        { id: finance, name: "Renamed offline" },
        { id: "t_legal", name: "Legal", players: ["Lou"] },
      ],
      [
        existing,
        testEntry("t_offline_ops", "Lands on Ops by name"),
        testEntry(finance, "Lands on Finance by id"),
        testEntry("t_legal", "Lands on the new table"),
        testEntry("t_legal", "Confidential on the new table", { confidential: true }),
      ],
    );
    const res = await merge(facilitator, file);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ added: { tables: 1, entries: 4 }, skipped: 1 });

    const tables = (await facilitator.get(`/api/workshops/${workshop.id}`)).json().workshop.tables;
    expect(tables.map((t: { id: string; name: string }) => [t.id, t.name])).toEqual([
      [ops, "Ops"],
      [finance, "Finance"],
      ["t_legal", "Legal"],
    ]);
    await until(() => hasEntry(device.doc(name(workshop.id, "table", ops)), file.workshop.entries[1]!.id));
    const exported = await exportOf(facilitator, workshop.id);
    expect(exported.workshop.entries.map((e) => [e.text, e.table, e.confidential]).sort()).toEqual(
      [
        ["Already in the workshop", ops, false],
        ["Lands on Ops by name", ops, false],
        ["Lands on Finance by id", finance, false],
        ["Lands on the new table", "t_legal", false],
        ["Confidential on the new table", "t_legal", true],
      ].sort(),
    );
    expect(exported.workshop.tables.find((t) => t.id === "t_legal")!.players).toEqual(["Lou"]);
    const legalPrivate = await storedDoc(db, name(workshop.id, "private", "t_legal"));
    expect(legalPrivate && texts(readEntries(legalPrivate, { tableId: "t_legal", confidential: true }))).toEqual([
      "Confidential on the new table",
    ]);

    const again = await merge(facilitator, file);
    expect(again.json()).toEqual({ added: { tables: 0, entries: 0 }, skipped: 5 });
    expect((await exportOf(facilitator, workshop.id)).workshop.entries).toHaveLength(5);

    const audit = (await auditRows(db, workshop.id)).filter((r) => r.action === "workshop.imported");
    expect(audit.map((r) => r.detail)).toEqual([
      { merge: true, tables: 1, entries: 4, skipped: 1 },
      { merge: true, tables: 0, entries: 0, skipped: 5 },
    ]);
  });

  it("adds a backup once when it is sent twice at the same time", async () => {
    const file = backupFile([{ id: "t_twice", name: "Twice" }], [testEntry("t_twice", "Only once")]);
    // From two of the facilitator's devices: one device sends one backup at a time (backup-work.test.ts).
    const otherDevice = server.browser();
    await otherDevice.signIn("fac@example.com", "Fran Facilitator");
    const results = await Promise.all([merge(facilitator, file), merge(otherDevice, file)]);
    expect(results.map((r) => r.json()).sort((a, b) => b.added.tables - a.added.tables)).toEqual([
      { added: { tables: 1, entries: 1 }, skipped: 0 },
      { added: { tables: 0, entries: 0 }, skipped: 1 },
    ]);
    expect((await exportOf(facilitator, workshop.id)).workshop.entries).toHaveLength(1);
  });

  it("is for facilitators of an active workshop", async () => {
    const file = backupFile([{ id: "t_x", name: "X" }], []);
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: ops });
    const scribe = server.browser();
    await scribe.join(code.code, "Sam Scribe");
    expect((await merge(scribe, file)).statusCode).toBe(403);

    await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    const archived = await merge(facilitator, file);
    expect(archived.statusCode).toBe(409);
    expect(errorCode(archived)).toBe("workshop_archived");
    expect(errorCode(await merge(facilitator, { nope: true }))).toBe("workshop_archived");
  });

  it("counts only the notes it stored, when a table is deleted during the merge", async () => {
    const file = backupFile(
      [
        { id: ops, name: "Ops" },
        { id: finance, name: "Finance" },
      ],
      [testEntry(ops, "Kept on Ops"), testEntry(finance, "Lost with Finance"), testEntry(ops, "Also on Ops")],
    );
    const documents = server.realtime.documents;
    const write = documents.write;
    // The Finance table goes away between the plan and the write of its document.
    documents.write = async (ref, fn, context) => {
      if (ref.kind === "table" && ref.tableId === finance) {
        await db.query("DELETE FROM workshop_tables WHERE workshop_id = $1 AND id = $2", [workshop.id, finance]);
      }
      return write(ref, fn, context);
    };
    try {
      const res = await merge(facilitator, file);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ added: { tables: 0, entries: 2 }, skipped: 0 });
    } finally {
      documents.write = write;
    }
    const audit = (await auditRows(db, workshop.id)).filter((r) => r.action === "workshop.imported");
    expect(audit.map((r) => r.detail)).toEqual([{ merge: true, tables: 0, entries: 2, skipped: 0 }]);
    expect(texts((await exportOf(facilitator, workshop.id)).workshop.entries)).toEqual(["Also on Ops", "Kept on Ops"]);
  });

  it("keeps every note devices write to a table while a merge adds to it", async () => {
    const docs = { open: name(workshop.id, "table", ops), closed: name(workshop.id, "private", ops) };
    const devices = await Promise.all(
      [0, 1, 2].map(() => server.connect(facilitator, workshop.id, [docs.open, docs.closed])),
    );
    const file = backupFile(
      [{ id: ops, name: "Ops" }],
      Array.from({ length: 200 }, (_, i) => testEntry(ops, `Merged ${i}`, { confidential: i % 4 === 0 })),
    );
    // Three devices write a note each every few milliseconds, before, during, and after the merge.
    const written: Entry[] = [];
    let merged: ReturnType<typeof merge> | null = null;
    for (let round = 0; round < 30; round += 1) {
      if (round === 5) merged = merge(facilitator, file);
      devices.forEach((device, d) => {
        const entry = testEntry(ops, `Device ${d}, note ${round}`, { confidential: round % 5 === 0 });
        writeEntry(device.doc(entry.confidential ? docs.closed : docs.open), entry);
        written.push(entry);
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await merged!;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ added: { tables: 0, entries: 200 }, skipped: 0 });
    for (const device of devices) for (const doc of Object.values(docs)) await device.applied(doc);

    const all = [...written, ...file.workshop.entries];
    const missing = (doc: Y.Doc | null, confidential: boolean) =>
      all.filter((e) => e.confidential === confidential && !(doc && hasEntry(doc, e.id))).length;
    for (const device of devices) {
      await until(() => missing(device.doc(docs.open), false) === 0 && missing(device.doc(docs.closed), true) === 0);
    }
    await until(async () => {
      const [open, closed] = [await storedDoc(db, docs.open), await storedDoc(db, docs.closed)];
      try {
        return missing(open, false) === 0 && missing(closed, true) === 0;
      } finally {
        open?.destroy();
        closed?.destroy();
      }
    });
    expect(texts((await exportOf(facilitator, workshop.id)).workshop.entries)).toEqual(texts(all));
  });

  it("refuses a merge that would leave the workshop with more notes than a workshop can have", async () => {
    expect(
      (await merge(facilitator, backupFile([{ id: ops, name: "Ops" }], [testEntry(ops, "Already here")]))).json(),
    ).toEqual({ added: { tables: 0, entries: 1 }, skipped: 0 });
    // As many notes as a workshop can have, as small as a file can carry them, over eight new tables so that no
    // table comes near its own bound; half of them confidential.
    const tables = Array.from({ length: 8 }, (_, i) => ({ id: `t_full_${i}`, name: `Full ${i + 1}` }));
    const notes = Array.from(
      { length: DEFAULT_WORKSHOP_BOUNDS.notes },
      (_, i) =>
        ({
          id: `n${i}`,
          table: tables[i % tables.length]!.id,
          text: "x",
          confidential: Math.floor(i / tables.length) % 2 === 1,
        }) as unknown as Entry,
    );
    const res = await merge(facilitator, backupFile(tables, notes));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "too_many_notes",
      message: "A workshop can have at most 15,000 notes. This backup would add 15,000 to the 1 it has.",
    });
    const exported = await exportOf(facilitator, workshop.id);
    expect(texts(exported.workshop.entries)).toEqual(["Already here"]);
    expect(exported.workshop.tables.map((t) => t.id)).toEqual([ops, finance]);
  });
});

describe("exporting a backup", () => {
  let workshop: WorkshopJson;
  let ops: string;
  let finance: string;
  let scribe: Browser;
  let participant: Browser;

  beforeEach(async () => {
    workshop = await facilitator.createWorkshop({
      client: "Acme Freight & Co.",
      date: inDays(30),
      tables: [{ name: "Ops" }, { name: "Finance" }],
    });
    [ops, finance] = workshop.tables.map((t) => t.id) as [string, string];
    const device = await server.connect(facilitator, workshop.id, [
      name(workshop.id, "table", ops),
      name(workshop.id, "private", ops),
      name(workshop.id, "table", finance),
      name(workshop.id, "private", finance),
    ]);
    const write = (kind: DocKind, table: string, text: string) => {
      writeEntry(
        device.doc(name(workshop.id, kind, table)),
        testEntry(table, text, { confidential: kind === "private" }),
      );
    };
    write("table", ops, "Ops in the open");
    write("private", ops, "Ops behind closed doors");
    write("table", finance, "Finance in the open");
    write("private", finance, "Finance behind closed doors");
    for (const doc of device.providers.keys()) await device.applied(doc);
    scribe = server.browser();
    await scribe.join((await facilitator.createCode(workshop.id, { kind: "scribe", tableId: ops })).code, "Sam");
    participant = server.browser();
    await participant.join((await facilitator.createCode(workshop.id, { kind: "room" })).code, "Pat", ops);
  });

  it("gives facilitators everything, as a file named like the companion's", async () => {
    const res = await facilitator.get(`/api/workshops/${workshop.id}/export.json`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="ground-truth-acme-freight-co-${inDays(30)}-backup.json"`,
    );
    const backup = res.json() as OfflineBackup;
    expect(backup).toMatchObject({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      workshop: { client: "Acme Freight & Co." },
    });
    expect(texts(backup.workshop.entries)).toEqual([
      "Finance behind closed doors",
      "Finance in the open",
      "Ops behind closed doors",
      "Ops in the open",
    ]);
    const audit = (await auditRows(db, workshop.id)).filter((r) => r.action === "workshop.exported");
    expect(audit.map((r) => r.detail)).toEqual([{ tables: 2, entries: 4 }]);

    // The file imports as a new workshop.
    const imported = await importBackup(facilitator, backup);
    expect(imported.statusCode).toBe(201);
    expect(texts((await exportOf(facilitator, imported.json().workshop.id)).workshop.entries)).toEqual(
      texts(backup.workshop.entries),
    );
  });

  it("never gives a scribe another table's confidential notes, and gives participants nothing", async () => {
    const backup = await exportOf(scribe, workshop.id);
    expect(texts(backup.workshop.entries)).toEqual([
      "Finance in the open",
      "Ops behind closed doors",
      "Ops in the open",
    ]);
    expect(JSON.stringify(backup)).not.toContain("Finance behind closed doors");

    const refused = await participant.get(`/api/workshops/${workshop.id}/export.json`);
    expect(refused.statusCode).toBe(403);
    expect(errorCode(refused)).toBe("export_not_allowed");
    expect((await server.browser().get(`/api/workshops/${workshop.id}/export.json`)).statusCode).toBe(401);
  });
});
