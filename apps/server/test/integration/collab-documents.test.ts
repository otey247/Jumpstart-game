// The realtime server's documents over real sockets: storage across restarts and processes, the workshop row that
// follows the meta document, refused updates, message budgets, duplicated notes, and shutdown.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import * as Y from "yjs";
import {
  docName,
  hasEntry,
  MAP,
  readEntries,
  readMeta,
  removeEntry,
  writeEntry,
  writeMetaField,
  type DocKind,
  type Entry,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { purgeAfterFor } from "../../src/workshops/queries.ts";
import { resetDatabase, testConfig, testPool, type Browser, type CodeJson, type WorkshopJson } from "./helpers.ts";
import {
  craftUpdate,
  FAST_REALTIME,
  inDays,
  LiveServer,
  message,
  storedDoc,
  storedState,
  testEntry,
  until,
  updateMessage,
  type Device,
} from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let t0: string;
let t1: string;
let t2: string;
let scribeCode: CodeJson;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({
    client: "Acme Freight",
    date: inDays(30),
    tables: [{ name: "Ops" }, { name: "Finance" }, { name: "Legal" }],
  });
  [t0, t1, t2] = workshop.tables.map((t) => t.id) as [string, string, string];
  scribeCode = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t0 });
});

afterEach(() => {
  server.destroyDevices();
});

const name = (kind: DocKind, tableId?: string, workshopId = workshop.id) =>
  docName(tableId === undefined ? { kind, workshopId } : { kind, workshopId, tableId });

/** The same signed-in browser on another app instance. */
function sameBrowser(browser: Browser, other: LiveServer): Browser {
  const copy = other.browser();
  for (const [key, value] of browser.cookies) copy.cookies.set(key, value);
  return copy;
}

const storedHas = async (doc: string, id: string) => {
  const stored = await storedDoc(db, doc);
  return stored !== null && hasEntry(stored, id);
};

describe("storage", () => {
  it("keeps documents across a restart", async () => {
    const first = await LiveServer.start(db);
    const table = name("table", t0);
    const note = testEntry(t0, "Dispatch keys loads twice");
    try {
      const device = await first.connect(sameBrowser(facilitator, first), workshop.id, [table, name("meta")]);
      writeEntry(device.doc(table), note);
      writeMetaField(device.doc(name("meta")), "client", "Acme Freight Europe");
      await device.applied(table);
      await device.applied(name("meta"));
    } finally {
      await first.close();
    }

    const second = await LiveServer.start(db);
    try {
      const device = await second.connect(sameBrowser(facilitator, second), workshop.id, [table, name("meta")]);
      expect(readEntries(device.doc(table), { tableId: t0, confidential: false })).toEqual([note]);
      expect(readMeta(device.doc(name("meta"))).client).toBe("Acme Freight Europe");
    } finally {
      await second.close();
    }
  });

  it("merges what two processes store for the same document", async () => {
    const a = await LiveServer.start(db);
    const b = await LiveServer.start(db);
    const table = name("table", t1);
    try {
      const onA = await a.connect(sameBrowser(facilitator, a), workshop.id, [table]);
      const onB = await b.connect(sameBrowser(facilitator, b), workshop.id, [table]);
      const first = testEntry(t1, "Written through the first process");
      const second = testEntry(t1, "Written through the second process");
      writeEntry(onA.doc(table), first);
      writeEntry(onB.doc(table), second);
      await onA.applied(table);
      await onB.applied(table);
      // Neither process sees the other's note: they meet only in the database.
      expect(hasEntry(onA.doc(table), second.id)).toBe(false);
      await until(async () => (await storedHas(table, first.id)) && (await storedHas(table, second.id)));

      // Another edit through the first process keeps the second process's note.
      writeEntry(onA.doc(table), testEntry(t1, "A later note"));
      await onA.applied(table);
      await new Promise((resolve) => setTimeout(resolve, FAST_REALTIME.maxDebounceMs + 100));
      expect(await storedHas(table, second.id)).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
    const device = await server.connect(facilitator, workshop.id, [table]);
    expect(readEntries(device.doc(table), { tableId: t1, confidential: false })).toHaveLength(3);
  });

  it("does not keep the text of deleted notes", async () => {
    const table = name("table", t0);
    const device = await server.connect(facilitator, workshop.id, [table]);
    const secret = testEntry(t0, "Margin on the Hamburg lane is 3 percent");
    writeEntry(device.doc(table), secret);
    await device.applied(table);
    await until(() => storedHas(table, secret.id));
    removeEntry(device.doc(table), secret.id);
    await device.applied(table);
    await until(async () => !(await storedHas(table, secret.id)));
    const state = await storedState(db, table);
    expect(Buffer.from(state!).toString("latin1")).not.toContain("Hamburg");
  });

  it("keeps a document whose store failed in memory after its last device leaves, and stores it later", async () => {
    const table = name("table", t1);
    const hocuspocus = server.realtime.hocuspocus;
    const device = await server.connect(facilitator, workshop.id, [table]);
    const note = testEntry(t1, "Typed while the database was away");
    const persist = vi.spyOn(server.realtime.store, "persist").mockRejectedValue(new Error("database unavailable"));
    try {
      writeEntry(device.doc(table), note);
      await device.applied(table);
      await until(() => hocuspocus.failedStores.has(table));
      const live = hocuspocus.documents.get(table)!;
      device.destroy();
      await until(() => live.getConnectionsCount() === 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(hocuspocus.documents.get(table) === live).toBe(true);
    } finally {
      persist.mockRestore();
    }
    hocuspocus.retryFailedStores();
    await until(() => storedHas(table, note.id));
    await until(() => !hocuspocus.documents.has(table));
  });
});

describe("the workshop row", () => {
  interface Row {
    title: string;
    date: string;
    session: string;
    purge_after: Date;
    purge_after_set: boolean;
  }
  const row = async (id = workshop.id) =>
    (
      await db.query<Row>("SELECT title, date, session, purge_after, purge_after_set FROM workshops WHERE id = $1", [
        id,
      ])
    ).rows[0]!;
  const retention = testConfig().retentionDays;

  it("follows the meta document's client, date, and session, and the deletion date follows the date", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const doc = device.doc(meta);
    const date = inDays(60);
    doc.transact(() => {
      writeMetaField(doc, "client", "Acme Logistics");
      writeMetaField(doc, "date", date);
      writeMetaField(doc, "session", "deep-dive");
    });
    await until(async () => (await row()).title === "Acme Logistics");
    expect(await row()).toEqual({
      title: "Acme Logistics",
      date,
      session: "deep-dive",
      purge_after: purgeAfterFor(date, retention),
      purge_after_set: false,
    });
    const listed = await facilitator.get("/api/workshops");
    expect(listed.json().workshops.find((w: { id: string }) => w.id === workshop.id)).toMatchObject({
      title: "Acme Logistics",
      date,
      session: "deep-dive",
    });

    // A deletion date a facilitator chose stays when the workshop date changes.
    const chosen = inDays(120);
    const patched = await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: chosen });
    expect(patched.statusCode).toBe(200);
    writeMetaField(doc, "date", inDays(70));
    await until(async () => (await row()).date === inDays(70));
    expect(await row()).toMatchObject({ purge_after: purgeAfterFor(chosen, 0), purge_after_set: true });
  });

  it("keeps its date for a date it does not support, and never moves deletion into the past", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const doc = device.doc(meta);
    const before = await row();

    doc.transact(() => {
      writeMetaField(doc, "client", "Odd date");
      writeMetaField(doc, "date", "1999-01-01");
      writeMetaField(doc, "session", "not-a-session");
    });
    await until(async () => (await row()).title === "Odd date");
    expect(await row()).toMatchObject({ date: before.date, session: before.session, purge_after: before.purge_after });

    const past = inDays(-200);
    writeMetaField(doc, "date", past);
    await until(async () => (await row()).date === past);
    expect((await row()).purge_after).toEqual(before.purge_after);
  });
});

describe("refused updates", () => {
  const SECRET = "TOP-SECRET-PAYLOAD";

  /** Builds a value nested `depth` levels deep, without recursion. */
  const nested = (depth: number): Record<string, unknown> => {
    let value: Record<string, unknown> = { text: SECRET };
    for (let i = 1; i < depth; i += 1) value = { next: value };
    return value;
  };

  /**
   * An update whose value is an object nested `depth` levels deep. Encoding one with Yjs would recurse once per
   * level, so a string value's bytes are swapped for the nested object's (lib0's `any` encoding, written flat).
   */
  function deeplyNested(base: Y.Doc, depth: number): Uint8Array {
    const marker = "MARKER-0123456789";
    const update = craftUpdate(base, (doc) => entries(doc).set("e_deepest", marker));
    const utf8 = (text: string) => [...new TextEncoder().encode(text)];
    const needle = [119, marker.length, ...utf8(marker)];
    const at = update.findIndex((_, i) => needle.every((b, k) => update[i + k] === b));
    expect(at).toBeGreaterThan(0);
    const value: number[] = [];
    for (let i = 0; i < depth; i += 1) value.push(118, 1, 4, ...utf8("next"));
    value.push(119, SECRET.length, ...utf8(SECRET));
    return Uint8Array.from([...update.subarray(0, at), ...value, ...update.subarray(at + needle.length)]);
  }

  const entries = (doc: Y.Doc) => doc.getMap(MAP.entries);

  const shapes: Array<[string, (doc: Y.Doc) => void]> = [
    [
      "a map two levels deep",
      (doc) => {
        const entry = new Y.Map<unknown>();
        entries(doc).set("e_nested", entry);
        entry.set("inner", new Y.Map<unknown>([["text", SECRET]]));
      },
    ],
    ["text", (doc) => entries(doc).set("e_text", new Y.Text(SECRET))],
    ["an array", (doc) => entries(doc).set("e_array", Y.Array.from([SECRET]))],
    ["a subdocument", (doc) => entries(doc).set("e_doc", new Y.Doc())],
    ["binary data", (doc) => entries(doc).set("e_binary", new TextEncoder().encode(SECRET))],
    ["JSON seven levels deep", (doc) => entries(doc).set("e_deep", nested(7))],
    [
      "maps nested five thousand levels",
      (doc) => {
        let map = entries(doc);
        for (let i = 0; i < 5000; i += 1) {
          const next = new Y.Map<unknown>();
          map.set("next", next);
          map = next;
        }
        map.set("text", SECRET);
      },
    ],
    ["a root the document does not have", (doc) => doc.getMap("elsewhere").set("x", SECRET)],
    ["more than 256 KiB", (doc) => entries(doc).set("e_large", { text: SECRET + "x".repeat(300 * 1024) })],
  ];

  let lines: string[];
  let logged: LiveServer;
  let offender: Device;
  let bystander: Device;
  const table = () => name("table", t0);

  beforeAll(async () => {
    lines = [];
    logged = await LiveServer.start(db, {
      config: testConfig({ LOG_LEVEL: "warn" }),
      overrides: { logStream: { write: (line) => void lines.push(line) } },
    });
  });

  afterAll(async () => {
    await logged.close();
  });

  beforeEach(async () => {
    const browser = sameBrowser(facilitator, logged);
    const scribe = logged.browser();
    await scribe.join(scribeCode.code, "Sam Scribe");
    bystander = await logged.connect(scribe, workshop.id, [table()]);
    writeEntry(bystander.doc(table()), testEntry(t0, "Before anything was refused"));
    await bystander.applied(table());
    offender = await logged.connect(browser, workshop.id, [table(), name("meta")]);
  });

  afterEach(() => {
    logged.destroyDevices();
  });

  async function expectRefused(update: Uint8Array): Promise<void> {
    const live = logged.realtime.hocuspocus.documents.get(table())!;
    const before = Y.encodeStateAsUpdate(live);
    // Hocuspocus prints the refusal (a close code and reason) when it closes the connection.
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      offender.send(updateMessage(table(), update));
      await until(() => offender.closeReasons(table()).includes("update-refused"));
      expect(Y.encodeStateAsUpdate(live)).toEqual(before);
      expect(JSON.stringify(printed.mock.calls)).not.toContain(SECRET);
    } finally {
      printed.mockRestore();
    }
    expect(offender.socketCloses).toEqual([]);
    expect(bystander.closes).toEqual([]);

    // The offender's other documents and the other device keep syncing.
    writeMetaField(offender.doc(name("meta")), "client", `Still syncing ${lines.length}`);
    await offender.applied(name("meta"));
    const after = testEntry(t0, "After the refusal");
    writeEntry(bystander.doc(table()), after);
    await bystander.applied(table());
    expect(hasEntry(live, after.id)).toBe(true);
    await until(() => storedHas(table(), after.id));
    expect(Buffer.from((await storedState(db, table()))!).toString("latin1")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
  }

  it.each(shapes)("refuses %s and closes only that document of that device", async (_label, change) => {
    await expectRefused(craftUpdate(offender.doc(table()), change));
    expect(lines.some((line) => line.includes("Refused a realtime update"))).toBe(true);
  });

  it("refuses JSON nested five thousand levels", async () => {
    await expectRefused(deeplyNested(offender.doc(table()), 5000));
  });

  it("refuses bytes that are not an update", async () => {
    await expectRefused(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x07]));
  });

  it("refuses an update that depends on content the server does not have", async () => {
    const elsewhere = new Y.Doc();
    entries(elsewhere).set("e_first", { text: "never sent" });
    const before = Y.encodeStateVector(elsewhere);
    entries(elsewhere).set("e_second", { text: SECRET });
    await expectRefused(Y.encodeStateAsUpdate(elsewhere, before));
    elsewhere.destroy();
  });
});

describe("message budgets", () => {
  it("closes the socket of a device that sends updates too fast, which then catches up", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const doc = device.doc(meta);
    for (let i = 0; i < 400; i += 1) writeMetaField(doc, "client", `Client ${i}`);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
    // The provider reconnects and sends the rest in its sync.
    await until(() => {
      const live = server.realtime.hocuspocus.documents.get(meta);
      return live !== undefined && readMeta(live).client === "Client 399";
    });
  });

  it("closes the socket of a device that asks for a document again and again without reading the answers", async () => {
    const tight = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, maxBufferedBytes: 256 * 1024 } },
    });
    const table = name("table", t0);
    try {
      // About 128 KiB of notes, which the answer to every sync step 1 carries whole.
      const written = await tight.realtime.documents.write(
        { kind: "table", workshopId: workshop.id, tableId: t0 },
        (doc) => {
          for (let i = 0; i < 32; i += 1) writeEntry(doc, testEntry(t0, `${i} ${"x".repeat(3_990)}`));
        },
      );
      expect(written).toBe(true);
      const device = await tight.connect(sameBrowser(facilitator, tight), workshop.id, [table]);
      const live = tight.realtime.hocuspocus.documents.get(table)!;
      expect(live.getConnectionsCount()).toBe(1);
      (device.socket.webSocket as unknown as WebSocket).pause();
      const step1 = message(table, 0, 0, Y.encodeStateVector(new Y.Doc()));
      for (let i = 0; i < 250; i += 1) device.send(step1);
      await until(() => live.getConnectionsCount() === 0);
    } finally {
      await tight.close();
    }
  });

  it("closes the socket of a device that opens one document many times, or too many documents", async () => {
    const tight = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, maxDocumentConnections: 6 } },
    });
    const table = name("table", t0);
    const auth = (address: string, token: string) => message(address, 2, 0, new TextEncoder().encode(token));
    try {
      const browser = sameBrowser(facilitator, tight);
      // A provider opens each document once. Each session id names another connection to the same document.
      const repeater = await tight.connect(browser, workshop.id, [name("meta")]);
      for (let i = 0; i < 5; i += 1) repeater.send(auth(`${table}\0s${i}`, repeater.token));
      await until(() => repeater.socketCloses.length > 0);
      expect(repeater.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });

      const docs = [
        name("meta"),
        name("tables"),
        name("live"),
        ...[t0, t1, t2].map((t) => name("table", t)),
        name("private", t0),
      ];
      const collector = await tight.connect(browser, workshop.id, docs.slice(0, 6));
      expect(collector.socketCloses).toEqual([]);
      collector.send(auth(docs[6]!, collector.token));
      await until(() => collector.socketCloses.length > 0);
      expect(collector.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
    } finally {
      await tight.close();
    }
  });
});

describe("duplicated notes", () => {
  const copiesOf = (id: string, tables: readonly string[]) =>
    tables.flatMap((t) =>
      (["table", "private"] as const)
        .map((kind) => name(kind, t))
        .filter((doc) => {
          const live = server.realtime.hocuspocus.documents.get(doc);
          return live !== undefined && hasEntry(live, id);
        }),
    );

  async function moveRace(note: Entry, moves: Array<{ to: DocKind; table: string }>): Promise<Device[]> {
    const source = name("table", note.table);
    const docs = [source, ...moves.map((m) => name(m.to, m.table))];
    const devices = await Promise.all(moves.map(() => server.connect(facilitator, workshop.id, [...new Set(docs)])));
    writeEntry(devices[0]!.doc(source), note);
    await devices[0]!.applied(source);
    await until(() => devices.every((d) => hasEntry(d.doc(source), note.id)));
    // Each device moves the note before it hears of the other's move.
    moves.forEach((move, i) => {
      const device = devices[i]!;
      removeEntry(device.doc(source), note.id);
      writeEntry(device.doc(name(move.to, move.table)), {
        ...note,
        table: move.table,
        confidential: move.to === "private",
      });
    });
    for (const device of devices) for (const doc of docs) await device.applied(doc);
    return devices;
  }

  it("keeps one copy of a note two people moved at once, the one every device shows", async () => {
    const note = testEntry(t0, "Moved twice");
    await moveRace(note, [
      { to: "table", table: t1 },
      { to: "table", table: t2 },
    ]);
    const kept = [t1, t2].sort()[0]!;
    await until(() => copiesOf(note.id, [t0, t1, t2]).length === 1);
    expect(copiesOf(note.id, [t0, t1, t2])).toEqual([name("table", kept)]);
    await until(async () => !(await storedHas(name("table", kept === t1 ? t2 : t1), note.id)));
    expect(await storedHas(name("table", kept), note.id)).toBe(true);
  });

  it("removes the public copy of a note marked confidential while someone moved it", async () => {
    const note = testEntry(t1, "Sensitive once marked");
    await moveRace(note, [
      { to: "private", table: t1 },
      { to: "table", table: t0 },
    ]);
    await until(() => copiesOf(note.id, [t0, t1, t2]).length === 1);
    expect(copiesOf(note.id, [t0, t1, t2])).toEqual([name("private", t1)]);
    await until(async () => !(await storedHas(name("table", t0), note.id)));
  });

  it("leaves a note alone that is only in one place", async () => {
    const note = testEntry(t0, "Just one");
    const device = await server.connect(facilitator, workshop.id, [name("table", t0)]);
    writeEntry(device.doc(name("table", t0)), note);
    await device.applied(name("table", t0));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(hasEntry(device.doc(name("table", t0)), note.id)).toBe(true);
  });
});

describe("shutdown", () => {
  it("closes live connections quickly and stores their last edits", async () => {
    const slow = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, debounceMs: 10_000, maxDebounceMs: 20_000 } },
    });
    const table = name("table", t2);
    const note = testEntry(t2, "Typed just before the deploy");
    const devices = await Promise.all(
      [0, 1, 2].map(() => slow.connect(sameBrowser(facilitator, slow), workshop.id, [table, name("meta")])),
    );
    writeEntry(devices[0]!.doc(table), note);
    await devices[0]!.applied(table);
    expect(await storedHas(table, note.id)).toBe(false);

    const started = Date.now();
    await slow.app.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await storedHas(table, note.id)).toBe(true);
    for (const device of devices) {
      expect(device.socketCloses[0]).toEqual({ code: 1012, reason: "server-restarting" });
    }
    slow.destroyDevices();
  });
});
