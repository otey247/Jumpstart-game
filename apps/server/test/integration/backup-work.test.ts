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
