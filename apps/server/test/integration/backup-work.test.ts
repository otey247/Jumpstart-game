// Backups hold a whole workshop in memory: who may send one is known before its body is read, the server does a
// few at a time (http/work-gate.ts), and a body is held to the values a backup can have before it is parsed.

import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BACKUP_FORMAT, BACKUP_VERSION, GAME_INFO, type Entry, type OfflineBackup } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { BACKUP_JSON_VALUES } from "../../src/routes/backup.ts";
import { errorCode, resetDatabase, testPool, type Browser } from "./helpers.ts";
import { inDays, LiveServer, testEntry, until } from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let scribe: Browser;
let workshopId: string;
let tableId: string;
const MAX_WAIT_MS = 400;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db, { overrides: { backupWork: { slots: 1, maxWaitMs: MAX_WAIT_MS } } });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
  const workshop = await facilitator.createWorkshop({ client: "Harbor Foods", date: inDays(10) });
  workshopId = workshop.id;
  tableId = workshop.tables[0]!.id;
  scribe = server.browser();
  await scribe.join((await facilitator.createCode(workshopId, { kind: "scribe", tableId })).code, "Sam");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await until(() => server.app.ctx.backupWork.load.running === 0);
});

function backupFile(entries: Entry[]): OfflineBackup {
  const now = new Date().toISOString();
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { ...GAME_INFO },
    exportedAt: now,
    workshop: {
      id: "ws_offline",
      client: "Harbor Foods",
      date: inDays(10),
      session: "use-cases",
      challenge: { front: [] },
      tables: [{ id: tableId, name: "Dock", players: [], useCase: [] }],
      entries,
      spotlight: null,
      ui: {},
      createdAt: now,
      updatedAt: now,
    },
  };
}

const cookieOf = (browser: Browser) => [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");

/** A request with a raw JSON body, which the test client would otherwise build itself. */
const rawPost = (url: string, body: string, browser?: Browser) =>
  server.app.inject({
    method: "POST",
    url,
    headers: {
      origin: server.config.appOrigin,
      "content-type": "application/json",
      ...(browser ? { cookie: cookieOf(browser) } : {}),
    },
    payload: body,
  });

interface RawResponse {
  status: number;
  headers: Map<string, string>;
  body: string;
}

const sockets = new Set<net.Socket>();

/**
 * A POST over its own connection that declares `length` bytes of body and sends `first` of them now: the rest
 * follows with `send`, or never. The response is read as soon as the server sends it.
 */
async function slowPost(url: string, length: number, first: string, browser?: Browser, target = server) {
  const socket = net.connect(target.port, "127.0.0.1");
  sockets.add(socket);
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  let raw = "";
  const response = new Promise<RawResponse>((resolve, reject) => {
    const read = () => {
      const end = raw.indexOf("\r\n\r\n");
      if (end === -1) return;
      const [statusLine, ...lines] = raw.slice(0, end).split("\r\n");
      const headers = new Map(
        lines.map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]),
      );
      const body = raw.slice(end + 4);
      if (body.length < Number(headers.get("content-length") ?? 0)) return;
      resolve({ status: Number(statusLine!.split(" ")[1]), headers, body });
    };
    socket.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
      read();
    });
    socket.once("close", () => reject(new Error(`The connection closed before a response: ${raw.slice(0, 200)}`)));
  });
  response.catch(() => undefined);
  socket.write(
    [
      `POST ${url} HTTP/1.1`,
      "host: 127.0.0.1",
      `origin: ${target.config.appOrigin}`,
      "content-type: application/json",
      `content-length: ${length}`,
      ...(browser ? [`cookie: ${cookieOf(browser)}`] : []),
      "",
      first,
    ].join("\r\n"),
  );
  return { response, send: (rest: string) => socket.write(rest), socket };
}

describe("who may send a backup", () => {
  it("is known before the body is read, so a body from anyone else is never parsed", async () => {
    // The body is not JSON: had the server parsed it first, it would answer 400 invalid_json.
    const notJson = "{";
    const anonymous = await rawPost("/api/workshops/import", notJson);
    expect([anonymous.statusCode, errorCode(anonymous)]).toEqual([401, "unauthenticated"]);
    const guest = await rawPost("/api/workshops/import", notJson, scribe);
    expect([guest.statusCode, errorCode(guest)]).toEqual([403, "staff_only"]);

    const merge = `/api/workshops/${workshopId}/import`;
    expect(errorCode(await rawPost(merge, notJson))).toBe("unauthenticated");
    expect(errorCode(await rawPost(merge, notJson, scribe))).toBe("facilitator_only");
    const stranger = server.browser();
    await stranger.signIn("stranger@example.com");
    expect(errorCode(await rawPost(merge, notJson, stranger))).toBe("workshop_not_found");

    const archived = await facilitator.createWorkshop({ client: "Archived Co", date: inDays(10) });
    expect((await facilitator.patch(`/api/workshops/${archived.id}`, { status: "archived" })).statusCode).toBe(200);
    expect(errorCode(await rawPost(`/api/workshops/${archived.id}/import`, notJson, facilitator))).toBe(
      "workshop_archived",
    );
    // The facilitator's own body is read, and refused for what it is.
    expect(errorCode(await rawPost(merge, notJson, facilitator))).toBe("invalid_json");
  });

  it("is answered without waiting for a body the server will not read", { timeout: 10_000 }, async () => {
    const declared = 32 * 1024 * 1024 - 1;
    const first = `{"format":"${BACKUP_FORMAT}","padding":"${"x".repeat(64 * 1024)}`;
    const anonymous = await slowPost("/api/workshops/import", declared, first);
    const refused = await anonymous.response;
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: "unauthenticated" } });

    const guest = await slowPost(`/api/workshops/${workshopId}/import`, declared, first, scribe);
    expect((await guest.response).status).toBe(403);
    // Nobody took a turn for either.
    expect(server.app.ctx.backupWork.load).toEqual({ running: 0, waiting: 0 });
  });
});

describe("backups at once", () => {
  it("runs one at a time here, refuses one that waits too long, and lets a session send one at a time", async () => {
    const note = testEntry(tableId, "Trucks wait two hours at the dock");
    const body = JSON.stringify(backupFile([note]));
    const split = Math.floor(body.length / 2);
    // A merge whose body is half sent holds the one turn while it is read.
    const merge = await slowPost(`/api/workshops/${workshopId}/import`, body.length, body.slice(0, split), facilitator);
    await until(() => server.app.ctx.backupWork.load.running === 1);

    const waited = await scribe.get(`/api/workshops/${workshopId}/export.json`);
    expect([waited.statusCode, errorCode(waited)]).toEqual([503, "busy"]);
    expect(waited.headers["retry-after"]).toBe("60");
    const again = await facilitator.get(`/api/workshops/${workshopId}/export.json`);
    expect([again.statusCode, errorCode(again)]).toEqual([429, "backup_in_progress"]);

    // The scribe waits in line, and its export starts once the merge is answered.
    const queued = scribe.get(`/api/workshops/${workshopId}/export.json`);
    await until(() => server.app.ctx.backupWork.load.waiting === 1);
    merge.send(body.slice(split));
    const merged = await merge.response;
    expect(merged.status).toBe(200);
    expect(JSON.parse(merged.body)).toMatchObject({ added: { tables: 0, entries: 1 } });
    const exported = await queued;
    expect(exported.statusCode).toBe(200);
    expect((exported.json() as OfflineBackup).workshop.entries.map((e) => e.text)).toEqual([note.text]);
  });

  it("gives the turn back when the client leaves, whether it holds the turn or waits for it", async () => {
    const holder = await slowPost(`/api/workshops/${workshopId}/import`, 1_000, "{", facilitator);
    await until(() => server.app.ctx.backupWork.load.running === 1);
    const other = server.browser();
    await other.signIn("other@example.com");
    const waiter = await slowPost("/api/workshops/import", 1_000, "{", other);
    await until(() => server.app.ctx.backupWork.load.waiting === 1);

    waiter.socket.destroy();
    await until(() => server.app.ctx.backupWork.load.waiting === 0);
    holder.socket.destroy();
    await until(() => server.app.ctx.backupWork.load.running === 0);
    expect((await scribe.get(`/api/workshops/${workshopId}/export.json`)).statusCode).toBe(200);
  });
});

describe("a backup's body", () => {
  it("is refused before it is parsed when it holds more values than any backup can", async () => {
    const values = `[${"0,".repeat(BACKUP_JSON_VALUES)}0]`;
    const refused = await rawPost("/api/workshops/import", values, facilitator);
    expect([refused.statusCode, errorCode(refused)]).toEqual([413, "backup_too_large"]);
    const merged = await rawPost(`/api/workshops/${workshopId}/import`, values, facilitator);
    expect([merged.statusCode, errorCode(merged)]).toEqual([413, "backup_too_large"]);
    // It says what a workshop here can hold, not the backup format's higher limits.
    const message = "That backup is too large to import. A workshop can have up to 50 tables and 15,000 notes.";
    expect([refused.json().error.message, merged.json().error.message]).toEqual([message, message]);
    // Other routes keep the default parser: a body that is not a backup is refused for what it says.
    const other = await rawPost(`/api/workshops/${workshopId}/tables`, values.slice(0, 2_001) + "0]", facilitator);
    expect(errorCode(other)).not.toBe("backup_too_large");
  });
});

describe("a backup that stops moving", () => {
  let paced: LiveServer;
  let lead: Browser;
  let other: Browser;
  let largeId: string;
  let smallId: string;
  let guest: Browser;
  const TABLES = 10;

  beforeAll(async () => {
    paced = await LiveServer.start(db, {
      overrides: {
        backupWork: {
          slots: 1,
          maxWaitMs: MAX_WAIT_MS,
          pace: { minBytesPerS: 64 * 1024, windowMs: 400, maxMs: 30_000 },
        },
      },
    });
    lead = paced.browser();
    await lead.signIn("fac@example.com", "Fran Facilitator");
    other = paced.browser();
    await other.signIn("other@example.com");
    // More than a connection's buffers hold between them: a client that reads nothing leaves most of it unsent.
    const tables = Array.from({ length: TABLES }, (_, i) => ({ id: `t_large${i}`, name: `Dock ${i + 1}` }));
    const entries = tables.flatMap((table) =>
      Array.from({ length: 400 }, (_, i) => testEntry(table.id, `${i} ${"The trucks wait at the dock. ".repeat(136)}`)),
    );
    const file = backupFile(entries);
    file.workshop.tables = tables.map((table) => ({ ...table, players: [], useCase: [] }));
    const imported = await lead.post("/api/workshops/import", file as unknown as Record<string, unknown>);
    expect(imported.statusCode).toBe(201);
    largeId = (imported.json() as { workshop: { id: string } }).workshop.id;
    smallId = (await other.createWorkshop({ client: "Pier Nine", date: inDays(10) })).id;
    guest = paced.browser();
    await guest.join((await lead.createCode(largeId, { kind: "scribe", tableId: tables[0]!.id })).code, "Sam");
  }, 60_000);

  afterAll(async () => {
    await paced.close();
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await until(() => paced.app.ctx.backupWork.load.running === 0);
  });

  it("is answered 408 and loses its turn when its body stops arriving", { timeout: 10_000 }, async () => {
    const body = JSON.stringify(backupFile([testEntry(tableId, "Trucks wait two hours at the dock")]));
    const merge = await slowPost(
      `/api/workshops/${smallId}/import`,
      body.length,
      body.slice(0, Math.floor(body.length / 2)),
      other,
      paced,
    );
    const closed = new Promise<void>((resolve) => merge.socket.once("close", () => resolve()));
    await until(() => paced.app.ctx.backupWork.load.running === 1);
    const refused = await merge.response;
    expect(refused.status).toBe(408);
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: "upload_too_slow" } });
    // The connection ends with the answer: the rest of the body has nowhere to go.
    expect(refused.headers.get("connection")).toBe("close");
    await closed;
    await until(() => paced.app.ctx.backupWork.load.running === 0);
    // Nothing of the half-sent backup was added, and the next backup has its turn at once.
    const exported = await other.get(`/api/workshops/${smallId}/export.json`);
    expect(exported.statusCode).toBe(200);
    expect((exported.json() as OfflineBackup).workshop.entries).toEqual([]);
  });

  it("takes a body that arrives slowly but steadily", { timeout: 10_000 }, async () => {
    const note = testEntry(tableId, "Pallets are counted twice");
    const file = backupFile([note]);
    // Padding the server does not read, so the body is long enough to arrive in pieces over several windows.
    const body = JSON.stringify({ ...file, padding: "x".repeat(256 * 1024) });
    // Twelve pieces, 80 ms apart: about a second, so several windows pass, each with more than the pace asks for.
    const piece = Math.ceil(body.length / 12);
    const merge = await slowPost(`/api/workshops/${smallId}/import`, body.length, body.slice(0, piece), other, paced);
    for (let at = piece; at < body.length; at += piece) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      merge.send(body.slice(at, at + piece));
    }
    const merged = await merge.response;
    expect(merged.status).toBe(200);
    expect(JSON.parse(merged.body)).toMatchObject({ added: { entries: 1 } });
  });

  it("keeps its turn until its work is done when the client leaves first", { timeout: 20_000 }, async () => {
    const gate = paced.app.ctx.backupWork;
    const socket = net.connect(paced.port, "127.0.0.1");
    sockets.add(socket);
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
    socket.write(
      [
        `GET /api/workshops/${largeId}/export.json HTTP/1.1`,
        "host: 127.0.0.1",
        `cookie: ${cookieOf(guest)}`,
        "",
        "",
      ].join("\r\n"),
    );
    await until(() => gate.load.running === 1);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.destroy();
    await closed;
    // Reading every table of the workshop takes the server about a second. It hears that the client left within
    // milliseconds, and the turn stays taken all the same: the work still holds the workshop in memory.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(gate.load.running).toBe(1);
    const again = await guest.get(`/api/workshops/${largeId}/export.json`);
    expect([again.statusCode, errorCode(again)]).toEqual([429, "backup_in_progress"]);
    // Once the file is built nobody is there to take it: the turn and the file are let go.
    await until(() => gate.load.running === 0);
    expect(gate.sendingBytes).toBe(0);
    expect((await other.get(`/api/workshops/${smallId}/export.json`)).statusCode).toBe(200);
  });

  it(
    "does not hold the turn while its file waits for a client that stopped reading, and ends that download",
    {
      timeout: 20_000,
    },
    async () => {
      const socket = net.connect(paced.port, "127.0.0.1");
      sockets.add(socket);
      await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
      let head = "";
      let received = 0;
      // The client reads the start of the answer, and then nothing more.
      const started = new Promise<void>((resolve) =>
        socket.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (head.includes("\r\n\r\n")) return;
          head += chunk.toString("latin1");
          if (head.includes("\r\n\r\n")) {
            socket.pause();
            resolve();
          }
        }),
      );
      socket.write(
        [
          `GET /api/workshops/${largeId}/export.json HTTP/1.1`,
          "host: 127.0.0.1",
          `cookie: ${cookieOf(guest)}`,
          "",
          "",
        ].join("\r\n"),
      );
      await started;
      expect(head.startsWith("HTTP/1.1 200")).toBe(true);
      const length = Number(/content-length: (\d+)/i.exec(head)?.[1]);
      expect(length).toBeGreaterThan(12_000_000);

      // Another workshop's backup has its turn at once, and so has a merge.
      const exported = await other.get(`/api/workshops/${smallId}/export.json`);
      expect(exported.statusCode).toBe(200);
      const merged = await other.post(
        `/api/workshops/${smallId}/import`,
        backupFile([testEntry(tableId, "Forklifts share one charger")]) as unknown as Record<string, unknown>,
      );
      expect(merged.statusCode).toBe(200);
      // The same device is still downloading, so it does not start another.
      const again = await guest.get(`/api/workshops/${largeId}/export.json`);
      expect([again.statusCode, errorCode(again)]).toEqual([429, "backup_in_progress"]);

      // The file that nobody reads is let go within a couple of windows, and the device may ask again.
      await until(() => paced.app.ctx.backupWork.sendingBytes === 0);
      const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.resume();
      await ended;
      expect(received).toBeLessThan(length);
      const retried = await guest.get(`/api/workshops/${largeId}/export.json`);
      expect(retried.statusCode).toBe(200);
      expect(retried.rawPayload.length).toBe(length);
    },
  );
});

describe("a stop", () => {
  it("refuses the backups still waiting for a turn, and ends one whose body stops arriving", async () => {
    const stopping = await LiveServer.start(db, {
      overrides: { backupWork: { slots: 1, maxWaitMs: 30_000 }, drainMs: 300 },
    });
    let closing: Promise<void> | undefined;
    try {
      const lead = stopping.browser();
      await lead.signIn("fac@example.com", "Fran Facilitator");
      const other = stopping.browser();
      await other.signIn("other@example.com");
      const workshop = await lead.createWorkshop({ client: "Harbor Foods", date: inDays(10) });
      // A merge whose body is half sent holds the one turn; an import waits in line behind it.
      const holder = await slowPost(`/api/workshops/${workshop.id}/import`, 1_000, "{", lead, stopping);
      await until(() => stopping.app.ctx.backupWork.load.running === 1);
      const queued = other.post("/api/workshops/import", backupFile([]) as unknown as Record<string, unknown>);
      await until(() => stopping.app.ctx.backupWork.load.waiting === 1);

      closing = stopping.close();
      const refused = await queued;
      expect([refused.statusCode, errorCode(refused)]).toEqual([503, "server_restarting"]);
      expect(refused.headers["retry-after"]).toBe("60");
      await expect(holder.response).rejects.toThrow("The connection closed before a response");
      const stuck = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 3_000).unref());
      expect(await Promise.race([closing.then(() => "closed"), stuck])).toBe("closed");
    } finally {
      await (closing ?? stopping.close());
    }
  });
});
