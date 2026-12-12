// When the server gives up on a socket whose device stopped answering (src/realtime/liveness.ts): a device whose
// network drops leaves the room's presence within seconds, while a device that answers late, sits on a slow network,
// or finds the server busy keeps its socket.

import { once } from "node:events";
import type { Duplex } from "node:stream";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import * as decoding from "lib0/decoding";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { docName, writeEntry } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_REALTIME_SETTINGS } from "../../src/realtime/server.ts";
import { ORIGIN, resetDatabase, testConfig, testPool, type Browser, type WorkshopJson } from "./helpers.ts";
import { awarenessMessage, FAST_REALTIME, inDays, LiveServer, message, storedState, testEntry, until } from "./live.ts";

const { answerMs } = DEFAULT_REALTIME_SETTINGS;
/** Liveness on a shorter clock, for what does not need the real timings. */
const QUICK = { pingIntervalMs: 200, answerMs: 500 };

const lines: string[] = [];
const loads = () =>
  lines
    .filter((line) => line.includes('"msg":"Realtime load"'))
    .map((line) => JSON.parse(line) as { [k: string]: unknown });

let db: Db;
let server: LiveServer;
let quick: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let first: Browser;
let second: Browser;
const raws = new Set<RawDevice>();

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: {
      realtime: { ...FAST_REALTIME, loadLogMs: 500 },
      logStream: { write: (line) => void lines.push(line) },
    },
  });
  quick = await LiveServer.start(db, { overrides: { realtime: { ...FAST_REALTIME, ...QUICK } } });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await quick.close();
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({
    client: "Acme Freight",
    date: inDays(30),
    tables: [{ name: "Ops" }, { name: "Finance" }],
  });
  const code = await facilitator.createCode(workshop.id, { kind: "room" });
  first = server.browser();
  await first.join(code.code, "Pat Participant", workshop.tables[0]!.id);
  second = server.browser();
  await second.join(code.code, "Robin Participant", workshop.tables[1]!.id);
});

afterEach(() => {
  for (const raw of raws) raw.close();
  raws.clear();
  server.destroyDevices();
  quick.destroyDevices();
});

/** The same signed-in browser, on another server. */
function on(other: LiveServer, browser: Browser): Browser {
  const copy = other.browser();
  for (const [key, value] of browser.cookies) copy.cookies.set(key, value);
  return copy;
}

const bytesOf = (data: WebSocket.RawData): Uint8Array => {
  const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
};

interface Ping {
  /** When it arrived, and when the device answered it. */
  at: number;
  answeredAt: number | null;
}

/**
 * A device on a bare WebSocket that answers the server's pings as the test plays it: at once, a while later, or
 * never, as a device whose network dropped. Over a slow network, what the server sends reaches it at
 * `linkBytesPerSecond`, and a ping no sooner than what was sent before it. It opens one document and shows itself in
 * the document's awareness.
 */
class RawDevice {
  readonly pings: Ping[] = [];
  readonly clientId: number;
  /** When the socket closed. */
  closedAt: number | null = null;
  /** The largest sync step 2 the server sent, the document as the device lacked it, and when it came. */
  step2Bytes = 0;
  step2At = 0;
  /** Milliseconds it takes to answer a ping, or null once its network has dropped. */
  answerAfterMs: number | null = 0;
  private readonly ydoc = new Y.Doc();
  private readonly awareness = new Awareness(this.ydoc);
  /** When what the server sent so far has crossed the slow network. */
  private arrivedAt = 0;

  private constructor(
    private readonly ws: WebSocket,
    private readonly linkBytesPerSecond: number | null,
  ) {
    this.clientId = this.ydoc.clientID;
    ws.on("ping", (payload) => this.ping(payload));
    ws.on("close", () => (this.closedAt = performance.now()));
    ws.on("message", (data) => this.receive(bytesOf(data)));
  }

  static async open(
    live: LiveServer,
    browser: Browser,
    doc: string,
    linkBytesPerSecond: number | null = null,
  ): Promise<RawDevice> {
    const { token } = await live.token(browser, workshop.id);
    const ws = new WebSocket(live.url, { origin: ORIGIN, autoPong: false });
    const device = new RawDevice(ws, linkBytesPerSecond);
    raws.add(device);
    await once(ws, "open");
    const authenticated = new Promise<void>((resolve, reject) => {
      const answer = (data: WebSocket.RawData) => {
        const decoder = decoding.createDecoder(bytesOf(data));
        if (decoding.readVarString(decoder) !== doc || decoding.readVarUint(decoder) !== 2) return;
        ws.off("message", answer);
        if (decoding.readVarUint(decoder) === 2) resolve();
        else reject(new Error("The device was not let in"));
      };
      ws.on("message", answer);
    });
    ws.send(message(doc, 2, 0, new TextEncoder().encode(token)));
    await authenticated;
    // Other devices ignore a first awareness state, of clock 0; a second one shows the device.
    device.awareness.setLocalState({ view: "board" });
    ws.send(awarenessMessage(doc, encodeAwarenessUpdate(device.awareness, [device.clientId])));
    return device;
  }

  /** Asks for the whole document, as a device that has none of it. */
  sync(doc: string): void {
    this.ws.send(message(doc, 0, 0, Y.encodeStateVector(new Y.Doc())));
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.awareness.destroy();
    this.ydoc.destroy();
    this.ws.terminate();
  }

  private receive(bytes: Uint8Array): void {
    if (this.linkBytesPerSecond !== null) {
      this.arrivedAt =
        Math.max(this.arrivedAt, performance.now()) + (bytes.byteLength * 1000) / this.linkBytesPerSecond;
    }
    const decoder = decoding.createDecoder(bytes);
    decoding.readVarString(decoder);
    if (decoding.readVarUint(decoder) !== 0 || decoding.readVarUint(decoder) !== 1) return;
    const update = decoding.readVarUint8Array(decoder);
    if (update.byteLength <= this.step2Bytes) return;
    this.step2Bytes = update.byteLength;
    this.step2At = performance.now();
  }

  private ping(payload: Buffer): void {
    const now = performance.now();
    const ping: Ping = { at: now, answeredAt: null };
    this.pings.push(ping);
    if (this.answerAfterMs === null) return;
    const answer = () => {
      if (!this.open) return;
      ping.answeredAt = performance.now();
      this.ws.pong(payload);
    };
    const delay = Math.max(this.answerAfterMs, this.arrivedAt - now);
    if (delay > 0) setTimeout(answer, delay);
    else answer();
  }
}

/** A binary WebSocket frame from a client, masked as a client's must be. */
function clientFrame(payload: Uint8Array): Buffer {
  const length = payload.byteLength;
  if (length >= 65_536) throw new Error("Too long for this test");
  const header = length < 126 ? [0x82, 0x80 | length] : [0x82, 0x80 | 126, length >> 8, length & 0xff];
  const mask = [0x5a, 0x17, 0xc3, 0x08];
  return Buffer.from([...header, ...mask, ...payload.map((b, i) => b ^ mask[i % 4]!)]);
}

const presence = async (): Promise<{ total: number }> =>
  (await facilitator.get(`/api/workshops/${workshop.id}/presence`)).json().presence;

describe("a device whose network drops", () => {
  it("leaves the room's presence within 8 seconds, while a device that answers late stays", async () => {
    const meta = docName({ kind: "meta", workshopId: workshop.id });
    const watcher = await server.connect(facilitator, workshop.id, [meta]);
    const dropped = await RawDevice.open(server, first, meta);
    const late = await RawDevice.open(server, second, meta);
    // A phone on a poor network answers every ping a little before the server would give up on it.
    late.answerAfterMs = answerMs - 500;
    const seen = () => watcher.provider(meta).awareness!.getStates();
    await until(() => seen().has(dropped.clientId) && seen().has(late.clientId));
    expect((await presence()).total).toBe(3);
    await until(() => dropped.pings.some((p) => p.answeredAt !== null), 5_000);

    const droppedAt = performance.now();
    dropped.answerAfterMs = null;
    await until(() => !seen().has(dropped.clientId), 15_000);
    const goneAt = performance.now();
    // Every ping that reached it went unanswered for the whole answer time before the server gave up.
    const firstUnanswered = dropped.pings.find((p) => p.at >= droppedAt)!;
    expect(goneAt - firstUnanswered.at).toBeGreaterThan(answerMs - 100);
    // 6 to 8 seconds after the drop, by where it fell between the server's checks; a busy machine adds a little.
    expect(goneAt - droppedAt).toBeLessThan(9_000);
    await until(async () => (await presence()).total === 2);

    // The late device stays: the server keeps pinging it, and it stays in the room.
    await until(() => late.pings.filter((p) => p.answeredAt !== null).length >= 2, 20_000);
    const answered = late.pings.filter((p) => p.answeredAt !== null);
    for (const p of answered) expect(p.answeredAt! - p.at).toBeGreaterThan(answerMs - 1_000);
    const pinged = late.pings.length;
    await until(() => late.pings.length > pinged, 10_000);
    expect(late.closedAt).toBeNull();
    expect(seen().has(late.clientId)).toBe(true);

    // The load line counts the dropped socket, and nothing that tells whose it was.
    await until(() => loads().some((l) => l.droppedSockets === 1), 5_000);
    expect(loads().reduce((sum, l) => sum + (l.droppedSockets as number), 0)).toBe(1);
    const logged = lines.join("\n");
    for (const secret of ["Acme Freight", "Pat Participant", "Robin Participant"]) expect(logged).not.toContain(secret);
    const loadLines = lines.filter((line) => line.includes('"msg":"Realtime load"')).join("\n");
    for (const secret of [workshop.id, meta, "127.0.0.1"]) expect(loadLines).not.toContain(secret);
  });
});

describe("a device that answers", () => {
  it("keeps its socket on a slow network while the data sent ahead of a ping reaches it", async () => {
    const table = docName({ kind: "table", workshopId: workshop.id, tableId: workshop.tables[0]!.id });
    // A document of about 48 KB: three seconds at the slowest speed the server allows for.
    const notes = new Y.Doc();
    notes.transact(() => {
      for (let i = 0; i < 12; i += 1) writeEntry(notes, testEntry(workshop.tables[0]!.id, `${i} ${"x".repeat(3_970)}`));
    });
    const stored = await storedState(db, table);
    const state = Y.encodeStateAsUpdate(notes);
    notes.destroy();
    await db.query(
      `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
      [table, workshop.id, stored ? Y.mergeUpdates([stored, state]) : state],
    );

    // A little faster than that: the ping behind the document is answered about two seconds after it arrives, four
    // times the answer time, where a server that did not count what was ahead of it would have cut the socket.
    const device = await RawDevice.open(quick, on(quick, facilitator), table, 20 * 1024);
    device.sync(table);
    await until(() => device.step2Bytes > 40_000);
    // The first ping after the document reached the device waited behind it.
    await until(() => device.pings.some((p) => p.at >= device.step2At && p.answeredAt !== null), 10_000);
    const behind = device.pings.find((p) => p.at >= device.step2At)!;
    expect(behind.answeredAt! - behind.at).toBeGreaterThan(2 * QUICK.answerMs);
    const pinged = device.pings.length;
    await until(() => device.pings.length > pinged + 2);
    expect(device.closedAt).toBeNull();
  });

  it("keeps its socket when its answer arrived while the server was busy", async () => {
    // The device runs in a thread of its own, so it answers while the server's thread is busy: on the third ping,
    // it has the server's thread kept busy for three times the answer time, and answers meanwhile.
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      const WebSocket = require(workerData.ws);
      const ws = new WebSocket(workerData.url, { origin: workerData.origin, autoPong: false });
      let pings = 0;
      ws.on("ping", (payload) => {
        pings += 1;
        if (pings === 3) {
          parentPort.postMessage("busy");
          setTimeout(() => ws.pong(payload), 50);
        } else ws.pong(payload);
        parentPort.postMessage("ping");
      });
      ws.on("close", () => parentPort.postMessage("close"));
      ws.on("error", () => undefined);
      `,
      {
        eval: true,
        workerData: { ws: createRequire(import.meta.url).resolve("ws"), url: quick.url, origin: ORIGIN },
      },
    );
    let pings = 0;
    let busy = false;
    let closed = false;
    worker.on("message", (event: string) => {
      if (event === "ping") pings += 1;
      if (event === "close") closed = true;
      if (event !== "busy") return;
      const end = performance.now() + 3 * QUICK.answerMs;
      while (performance.now() < end) {
        // The server's thread is busy: the device's answer waits, unread, until it is free.
      }
      busy = true;
    });
    try {
      await until(() => busy);
      await until(() => pings >= 6 || closed);
      expect(closed).toBe(false);
    } finally {
      await worker.terminate();
    }
  });

  it("keeps its socket while a large message from it is still arriving, though it answers no ping", async () => {
    const ws = new WebSocket(quick.url, { origin: ORIGIN, autoPong: false });
    await once(ws, "open");
    let closedAt: number | null = null;
    ws.on("close", () => (closedAt = performance.now()));
    // A 40 KB message over a slow uplink, two seconds long: its pongs would wait behind it. The frame goes out
    // under ws, a piece at a time.
    const raw = (ws as unknown as { _socket: Duplex })._socket;
    const frame = clientFrame(
      message(docName({ kind: "meta", workshopId: workshop.id }), 0, 2, new Uint8Array(40_000)),
    );
    const pieces = 20;
    const cut = (k: number) => Math.floor((k * frame.length) / pieces);
    for (let i = 0; i < pieces; i += 1) {
      raw.write(frame.subarray(cut(i), cut(i + 1)));
      await new Promise((resolve) => setTimeout(resolve, 2_000 / pieces));
    }
    const sentAt = performance.now();
    expect(closedAt).toBeNull();
    // Once nothing more arrives, it is cut like any device that does not answer.
    await until(() => closedAt !== null);
    expect(closedAt! - sentAt).toBeLessThan(QUICK.answerMs + 2 * QUICK.pingIntervalMs + 200);
  });

  it("keeps its socket while it answers pings and sends nothing, past Hocuspocus's own timeout", async () => {
    // A tab whose timers barely run can go minutes without a message, while its browser still answers pings.
    const idleTimeoutMs = 1_500;
    const idle = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, ...QUICK, idleTimeoutMs } },
    });
    try {
      const table = docName({ kind: "table", workshopId: workshop.id, tableId: workshop.tables[0]!.id });
      const device = await RawDevice.open(idle, on(idle, facilitator), table);
      const openedAt = performance.now();
      // Three of Hocuspocus's checks pass, each of which would end a socket silent for longer than its timeout: a
      // wait to show that the socket is not ended.
      await new Promise((resolve) => setTimeout(resolve, 3 * idleTimeoutMs + 500));
      expect(device.closedAt, "the socket stayed open").toBeNull();
      const answered = device.pings.filter((p) => p.at > openedAt && p.answeredAt !== null);
      expect(answered.length, "the device answered the server's pings all along").toBeGreaterThan(10);
    } finally {
      await idle.close();
    }
  });
});
