// Suggestions: participants and scribes send them to a table's private document, where its scribes see them live.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docName, readSuggestions } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_RATE_LIMITS } from "../../src/http/rate-limits.ts";
import {
  auditRows,
  errorCode,
  resetDatabase,
  startServer,
  testPool,
  type Browser,
  type CodeJson,
  type WorkshopJson,
} from "./helpers.ts";
import { inDays, LiveServer, Refused, storedDoc, until } from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let t0: string;
let t1: string;
let roomCode: CodeJson;
let scribe: Browser;
let participant: Browser;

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
    tables: [{ name: "Ops" }, { name: "Finance" }],
  });
  [t0, t1] = workshop.tables.map((t) => t.id) as [string, string];
  roomCode = await facilitator.createCode(workshop.id, { kind: "room" });
  const scribeCode = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t0 });
  scribe = server.browser();
  await scribe.join(scribeCode.code, "Sam Scribe");
  participant = server.browser();
  await participant.join(roomCode.code, "Pat Participant", t0);
});

afterEach(() => {
  server.destroyDevices();
});

const privateDoc = (tableId: string) => docName({ kind: "private", workshopId: workshop.id, tableId });
const send = (browser: Browser, body: Record<string, unknown>) =>
  browser.post(`/api/workshops/${workshop.id}/suggestions`, body);

describe("sending a suggestion", () => {
  it("reaches the scribes of the participant's table at once", async () => {
    const watching = await server.connect(scribe, workshop.id, [privateDoc(t0)]);
    const res = await send(participant, { tableId: t0, kind: "find-out", text: "  Who owns the dock schedule?  " });
    expect(res.statusCode).toBe(201);
    const { suggestion } = res.json();
    expect(suggestion).toEqual({
      id: expect.stringMatching(/^sg_/),
      kind: "find-out",
      text: "Who owns the dock schedule?",
      at: expect.any(String),
      status: "new",
    });
    await until(() => readSuggestions(watching.doc(privateDoc(t0))).length === 1);
    expect(readSuggestions(watching.doc(privateDoc(t0)))).toEqual([
      {
        ...suggestion,
        name: "Pat Participant",
        entryId: null,
        decidedBy: "",
        decidedAt: "",
      },
    ]);
    await until(async () => {
      const stored = await storedDoc(db, privateDoc(t0));
      return stored !== null && readSuggestions(stored).length === 1;
    });
    // Nothing about it goes to the audit trail.
    expect((await auditRows(db, workshop.id)).map((r) => r.action)).not.toContain("suggestion.sent");
    expect(JSON.stringify(await auditRows(db, workshop.id))).not.toContain("dock schedule");
  });

  it("is never readable by participants", async () => {
    const device = await server.device(participant, workshop.id);
    await expect(device.open(privateDoc(t0))).rejects.toThrow(new Refused("no-access"));
  });

  it("goes to the sender's own table: a participant's, a scribe's, or any for facilitators", async () => {
    const elsewhere = await send(participant, { tableId: t1, kind: "parked", text: "Not my table" });
    expect(elsewhere.statusCode).toBe(403);
    expect(errorCode(elsewhere)).toBe("not_your_table");

    const wanderer = server.browser();
    await wanderer.join(roomCode.code, "No Table Yet");
    expect(errorCode(await send(wanderer, { tableId: t0, kind: "parked", text: "Hello" }))).toBe("not_your_table");

    expect(errorCode(await send(scribe, { tableId: t1, kind: "parked", text: "Other table" }))).toBe("not_your_table");
    expect((await send(scribe, { tableId: t0, kind: "parked", text: "From the scribe" })).statusCode).toBe(201);

    const byFacilitator = await send(facilitator, { tableId: t1, kind: "parked", text: "From the front" });
    expect(byFacilitator.statusCode).toBe(201);
    const device = await server.connect(facilitator, workshop.id, [privateDoc(t1)]);
    expect(readSuggestions(device.doc(privateDoc(t1))).map((s) => [s.name, s.text, s.kind])).toEqual([
      ["Fran Facilitator", "From the front", "parked"],
    ]);
  });

  it("is refused for an archived workshop, an unknown table, and an empty or malformed body", async () => {
    expect(errorCode(await send(participant, { tableId: "t_nope", kind: "parked", text: "Hi" }))).toBe(
      "table_not_found",
    );
    expect(errorCode(await send(participant, { tableId: t0, kind: "parked", text: " \n " }))).toBe("invalid_request");
    expect(errorCode(await send(participant, { tableId: t0, kind: "question", text: "Hi" }))).toBe("invalid_request");
    expect(errorCode(await send(participant, { tableId: t0, text: "Hi", extra: 1 }))).toBe("invalid_request");
    expect((await server.browser().post(`/api/workshops/${workshop.id}/suggestions`, {})).statusCode).toBe(401);

    await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    const archived = await send(participant, { tableId: t0, kind: "parked", text: "Too late" });
    expect(archived.statusCode).toBe(409);
    expect(errorCode(archived)).toBe("workshop_archived");
  });

  it("says what went wrong in the words the participant view uses: questions and ideas", async () => {
    const message = (res: { json(): unknown }) => (res.json() as { error: { message: string } }).error.message;
    const refusals = [
      await send(participant, { tableId: t0, kind: "parked", text: " \n " }),
      await send(participant, { tableId: t0, kind: "parked", text: 4 }),
      await send(participant, { tableId: t0, kind: "question", text: "Hi" }),
      await send(participant, { kind: "parked", text: "Hi" }),
      await send(participant, { tableId: t1, kind: "parked", text: "Not my table" }),
    ];
    await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    const archived = await send(participant, { tableId: t0, kind: "parked", text: "Too late" });
    expect(archived.statusCode).toBe(409);
    expect(message(archived)).toBe("This workshop is archived, so it doesn't take questions or ideas anymore.");
    expect(message(refusals[0]!)).toBe("Write your question or idea before you send it.");
    for (const res of [...refusals, archived]) {
      expect(message(res)).toMatch(/question|idea/);
      expect(message(res)).not.toMatch(/suggestion/i);
    }
  });

  it("allows ten a minute per session", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await send(participant, { tableId: t0, kind: "parked", text: `Idea ${i}` })).statusCode).toBe(201);
    }
    const limited = await send(participant, { tableId: t0, kind: "parked", text: "One more" });
    expect(limited.statusCode).toBe(429);
    expect(errorCode(limited)).toBe("rate_limited");
    // Another person at the same table, on the same network, has their own budget.
    const neighbor = server.browser();
    await neighbor.join(roomCode.code, "Nia Neighbor", t0);
    expect((await send(neighbor, { tableId: t0, kind: "parked", text: "Mine" })).statusCode).toBe(201);
    expect(DEFAULT_RATE_LIMITS.suggestions.max).toBe(10);
  });

  it("allows a table a budget of its own, however many sessions send to it", async () => {
    const limited = await startServer(db, {
      overrides: { rateLimits: { ...DEFAULT_RATE_LIMITS, tableSuggestions: { max: 5, timeWindow: 60_000 } } },
    });
    try {
      // Joining again makes a new session, each with ten suggestions a minute of its own.
      const sessions: Browser[] = [];
      for (let i = 0; i < 3; i += 1) {
        const browser = limited.browser();
        await browser.join(roomCode.code, `Pat ${i}`, t0);
        sessions.push(browser);
      }
      const statuses: number[] = [];
      for (const browser of sessions) {
        for (let i = 0; i < 4; i += 1) {
          const res = await browser.post(`/api/workshops/${workshop.id}/suggestions`, {
            tableId: t0,
            kind: "parked",
            text: `Idea ${i}`,
          });
          statuses.push(res.statusCode);
          if (res.statusCode === 429) {
            expect(errorCode(res)).toBe("rate_limited");
            // In the participant view's words, as every other refusal is.
            expect((res.json() as { error: { message: string } }).error.message).toBe(
              "This table has had a lot of questions and ideas just now. Wait a minute and try again.",
            );
          }
        }
      }
      expect(statuses.filter((s) => s === 201)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
      const stored = await storedDoc(db, privateDoc(t0));
      expect(stored && readSuggestions(stored)).toHaveLength(5);
      // Another table keeps its own budget.
      const other = limited.browser();
      await other.join(roomCode.code, "Fin", t1);
      const res = await other.post(`/api/workshops/${workshop.id}/suggestions`, {
        tableId: t1,
        kind: "parked",
        text: "Mine",
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await limited.close();
    }
  });

  it("is stored directly when the app runs without the realtime server", async () => {
    const apiOnly = await startServer(db);
    try {
      const browser = apiOnly.browser();
      for (const [key, value] of participant.cookies) browser.cookies.set(key, value);
      const res = await browser.post(`/api/workshops/${workshop.id}/suggestions`, {
        tableId: t0,
        kind: "find-out",
        text: "Stored without a live server",
      });
      expect(res.statusCode).toBe(201);
      const stored = await storedDoc(db, privateDoc(t0));
      expect(stored && readSuggestions(stored).map((s) => s.text)).toEqual(["Stored without a live server"]);
    } finally {
      await apiOnly.close();
    }
  });
});
