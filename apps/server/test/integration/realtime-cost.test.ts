// What integrating updates may cost the realtime server, over real sockets: updates refused over their cost
// budget while another device's update still makes a quick round trip, a stored document over its budget refused
// at load, the store path, the session and sync step 1 budgets, the sync step 2 size, sync answers paid for at the
// session's pace, the server's own work for each message, slow updates, and sessions that expire while connected.

import type { Socket } from "node:net";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { docName, hasEntry, updateEntryField, writeEntry, type DocKind } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { COST_WEIGHTS, CostTracker, DOC_COST_BUDGET, UPDATE_COST_BUDGET } from "../../src/realtime/cost.ts";
import type { RealtimeSettings } from "../../src/realtime/server.ts";
import { MERGE_ORIGIN } from "../../src/realtime/store.ts";
import { MAX_STEP2_BYTES, MAX_UPDATE_BYTES } from "../../src/realtime/validate.ts";
import * as attacks from "../support/attacks.ts";
import { resetDatabase, testConfig, testPool, type Browser, type CodeJson, type WorkshopJson } from "./helpers.ts";
import {
  awarenessMessage,
  FAST_REALTIME,
  inDays,
  LiveServer,
  message,
  OriginWebSocket,
  Refused,
  storedDoc,
  storedState,
  testEntry,
  until,
  updateMessage,
  type Device,
  type LiveOptions,
} from "./live.ts";

/** Text that must never reach a log line. */
const CONTENT = "TOP-SECRET-PAYLOAD";
/** The longest a normal update may take from a device to the server and back while someone attacks. */
const ROUND_TRIP_MS = 250;

let db: Db;
let server: LiveServer;
let lines: string[];
let facilitator: Browser;
let workshop: WorkshopJson;
let t0: string;
let t1: string;
let t2: string;
let scribeCode: CodeJson;

/** A live server whose warnings and errors land in `into`. */
const logged = (into: string[], overrides: LiveOptions["overrides"] = {}) =>
  LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "warn" }),
    overrides: { logStream: { write: (line: string) => void into.push(line) }, ...overrides },
  });

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  lines = [];
  server = await logged(lines);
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
  vi.restoreAllMocks();
});

const name = (kind: DocKind, tableId?: string) =>
  docName(tableId === undefined ? { kind, workshopId: workshop.id } : { kind, workshopId: workshop.id, tableId });

/** The same signed-in browser on another app instance. */
function sameBrowser(browser: Browser, other: LiveServer): Browser {
  const copy = other.browser();
  for (const [key, value] of browser.cookies) copy.cookies.set(key, value);
  return copy;
}

/** A scribe of the first table, signed in on `on`. */
async function scribe(on: LiveServer = server, displayName = "Sam Scribe"): Promise<Browser> {
  const browser = on.browser();
  await browser.join(scribeCode.code, displayName);
  return browser;
}

/** Writes `state` into a document's row, with what the row holds, as if a server had stored it. */
async function storeRow(doc: string, state: Uint8Array): Promise<void> {
  const before = await storedState(db, doc);
  await db.query(
    `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
    [doc, workshop.id, before ? Y.mergeUpdates([before, state]) : state],
  );
}

/** A note written on a device of its own: an update that depends on nothing the server holds. */
function noteUpdate(tableId: string, text = "Dispatch keys loads twice"): Uint8Array {
  const doc = new Y.Doc();
  try {
    writeEntry(doc, testEntry(tableId, text));
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** Notes of about 4 KB each, written on a device of their own. */
function notesUpdate(tableId: string, count: number): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.transact(() => {
      for (let i = 0; i < count; i += 1) writeEntry(doc, testEntry(tableId, `${CONTENT} ${i} ${"x".repeat(3_970)}`));
    });
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** Counts the transactions that bring what another process stored into a loaded document. */
function countMerges(doc: Y.Doc): () => number {
  let merges = 0;
  doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.origin === MERGE_ORIGIN) merges += 1;
  });
  return () => merges;
}

/**
 * A bare client of one document: it authenticates, sends updates, and reads only the server's acknowledgements.
 * A provider in this process would integrate what other devices write, the attack included, and that client-side
 * work would count against the server's round trip.
 */
class Probe {
  private readonly acks: Array<() => void> = [];

  private constructor(
    private readonly ws: WebSocket,
    private readonly doc: string,
  ) {}

  static open(url: string, doc: string, token: string): Promise<Probe> {
    return new Promise((resolve, reject) => {
      const ws = new OriginWebSocket(url);
      const probe = new Probe(ws, doc);
      ws.on("open", () => ws.send(message(doc, 2, 0, new TextEncoder().encode(token))));
      ws.on("error", reject);
      ws.on("message", (data: WebSocket.RawData) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        const decoder = decoding.createDecoder(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        if (decoding.readVarString(decoder) !== doc) return;
        const type = decoding.readVarUint(decoder);
        if (type === 2) {
          // Authenticated (2), or permission denied (1).
          if (decoding.readVarUint(decoder) === 2) resolve(probe);
          else reject(new Error("The probe was not let in"));
        } else if (type === 8) {
          probe.acks.shift()?.();
        }
      });
    });
  }

  /** Sends an update; resolves with the milliseconds until the server acknowledged it. */
  write(update: Uint8Array): Promise<number> {
    return new Promise((resolve) => {
      const started = performance.now();
      this.acks.push(() => resolve(performance.now() - started));
      this.ws.send(updateMessage(this.doc, update));
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function probe(doc: string, on: LiveServer = server, browser: Browser = facilitator): Promise<Probe> {
  const { token } = await on.token(browser, workshop.id);
  const opened = await Probe.open(on.url, doc, token);
  // The first write waits for the document to load.
  await opened.write(noteUpdate(t0, "Warming up"));
  return opened;
}

/** Hocuspocus prints each refusal it closes a connection for; the test keeps the output and checks it. */
const silenceConsole = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("costly updates", () => {
  it("refuses an update over its cost budget, and another device's update still makes a quick round trip", async () => {
    const table = name("table", t0);
    // 6,000 new clients' items against one stale origin, in one update.
    const attack = attacks.probeRounds(6_000, 1);
    await storeRow(table, attack.state);
    const offender = await server.connect(await scribe(server, "Olive Offender"), workshop.id, [table]);
    const bystander = await probe(table);
    const printed = silenceConsole();
    try {
      offender.send(updateMessage(table, attack.updates[0]!));
      expect(await bystander.write(noteUpdate(t0))).toBeLessThan(ROUND_TRIP_MS);
      await until(() => offender.closeReasons(table).includes("update-refused"));
      expect(JSON.stringify(printed.mock.calls)).not.toContain(CONTENT);
    } finally {
      bystander.close();
    }
    expect(offender.socketCloses).toEqual([]);
    const live = server.realtime.hocuspocus.documents.get(table)!;
    expect(live.store.clients.has(1_000)).toBe(false);
    const refusal = lines.find((line) => line.includes("Refused a realtime update") && line.includes(table));
    expect(JSON.parse(refusal!)).toMatchObject({ doc: table, problem: "cost" });
  });

  it("keeps another device's round trip quick while a writer sends updates as costly as it may", async () => {
    const table = name("table", t0);
    // Items with stale origins along a 4,000-item chain: the costliest updates the server still accepts.
    const attack = attacks.staleOrigins(4_000, 2_000, 100);
    await storeRow(table, attack.state);
    const offender = await server.connect(await scribe(server, "Olive Offender"), workshop.id, [table]);
    const bystander = await probe(table);
    silenceConsole();
    try {
      for (const update of attack.updates) offender.send(updateMessage(table, update));
      expect(await bystander.write(noteUpdate(t0))).toBeLessThan(ROUND_TRIP_MS);
      // The session's cost budget ends the burst, or the document's budget refuses the rest.
      await until(() => offender.socketCloses.length > 0 || offender.closeReasons(table).includes("update-refused"));
      expect(await bystander.write(noteUpdate(t0))).toBeLessThan(ROUND_TRIP_MS);
    } finally {
      bystander.close();
    }
    const live = server.realtime.hocuspocus.documents.get(table)!;
    expect(CostTracker.fromState(Y.encodeStateAsUpdate(live)).cost).toBeLessThanOrEqual(DOC_COST_BUDGET);
  });

  it("charges a session for the updates it refused, and closes its socket past its budget", async () => {
    const into: string[] = [];
    const tight = await logged(into, { realtime: { ...FAST_REALTIME, sessionCost: { rate: 1, burst: 100_000 } } });
    const table = name("table", t0);
    const attack = attacks.probeRounds(6_000, 1);
    await storeRow(table, attack.state);
    try {
      const offender = await tight.connect(await scribe(tight, "Olive Offender"), workshop.id, [table]);
      silenceConsole();
      offender.send(updateMessage(table, attack.updates[0]!));
      await until(() => offender.socketCloses.length > 0);
      expect(offender.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      const closed = into.find((line) =>
        line.includes("Closed a realtime socket over its session's update cost budget"),
      );
      expect(JSON.parse(closed!)).toMatchObject({ doc: table });
      expect(JSON.parse(closed!).estimate).toBeGreaterThan(UPDATE_COST_BUDGET);
    } finally {
      await tight.close();
    }
  });

  it("closes the socket of a session that sends costly updates faster than its budget refills", async () => {
    const into: string[] = [];
    const tight = await logged(into, { realtime: { ...FAST_REALTIME, sessionCost: { rate: 1, burst: 5_000 } } });
    const table = name("table", t0);
    try {
      const device = await tight.connect(await scribe(tight), workshop.id, [table]);
      for (let i = 0; i < 100; i += 1) writeEntry(device.doc(table), testEntry(t0, `${CONTENT} ${i}`));
      await until(() => device.socketCloses.length > 0);
      expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      const closed = into.find((line) =>
        line.includes("Closed a realtime socket over its session's update cost budget"),
      );
      expect(JSON.parse(closed!)).toMatchObject({ doc: table, estimate: expect.any(Number) });
      expect(into.join("\n")).not.toContain(CONTENT);
    } finally {
      await tight.close();
    }
  });

  it("checks nothing more for a socket it closed, whatever its other connections had queued", async () => {
    const into: string[] = [];
    // Room for the messages that open four documents, and for less than one write.
    const tight = await logged(into, {
      realtime: { ...FAST_REALTIME, sessionCost: { rate: 1, burst: 1_000 + 16 * COST_WEIGHTS.message } },
    });
    const docs = [name("table", t0), name("table", t1), name("table", t2), name("private", t0)];
    try {
      const device = await tight.connect(sameBrowser(facilitator, tight), workshop.id, docs);
      silenceConsole();
      // One write per document, arriving together: each document connection queues its own.
      const raw = (device.socket.webSocket as unknown as { _socket: Socket })._socket;
      raw.cork();
      for (const doc of docs) device.send(updateMessage(doc, notesUpdate(t0, 3)));
      raw.uncork();
      await until(() => device.socketCloses.length > 0);
      expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      // The first write over the budget closed the socket; the others were never checked, or charged again.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const closed = into.filter((line) =>
        line.includes("Closed a realtime socket over its session's update cost budget"),
      );
      expect(closed).toHaveLength(1);
      for (const doc of docs) expect(tight.realtime.hocuspocus.documents.get(doc)?.getMap("entries").size ?? 0).toBe(0);
    } finally {
      await tight.close();
    }
  });
});

describe("a stored document over its cost budget", () => {
  /** 10,000 clients' values for one key, none with an origin: integrating them walks the chain 10,000 times. */
  const flood = (clients: number) =>
    attacks.craft(
      Array.from({ length: clients }, (_, i) => ({
        client: 100_000 + i,
        clock: 0,
        items: [{ parent: "table", sub: "k", value: i === 0 ? CONTENT : i }],
      })),
    );

  it("is refused at load without being integrated, logged once without content, and the rest keeps working", async () => {
    const table = name("table", t1);
    const state = flood(10_000);
    expect(CostTracker.fromState(state).tracker).toBeNull();
    await storeRow(table, state);
    const bytes = (await storedState(db, table))!.byteLength;
    const bystander = await probe(name("table", t0));
    const device = await server.device(facilitator, workshop.id);
    const printed = silenceConsole();
    try {
      const started = performance.now();
      const opening = device.open(table).then(
        () => null,
        (err: unknown) => err,
      );
      expect(await bystander.write(noteUpdate(t0))).toBeLessThan(ROUND_TRIP_MS);
      const refused = await opening;
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(refused).toBeInstanceOf(Refused);
      expect((refused as Refused).reason).toBe("unavailable");

      // Another device asking again is refused the same way, and not logged again.
      const again = await server.device(facilitator, workshop.id);
      await expect(again.open(table)).rejects.toThrow("unavailable");
      expect(JSON.stringify(printed.mock.calls)).not.toContain(CONTENT);
    } finally {
      bystander.close();
    }
    expect(server.realtime.hocuspocus.documents.has(table)).toBe(false);
    const refusals = lines.filter((line) => line.includes("Refused to load a realtime document over its cost budget"));
    expect(refusals.filter((line) => line.includes(table))).toHaveLength(1);
    const refusal = JSON.parse(refusals.find((line) => line.includes(table))!);
    expect(refusal).toMatchObject({ doc: table, bytes, budget: DOC_COST_BUDGET });
    expect(refusal.cost).toBeGreaterThan(DOC_COST_BUDGET);
    expect(lines.join("\n")).not.toContain(CONTENT);

    // The device's other documents open.
    await device.open(name("meta"));
  });
});

describe("a document its last device left", () => {
  it("stays loaded for a time that grows with its cost, so opening it again does not load it again", async () => {
    const table = name("table", t1);
    await storeRow(table, notesUpdate(t1, 200));
    const { tracker } = CostTracker.fromState((await storedState(db, table))!);
    // 0.015 ms a unit of its cost: over a second for this document.
    const keepMs = tracker!.total * 0.015;
    expect(keepMs).toBeGreaterThan(1_000);
    const device = await server.connect(facilitator, workshop.id, [table]);
    const loaded = server.realtime.hocuspocus.documents.get(table);
    expect(loaded).toBeDefined();
    device.destroy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.realtime.hocuspocus.documents.get(table)).toBe(loaded);
    const again = await server.connect(facilitator, workshop.id, [table]);
    expect(server.realtime.hocuspocus.documents.get(table)).toBe(loaded);
    again.destroy();
    // Unloaded once its time has passed.
    await until(() => !server.realtime.hocuspocus.documents.has(table), keepMs + 3_000);
  });
});

describe("storing", () => {
  const storedHas = async (doc: string, id: string) => {
    const stored = await storedDoc(db, doc);
    return stored !== null && hasEntry(stored, id);
  };

  it("writes a document as it is while its row is its own, and merges only what another process stored", async () => {
    const a = await LiveServer.start(db);
    const b = await LiveServer.start(db);
    const table = name("table", t1);
    try {
      const onA = await a.connect(sameBrowser(facilitator, a), workshop.id, [table]);
      const mergesOnA = countMerges(a.realtime.hocuspocus.documents.get(table)!);
      const write = async (device: typeof onA, text: string) => {
        const note = testEntry(t1, text);
        writeEntry(device.doc(table), note);
        await device.applied(table);
        await until(() => storedHas(table, note.id));
        return note;
      };

      await write(onA, "First through the first process");
      await write(onA, "Second through the first process");
      expect(mergesOnA()).toBe(0);

      // The second process loads what the first stored, and its row is its own until the first writes again.
      const onB = await b.connect(sameBrowser(facilitator, b), workshop.id, [table]);
      const mergesOnB = countMerges(b.realtime.hocuspocus.documents.get(table)!);
      const fromB = await write(onB, "Through the second process");
      expect(mergesOnB()).toBe(0);

      // The first process finds the row written by the second: it brings that in before it writes.
      await write(onA, "Third through the first process");
      expect(mergesOnA()).toBe(1);
      await until(() => hasEntry(onA.doc(table), fromB.id));
      await write(onA, "Fourth through the first process");
      expect(mergesOnA()).toBe(1);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe("message budgets", () => {
  it("lets a device resync, and closes the socket of one that asks for a document's state too often", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const step1 = message(meta, 0, 0, Y.encodeStateVector(new Y.Doc()));
    for (let i = 0; i < 5; i += 1) device.send(step1);
    await device.applied(meta);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(device.socketCloses).toEqual([]);
    for (let i = 0; i < 10; i += 1) device.send(step1);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
  });

  it("takes a sync step 2 of up to 1 MiB, and refuses an update over 256 KiB", async () => {
    const table = name("table", t2);
    const device = await server.connect(facilitator, workshop.id, [table]);
    const live = server.realtime.hocuspocus.documents.get(table)!;
    // What a device wrote while away, in its sync step 2.
    const away = notesUpdate(t2, 150);
    expect(away.byteLength).toBeGreaterThan(MAX_UPDATE_BYTES);
    expect(away.byteLength).toBeLessThan(MAX_STEP2_BYTES);
    const before = live.getMap("entries").size;
    device.send(message(table, 0, 1, away));
    await until(() => live.getMap("entries").size === before + 150);
    expect(device.closes).toEqual([]);

    // The same size as an incremental update is refused.
    silenceConsole();
    device.send(updateMessage(table, notesUpdate(t2, 150)));
    await until(() => device.closeReasons(table).includes("update-refused"));
    expect(live.getMap("entries").size).toBe(before + 150);
    expect(device.socketCloses).toEqual([]);
    const refusal = lines.find((line) => line.includes("Refused a realtime update") && line.includes(table));
    expect(JSON.parse(refusal!)).toMatchObject({ doc: table, problem: "too-large" });
    expect(lines.join("\n")).not.toContain(CONTENT);
  });
});

describe("sync answers", () => {
  /** A sync step 1 from a device that holds nothing: the whole document comes back. */
  const askForAll = (doc: string) => message(doc, 0, 0, Y.encodeStateVector(new Y.Doc()));

  /** Counts the sync step 2s a device's provider receives for a document: the server's answers. */
  function countAnswers(device: Device, doc: string): () => number {
    let answers = 0;
    device.provider(doc).on("message", ({ event }: { event: MessageEvent }) => {
      const data = new Uint8Array(event.data as ArrayBuffer);
      const decoder = decoding.createDecoder(data);
      decoding.readVarString(decoder);
      if (decoding.readVarUint(decoder) === 0 && decoding.readVarUint(decoder) === 1) answers += 1;
    });
    return () => answers;
  }

  /** Deletion ranges of two bytes each, in no order: comparing them with a document sorts them all. */
  function denseRanges(count: number): Uint8Array {
    const encoder = new Y.UpdateEncoderV1();
    encoding.writeVarUint(encoder.restEncoder, 0);
    encoding.writeVarUint(encoder.restEncoder, 1);
    encoder.resetDsCurVal();
    encoding.writeVarUint(encoder.restEncoder, 7);
    encoding.writeVarUint(encoder.restEncoder, count);
    for (let i = 0; i < count; i++) {
      encoder.writeDsClock((i * 7_919) % 128);
      encoder.writeDsLen(1);
    }
    return encoder.toUint8Array();
  }

  it("answers a session's sync step 1s at its pace, while the document's writers go on", async () => {
    const into: string[] = [];
    // Room for about one answer of the table below at once, and one a second.
    const paced = await logged(into, {
      realtime: { ...FAST_REALTIME, answerCost: { rate: 6_000, burst: 10_000 }, maxAnswerWaitMs: 5_000 },
    });
    const table = name("table", t0);
    await storeRow(table, notesUpdate(t0, 30));
    try {
      // The scribe writes the table: its messages take the document's lock.
      const device = await paced.connect(await scribe(paced), workshop.id, [table]);
      const answers = countAnswers(device, table);
      const bystander = await probe(table, paced);
      try {
        const started = performance.now();
        for (let i = 0; i < 4; i += 1) device.send(askForAll(table));
        await new Promise((resolve) => setTimeout(resolve, 50));
        // The answers waiting their turn hold no lock: another device's update makes its round trip meanwhile.
        expect(answers()).toBeLessThan(4);
        expect(await bystander.write(noteUpdate(t0))).toBeLessThan(ROUND_TRIP_MS);
        await until(() => answers() === 4, 8_000);
        // Each answer costs more than 6,000 (120 KB of notes): four take seconds past the burst.
        expect(performance.now() - started).toBeGreaterThan(2_500);
      } finally {
        bystander.close();
      }
      expect(device.socketCloses).toEqual([]);
      expect(into.join("\n")).not.toContain(CONTENT);
    } finally {
      await paced.close();
    }
  });

  it("closes the socket of a session whose answers would wait too long", async () => {
    const into: string[] = [];
    const tight = await logged(into, {
      realtime: { ...FAST_REALTIME, answerCost: { rate: 1_000, burst: 10_000 }, maxAnswerWaitMs: 1_000 },
    });
    const table = name("table", t0);
    await storeRow(table, notesUpdate(t0, 30));
    try {
      const device = await tight.connect(await scribe(tight), workshop.id, [table]);
      silenceConsole();
      device.send(askForAll(table));
      device.send(askForAll(table));
      await until(() => device.socketCloses.length > 0);
      expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      const closed = into.find((line) =>
        line.includes("Closed a realtime socket over its session's sync answer budget"),
      );
      expect(JSON.parse(closed!)).toMatchObject({ doc: table, estimate: expect.any(Number) });
      expect(into.join("\n")).not.toContain(CONTENT);
    } finally {
      await tight.close();
    }
  });

  it("charges a read-only device for comparing its sync step 2, and refuses one larger than an update", async () => {
    const into: string[] = [];
    const tight = await logged(into, {
      realtime: { ...FAST_REALTIME, answerCost: { rate: 1_000, burst: 100_000 }, maxAnswerWaitMs: 1_000 },
    });
    // The scribe of the first table reads the second.
    const readable = name("table", t1);
    try {
      const reader = await tight.connect(await scribe(tight), workshop.id, [readable]);
      silenceConsole();
      // Over 256 KiB: refused like an update, before Hocuspocus compares it.
      reader.send(message(readable, 0, 1, denseRanges(140_000)));
      await until(() => reader.closeReasons(readable).includes("update-refused"));
      expect(reader.socketCloses).toEqual([]);

      // Under it, compared at a cost: the session pays, and past its budget the socket closes.
      const again = await tight.connect(await scribe(tight, "Rae Reader"), workshop.id, [readable]);
      again.send(message(readable, 0, 1, denseRanges(120_000)));
      await until(() => again.socketCloses.length > 0);
      expect(again.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      expect(into.some((line) => line.includes("over its session's sync answer budget"))).toBe(true);
    } finally {
      await tight.close();
    }
  });

  it("never makes a device wait to open a large workshop's every document, or to reconnect", async () => {
    const big = await facilitator.createWorkshop({
      client: "Acme Freight",
      date: inDays(30),
      tables: Array.from({ length: 50 }, (_, i) => ({ name: `Table ${i + 1}` })),
    });
    const names = [
      ...(["meta", "tables", "live"] as const).map((kind) => docName({ kind, workshopId: big.id })),
      ...big.tables.flatMap((t) =>
        (["table", "private", "spotlight"] as const).map((kind) =>
          docName({ kind, workshopId: big.id, tableId: t.id }),
        ),
      ),
    ];
    // A day's notes on every table.
    for (const t of big.tables) {
      const doc = new Y.Doc();
      doc.transact(() => {
        for (let i = 0; i < 12; i += 1) writeEntry(doc, testEntry(t.id, `${CONTENT} ${i} ${"x".repeat(3_970)}`));
      });
      const table = docName({ kind: "table", workshopId: big.id, tableId: t.id });
      const before = await storedState(db, table);
      const notes = Y.encodeStateAsUpdate(doc);
      await db.query(
        `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
        [table, big.id, before ? Y.mergeUpdates([before, notes]) : notes],
      );
    }
    const started = performance.now();
    const device = await server.connect(facilitator, big.id, names);
    expect(performance.now() - started).toBeLessThan(10_000);
    // The network drops; the provider reconnects and syncs every document again.
    const resynced = names.map(
      (doc) =>
        new Promise<void>((resolve) => {
          const provider = device.provider(doc);
          const synced = ({ state }: { state: boolean }) => {
            if (!state) return;
            provider.off("synced", synced);
            resolve();
          };
          provider.on("synced", synced);
        }),
    );
    device.socket.webSocket?.close();
    await Promise.all(resynced);
    expect(device.socketCloses.every((close) => close.code !== 4029)).toBe(true);
    expect(lines.some((line) => line.includes("sync answer budget"))).toBe(false);
  }, 60_000);
});

describe("the server's own work for each message", () => {
  /** A note, then `edits` changes of its text: one small update each, in order. */
  function smallEdits(tableId: string, edits: number): Uint8Array[] {
    const author = new Y.Doc();
    const updates: Uint8Array[] = [];
    author.on("update", (update: Uint8Array) => updates.push(update));
    try {
      const entry = testEntry(tableId, "Dispatch keys loads twice");
      writeEntry(author, entry);
      for (let i = 0; i < edits; i += 1) {
        updateEntryField(author, entry.id, "text", `Dispatch keys loads ${i + 3} times`);
      }
      return updates;
    } finally {
      author.destroy();
    }
  }

  /** Awareness updates of one device that starts and stops typing, `count` times. */
  function typing(count: number): Uint8Array[] {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    try {
      const updates: Uint8Array[] = [];
      for (let i = 0; i < count; i += 1) {
        awareness.setLocalState({ view: "board", typing: i % 2 === 0 });
        updates.push(encodeAwarenessUpdate(awareness, [doc.clientID]));
      }
      return updates;
    } finally {
      awareness.destroy();
      doc.destroy();
    }
  }

  /** Sends messages over a device's socket in one write, so the server reads them in one event loop turn. */
  function sendTogether(device: Device, messages: Uint8Array[]): void {
    const raw = (device.socket.webSocket as unknown as { _socket: Socket })._socket;
    raw.cork();
    for (const m of messages) device.send(m);
    raw.uncork();
  }

  /**
   * Authenticates one document under `count` addresses of one socket, as that many connections: what the server
   * answered each, "authenticated" or the reason it refused.
   */
  function openTimes(url: string, doc: string, token: string, count: number): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const ws = new OriginWebSocket(url);
      const answers: string[] = [];
      ws.on("open", () => {
        for (let k = 0; k < count; k += 1) ws.send(message(`${doc}\0open-${k}`, 2, 0, new TextEncoder().encode(token)));
      });
      ws.on("error", reject);
      ws.on("message", (data: WebSocket.RawData) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        const decoder = decoding.createDecoder(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        decoding.readVarString(decoder);
        if (decoding.readVarUint(decoder) !== 2) return;
        answers.push(decoding.readVarUint(decoder) === 2 ? "authenticated" : decoding.readVarString(decoder));
        if (answers.length < count) return;
        ws.close();
        resolve(answers);
      });
    });
  }

  it("closes the socket of a device that asks for every awareness state of a document", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    // The provider never asks: the server sends every state as a connection opens. Each answer would encode them all.
    device.send(message(meta, 3));
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 1008, reason: "invalid-message" });
  });

  it("closes the socket of a device that sends an awareness update larger than any provider sends", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    try {
      // Parsing a state of many small values costs the server about 9 ms a MiB; a provider's is under 100 bytes.
      awareness.setLocalState({ view: "board", junk: new Array(10_000).fill(0) });
      device.send(awarenessMessage(meta, encodeAwarenessUpdate(awareness, [doc.clientID])));
    } finally {
      awareness.destroy();
      doc.destroy();
    }
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 1008, reason: "invalid-message" });
  });

  it("charges a session for every message of its sockets, whatever the message holds", async () => {
    const into: string[] = [];
    // Room for about 50 messages of any kind.
    const tight = await logged(into, {
      realtime: { ...FAST_REALTIME, sessionCost: { rate: 1, burst: 50 * COST_WEIGHTS.message } },
    });
    const meta = name("meta");
    try {
      // Three devices of one person: each one alone stays under the budget, and together they pass it.
      const devices: Device[] = [];
      for (let i = 0; i < 3; i += 1) {
        devices.push(await tight.connect(sameBrowser(facilitator, tight), workshop.id, [meta]));
      }
      silenceConsole();
      for (const device of devices) for (const update of typing(20)) device.send(awarenessMessage(meta, update));
      await until(() => devices.some((device) => device.socketCloses.length > 0));
      expect(devices.flatMap((device) => device.socketCloses)[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      const closed = into.find((line) =>
        line.includes("Closed a realtime socket over its session's update cost budget"),
      );
      expect(JSON.parse(closed!)).toMatchObject({ doc: meta, estimate: COST_WEIGHTS.message });
    } finally {
      await tight.close();
    }
  });

  it("charges a session for applying each update, beyond what Yjs does", async () => {
    const into: string[] = [];
    // Room for a note and twenty small edits by what Yjs does, and for a few once the server's own work counts.
    const tight = await logged(into, { realtime: { ...FAST_REALTIME, sessionCost: { rate: 1, burst: 6_000 } } });
    const table = name("table", t0);
    try {
      const device = await tight.connect(await scribe(tight), workshop.id, [table]);
      silenceConsole();
      for (const update of smallEdits(t0, 20)) device.send(updateMessage(table, update));
      await until(() => device.socketCloses.length > 0);
      expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      const closed = into.find((line) =>
        line.includes("Closed a realtime socket over its session's update cost budget"),
      );
      expect(JSON.parse(closed!).estimate).toBeGreaterThan(COST_WEIGHTS.applied);
    } finally {
      await tight.close();
    }
  });

  it("sends a burst of updates to the document's other devices in merged batches of at most 256", async () => {
    const table = name("table", t0);
    const writer = await server.connect(await scribe(), workshop.id, [table]);
    const reader = await server.connect(facilitator, workshop.id, [table]);
    // How many updates each broadcast merges: the time to merge grows with their number times their size.
    const live = server.realtime.hocuspocus.documents.get(table)!;
    const batches: number[] = [];
    const flush = live.flush.bind(live);
    live.flush = () => {
      const pending = (live as unknown as { pendingUpdates: unknown[] }).pendingUpdates.length;
      if (pending > 0) batches.push(pending);
      return flush();
    };
    // Within the connection's burst of sync messages, read in one turn of the event loop.
    const edits = smallEdits(t0, 289);
    sendTogether(
      writer,
      edits.map((update) => updateMessage(table, update)),
    );
    const texts = () =>
      Object.values(reader.doc(table).getMap("entries").toJSON() as Record<string, { text?: string }>).map(
        (entry) => entry.text,
      );
    await until(() => texts().includes("Dispatch keys loads 291 times"));
    expect(writer.socketCloses).toEqual([]);
    expect(batches.reduce((sum, n) => sum + n, 0)).toBe(edits.length);
    expect(Math.max(...batches)).toBeLessThanOrEqual(256);
  });

  it("charges a session for each document connection it opens, by the awareness states sent with it", async () => {
    const into: string[] = [];
    const tight = await logged(into, {
      realtime: { ...FAST_REALTIME, answerCost: { rate: 1, burst: 4_000 }, maxAnswerWaitMs: 1_000 },
    });
    const meta = name("meta");
    try {
      // Someone keeps the document open, with 100 devices present.
      await tight.connect(sameBrowser(facilitator, tight), workshop.id, [meta]);
      const live = tight.realtime.hocuspocus.documents.get(meta)!;
      for (let i = 0; i < 100; i += 1) {
        live.awareness.states.set(500_000 + i, { user: { name: "Guest" }, view: "board" });
        live.awareness.meta.set(500_000 + i, { clock: 1, lastUpdated: Date.now() });
      }
      // Each connection costs 1,000 and 8 a state: two fit in the budget. A device asking for more is told to wait.
      const { token } = await tight.token(await scribe(tight), workshop.id);
      const answers = await openTimes(tight.url, meta, token, 4);
      expect(answers.filter((answer) => answer === "authenticated")).toHaveLength(2);
      expect(answers.filter((answer) => answer === "unavailable")).toHaveLength(2);
      const refused = into.filter((line) =>
        line.includes("Refused a realtime document over its session's sync answer budget"),
      );
      // Logged once, however often it asks.
      expect(refused).toHaveLength(1);
      expect(JSON.parse(refused[0]!)).toMatchObject({ doc: meta });
    } finally {
      await tight.close();
    }
  });
});

describe("slow updates", () => {
  it("are logged without their content, and close the socket past the limit", async () => {
    const into: string[] = [];
    const watched = await logged(into, { realtime: { ...FAST_REALTIME, slowUpdateMs: -1 } });
    const table = name("table", t0);
    try {
      const device = await watched.connect(await scribe(watched), workshop.id, [table]);
      writeEntry(device.doc(table), testEntry(t0, CONTENT));
      await device.applied(table);
      const slow = () => into.filter((line) => line.includes("Applied a slow realtime update"));
      await until(() => slow().length > 0);
      expect(JSON.parse(slow().at(-1)!)).toMatchObject({
        doc: table,
        bytes: expect.any(Number),
        structs: expect.any(Number),
        estimate: expect.any(Number),
        ms: expect.any(Number),
      });
      expect(device.socketCloses).toEqual([]);

      // Past the limit, the socket closes.
      (watched.realtime as unknown as { settings: RealtimeSettings }).settings.maxUpdateMs = -1;
      writeEntry(device.doc(table), testEntry(t0, "Another note"));
      await until(() => device.socketCloses.length > 0);
      expect(device.socketCloses[0]).toEqual({ code: 4029, reason: "too-many-messages" });
      expect(into.join("\n")).not.toContain(CONTENT);
    } finally {
      await watched.close();
    }
  });
});

describe("session expiry", () => {
  /** Makes a session end this many milliseconds from now, as if it had been made to. */
  const expireIn = (where: string, params: unknown[], ms: number) =>
    db.query(`UPDATE sessions SET expires_at = now() + make_interval(secs => ${ms / 1000}) WHERE ${where}`, params);

  it("closes every socket of a session when it ends", async () => {
    const guest = await scribe();
    await expireIn("workshop_id = $1 AND kind = 'guest'", [workshop.id], 2_000);
    const first = await server.connect(guest, workshop.id, [name("table", t0)]);
    const second = await server.connect(guest, workshop.id, [name("meta")]);
    expect(first.socketCloses).toEqual([]);
    await until(() => first.socketCloses.length > 0 && second.socketCloses.length > 0, 5_000);
    expect(first.socketCloses[0]).toEqual({ code: 4001, reason: "session-ended" });
    expect(second.socketCloses[0]).toEqual({ code: 4001, reason: "session-ended" });
  });

  it("keeps the sockets of a staff session that was used before it would have ended", async () => {
    const owner = server.browser();
    const { userId } = await owner.signIn("owner@example.com", "Olga Owner");
    const own = await owner.createWorkshop({ client: "Acme Rail", date: inDays(30), tables: [{ name: "Ops" }] });
    const device = await server.device(owner, own.id);
    // Last seen long ago, so the next request slides the session.
    await db.query("UPDATE sessions SET last_seen_at = now() - interval '1 hour' WHERE user_id = $1", [userId]);
    await expireIn("user_id = $1", [userId], 1_500);
    await device.open(docName({ kind: "meta", workshopId: own.id }));
    expect((await owner.get("/api/me")).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(device.socketCloses).toEqual([]);
  });
});
