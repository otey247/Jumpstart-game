// What waits to be sent to devices, over the whole server (docs/architecture.md, "Realtime", "What waits to be sent"):
// sockets that keep asking for a table and stop reading the answers never take the server past its budget for bytes
// waiting to be sent, and the rest of the room keeps syncing.

import { once } from "node:events";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";
import { docName, readEntries, writeEntry } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { ORIGIN, resetDatabase, testConfig, testPool, type Browser, type WorkshopJson } from "./helpers.ts";
import { FAST_REALTIME, inDays, LiveServer, message, storedState, testEntry, until } from "./live.ts";

/** The server's budget in this test, far below a container's, and a table that fills it 40 times over. */
const BUDGET = 8 * 1024 * 1024;
const PAUSED = 40;
const GRACE_MS = 500;
const NOTES = 50;
const TEXT = 3_990;

const lines: string[] = [];
const logged = (msg: string) => lines.filter((line) => line.includes(`"msg":"${msg}"`));

let db: Db;
let live: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let table: string;
const raws = new Set<WebSocket>();

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  live = await LiveServer.start(db, {
    config: testConfig({ LOG_LEVEL: "info" }),
    overrides: {
      realtime: {
        ...FAST_REALTIME,
        maxQueuedBytes: BUDGET,
        queueCheckMs: 20,
        // A device that has confirmed nothing for half a second is the first to go, not for 2 seconds.
        confirmGraceMs: GRACE_MS,
        loadLogMs: 500,
        // An answer waits for a socket that stopped reading for a second, not the minutes a slow phone may take.
        maxAnswerWaitMs: 1_000,
        slowNetworkBytesPerSecond: 4 * 1024 * 1024,
        // Each device asks ten times a second, where a device would ask for several tables at once.
        step1Messages: { rate: 20, burst: 40 },
      },
      logStream: { write: (line) => void lines.push(line) },
    },
  });
  facilitator = live.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
  workshop = await facilitator.createWorkshop({ client: "Acme Freight", date: inDays(30), tables: [{ name: "Ops" }] });
  const tableId = workshop.tables[0]!.id;
  table = docName({ kind: "table", workshopId: workshop.id, tableId });
  // A table of about 200 KB: each answer to a device that has none of it carries all of it.
  const notes = new Y.Doc();
  notes.transact(() => {
    for (let i = 0; i < NOTES; i += 1) writeEntry(notes, testEntry(tableId, `${i} ${"x".repeat(TEXT)}`));
  });
  const stored = await storedState(db, table);
  const state = Y.encodeStateAsUpdate(notes);
  notes.destroy();
  await db.query(
    `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()`,
    [table, workshop.id, stored ? Y.mergeUpdates([stored, state]) : state],
  );
});

afterEach(() => {
  for (const ws of raws) ws.terminate();
  raws.clear();
  live.destroyDevices();
  lines.length = 0;
});

afterAll(async () => {
  await live.close();
  await db.end();
});

interface ServerSocket {
  ws: WebSocket;
  answerWaits: unknown[];
  liveness: { unconfirmed(): number; unconfirmedFor(now: number): number };
}
const socketsOf = () => (live.realtime as unknown as { sockets: Set<ServerSocket> }).sockets;

/**
 * What waits to be sent to all of the server's sockets now: what the server wrote and the devices have not confirmed,
 * which counts what the operating system holds for each socket too.
 */
function queued(): number {
  let total = 0;
  for (const entry of socketsOf()) total += Math.max(entry.ws.bufferedAmount, entry.liveness.unconfirmed());
  return total;
}

/** Sockets the server holds open. */
const serverSockets = (): number => socketsOf().size;

/** Whether a message from the server is the answer to a sync step 1: a sync step 2. */
function isAnswer(data: Buffer): boolean {
  const decoder = decoding.createDecoder(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  decoding.readVarString(decoder);
  return decoding.readVarUint(decoder) === 0 && decoding.readVarUint(decoder) === 1;
}

/** A participant's raw socket that opens the table, asks for all of it, and never reads what comes back. */
async function pausedDevice(code: string, n: number): Promise<WebSocket> {
  const guest = live.browser();
  await guest.join(code, `Guest ${n}`, workshop.tables[0]!.id);
  const { token } = await live.token(guest, workshop.id);
  const ws = new WebSocket(live.url, { origin: ORIGIN });
  raws.add(ws);
  ws.on("error", () => undefined);
  await once(ws, "open");
  (ws as unknown as { _socket: { pause(): void } })._socket.pause();
  ws.send(message(table, 2, 0, new TextEncoder().encode(token)));
  return ws;
}

/** Sync step 1 with an empty state vector: the answer is the whole table. */
const askForEverything = () => message(table, 0, 0, Y.encodeStateVector(new Y.Doc()));

describe("bytes waiting to be sent", () => {
  it("stay within the server's budget while devices that stopped reading keep asking, and the room keeps syncing", async () => {
    const reader = await live.connect(facilitator, workshop.id, [table]);
    const writer = await live.connect(facilitator, workshop.id, [table]);
    const answer = Y.encodeStateAsUpdate(reader.doc(table)).byteLength;
    expect(answer).toBeGreaterThan(NOTES * TEXT);

    const { code } = await facilitator.createCode(workshop.id, { kind: "room" });
    const paused: WebSocket[] = [];
    for (let n = 0; n < PAUSED; n += 1) paused.push(await pausedDevice(code, n));

    // Every paused device asks for the whole table ten times a second, within its sync step 1 budget, for 4 seconds.
    let peak = 0;
    const sample = setInterval(() => (peak = Math.max(peak, queued())), 5);
    const ask = setInterval(() => {
      for (const ws of paused) if (ws.readyState === WebSocket.OPEN) ws.send(askForEverything());
    }, 100);
    try {
      for (const ws of paused) ws.send(askForEverything());
      const until4s = Date.now() + 4_000;
      let written = 0;
      while (Date.now() < until4s && peak <= BUDGET + answer) {
        // Meanwhile a facilitator logs notes, and the other facilitator's device receives each one.
        const note = testEntry(workshop.tables[0]!.id, `Written while devices stopped reading ${written}`);
        writeEntry(writer.doc(table), note);
        written += 1;
        const home = { tableId: workshop.tables[0]!.id, confidential: false };
        await until(() => readEntries(reader.doc(table), home).some((e) => e.id === note.id), 3_000);
      }
    } finally {
      clearInterval(ask);
      clearInterval(sample);
    }
    expect(peak, "what waited to be sent stayed within the budget, plus one answer").toBeLessThanOrEqual(
      BUDGET + answer,
    );
    // The server closed the sockets holding the most, and those whose answers waited on a socket that did not read.
    await until(() => serverSockets() === 2, 10_000);
    expect(logged("Closed the realtime sockets with the most waiting to be sent").length).toBeGreaterThan(0);
    await until(() => logged("Realtime load").some((line) => JSON.parse(line).shedSockets > 0));
    const load = logged("Realtime load").map((line) => JSON.parse(line) as Record<string, number>);
    expect(Math.max(...load.map((l) => l.peakQueuedBytes!))).toBeGreaterThan(0);
    expect(Math.max(...load.map((l) => l.peakQueuedBytes!))).toBeLessThanOrEqual(BUDGET + answer);
    // The room's devices stayed connected throughout.
    expect(reader.socketCloses).toEqual([]);
    expect(writer.socketCloses).toEqual([]);
  });

  it("wait for a device that stops reading for a moment, and each answer reaches it once it reads again", async () => {
    const { code } = await facilitator.createCode(workshop.id, { kind: "room" });
    const ws = await pausedDevice(code, 99);
    const answers: number[] = [];
    ws.on("message", (data: Buffer) => {
      if (isAnswer(data)) answers.push(data.byteLength);
    });
    const ASKS = 30;
    for (let n = 0; n < ASKS; n += 1) ws.send(askForEverything());
    // The answers that do not fit wait: the socket holds the rest, at most the mark and one answer.
    const entry = (await until(() => [...socketsOf()].find((socket) => socket.answerWaits.length > 0)))!;
    expect(entry.liveness.unconfirmed()).toBeLessThanOrEqual(1024 * 1024 + 2 * NOTES * (TEXT + 200));
    (ws as unknown as { _socket: { resume(): void } })._socket.resume();
    await until(() => answers.length === ASKS, 10_000);
    expect(new Set(answers).size, "every answer carried the whole table").toBe(1);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(logged("Closed a realtime socket that stopped reading")).toEqual([]);
  });

  it("cut the devices that stopped reading a while ago before one that was sent more a moment ago", async () => {
    const { code } = await facilitator.createCode(workshop.id, { kind: "room" });
    const probe = await live.connect(facilitator, workshop.id, [table]);
    const answer = Y.encodeStateAsUpdate(probe.doc(table)).byteLength;
    live.destroyDevices();
    await until(() => serverSockets() === 0);
    // Enough devices that stopped reading, each holding one answer, that the third answer to one more device passes
    // the budget: by then that device holds two, more than any of them, and its third is not one that waits its turn.
    expect(2 * answer).toBeLessThan(1024 * 1024);
    const stopped = Math.floor(BUDGET / answer) - 2;
    for (let n = 0; n < stopped; n += 1) (await pausedDevice(code, 200 + n)).send(askForEverything());
    await until(() => {
      const now = performance.now();
      const sockets = [...socketsOf()];
      return (
        sockets.length === stopped &&
        sockets.every((s) => s.liveness.unconfirmed() >= answer && s.liveness.unconfirmedFor(now) > GRACE_MS)
      );
    });
    expect(logged("Closed the realtime sockets with the most waiting to be sent")).toEqual([]);

    // One more device asks for the table eight times, and takes a moment to start reading.
    const before = serverSockets();
    const recent = await pausedDevice(code, 299);
    const answers: number[] = [];
    recent.on("message", (data: Buffer) => {
      if (isAnswer(data)) answers.push(data.byteLength);
    });
    for (let n = 0; n < 8; n += 1) recent.send(askForEverything());
    await until(() => logged("Closed the realtime sockets with the most waiting to be sent").length > 0);
    (recent as unknown as { _socket: { resume(): void } })._socket.resume();
    await until(() => answers.length === 8, 10_000);
    expect(recent.readyState).toBe(WebSocket.OPEN);
    const cut = JSON.parse(logged("Closed the realtime sockets with the most waiting to be sent")[0]!) as {
      sockets: number;
    };
    expect(cut.sockets).toBeGreaterThan(0);
    expect(serverSockets()).toBeLessThanOrEqual(before + 1 - cut.sockets);
  });

  it("count what the operating system holds for a device: one that reads nothing is written the mark and an answer", async () => {
    const { code } = await facilitator.createCode(workshop.id, { kind: "room" });
    const ws = await pausedDevice(code, 100);
    const answer = NOTES * (TEXT + 200);
    for (let n = 0; n < 30; n += 1) ws.send(askForEverything());
    const entry = (await until(() => [...socketsOf()].find((socket) => socket.answerWaits.length > 0)))!;
    // The operating system takes megabytes for a socket before the server sees anything wait, so the server counts
    // what it wrote and the device has not confirmed. Asking again changes nothing while the device reads nothing.
    const written = () => (entry.ws as unknown as { _socket: { bytesWritten: number } })._socket.bytesWritten;
    for (let n = 0; n < 10; n += 1) ws.send(askForEverything());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(written()).toBeLessThanOrEqual(1024 * 1024 + 2 * answer);
  });
});
