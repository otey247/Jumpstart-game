import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessionHandle, sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_RATE_LIMITS } from "../../src/http/rate-limits.ts";
import {
  auditRows,
  errorCode,
  ORIGIN,
  resetDatabase,
  startServer,
  testPool,
  type Browser,
  type CodeJson,
  type TestServer,
  type WorkshopJson,
} from "./helpers.ts";
import { inDays } from "./live.ts";

// A workshop date relative to today, so the purge date never falls in the past.
const WORKSHOP_DATE = inDays(30);

let db: Db;
let server: TestServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let roomCode: CodeJson;

const relaxed = { rateLimits: { join: { max: 1000, timeWindow: 60_000 } } };

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  // Most tests join many times; the join budget has its own test below.
  server = await startServer(db, { overrides: relaxed });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({
    client: "Acme Freight",
    date: WORKSHOP_DATE,
    tables: [{ name: "Ops" }, { name: "Finance" }],
  });
  roomCode = await facilitator.createCode(workshop.id, { kind: "room" });
  server.bridge.reset();
});

const tableOf = (index: number) => workshop.tables[index]!.id;
const handleOf = (browser: Browser) => sessionHandle(sessionIdHash(browser.cookies.get("gt_sid")!));

describe("join preview", () => {
  it("shows the workshop, the role, and the tables before anyone gives a name", async () => {
    const res = await server.browser().post("/api/join/preview", { code: roomCode.code });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      workshop: { id: workshop.id, title: "Acme Freight", date: WORKSHOP_DATE, status: "active" },
      kind: "room",
      role: "participant",
      tableId: null,
      tables: [
        { id: tableOf(0), name: "Ops" },
        { id: tableOf(1), name: "Finance" },
      ],
    });
    expect(res.cookies).toEqual([]);

    const scribe = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: tableOf(1) });
    const typed = scribe.code.toLowerCase().replace("-", " ");
    expect((await server.browser().post("/api/join/preview", { code: typed })).json()).toMatchObject({
      kind: "scribe",
      role: "scribe",
      tableId: tableOf(1),
    });
  });

  it("explains codes that are malformed, unknown, or no longer usable", async () => {
    const preview = (code: unknown) => server.browser().post("/api/join/preview", { code });
    for (const bad of ["ABC", "ABCD-234O", "", 12345678]) {
      const res = await preview(bad);
      expect(res.statusCode, String(bad)).toBe(400);
    }
    expect(errorCode(await preview("ABCD-234O"))).toBe("invalid_code");
    const unknown = await preview("ZZZZ-ZZZZ");
    expect(unknown.statusCode).toBe(404);
    expect(errorCode(unknown)).toBe("code_not_found");

    const expired = await facilitator.createCode(workshop.id, { kind: "room" });
    await db.query("UPDATE join_codes SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    const revoked = await facilitator.createCode(workshop.id, { kind: "room" });
    await facilitator.delete(`/api/workshops/${workshop.id}/codes/${revoked.id}`);
    const usedUp = await facilitator.createCode(workshop.id, { kind: "room", maxUses: 1 });
    await server.browser().join(usedUp.code, "First");

    for (const [code, expected] of [
      [expired, "code_expired"],
      [revoked, "code_revoked"],
      [usedUp, "code_used_up"],
    ] as const) {
      const res = await preview(code.code);
      expect(res.statusCode).toBe(410);
      expect(errorCode(res)).toBe(expected);
    }
  });
});

describe("joining", () => {
  it("creates a participant session that lasts as long as the code", async () => {
    const guest = server.browser();
    const res = await guest.post("/api/join", { code: roomCode.code, displayName: "  Pat\tLee ", tableId: tableOf(1) });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.workshop).toEqual({ id: workshop.id, title: "Acme Freight", date: WORKSHOP_DATE, status: "active" });
    expect(body.principal).toEqual({
      kind: "guest",
      id: `guest:${handleOf(guest)}`,
      workshopId: workshop.id,
      role: "participant",
      tableId: tableOf(1),
      displayName: "Pat Lee",
      expiresAt: roomCode.expiresAt,
    });

    const cookie = res.cookies.find((c) => c.name === "gt_sid")!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
    expect(cookie.maxAge).toBeGreaterThan(0);
    expect((await guest.get("/api/me")).json().principal).toMatchObject({ kind: "guest", displayName: "Pat Lee" });
    expect((await guest.get(`/api/workshops/${workshop.id}`)).json()).toMatchObject({
      workshop: { id: workshop.id, role: "participant", tableId: tableOf(1) },
    });

    const { rows } = await db.query<{ uses: number }>("SELECT uses FROM join_codes WHERE id = $1", [roomCode.id]);
    expect(rows[0]!.uses).toBe(1);
    const audit = (await auditRows(db, workshop.id)).at(-1)!;
    expect(audit).toMatchObject({
      action: "guest.joined",
      actor_kind: "guest",
      detail: { codeId: roomCode.id, kind: "room", tableId: tableOf(1) },
    });
    // Guests' names stay out of the audit trail.
    expect(JSON.stringify(audit)).not.toContain("Pat");
  });

  it("lets participants join without a table, and refuses tables of other workshops", async () => {
    expect((await server.browser().join(roomCode.code, "No table")).tableId).toBeNull();
    const other = await facilitator.createWorkshop();
    const res = await server.browser().post("/api/join", {
      code: roomCode.code,
      displayName: "Wanderer",
      tableId: other.tables[0]!.id,
    });
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe("table_not_found");
  });

  it("binds scribes to their code's table", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: tableOf(0) });
    const scribe = await server.browser().join(code.code, "Sam");
    expect(scribe).toMatchObject({ role: "scribe", tableId: tableOf(0) });
    expect((await server.browser().join(code.code, "Sam again", tableOf(0))).tableId).toBe(tableOf(0));

    const wrong = await server
      .browser()
      .post("/api/join", { code: code.code, displayName: "Sam", tableId: tableOf(1) });
    expect(wrong.statusCode).toBe(400);
    expect(errorCode(wrong)).toBe("wrong_table");
    // A refused join does not use up the code.
    const { rows } = await db.query<{ uses: number }>("SELECT uses FROM join_codes WHERE id = $1", [code.id]);
    expect(rows[0]!.uses).toBe(2);
  });

  it("needs a name", async () => {
    for (const body of [{ code: roomCode.code }, { code: roomCode.code, displayName: " \n " }]) {
      const res = await server.browser().post("/api/join", body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.field).toBe("displayName");
    }
    const long = await server.browser().post("/api/join", { code: roomCode.code, displayName: "x".repeat(500) });
    expect(long.json().principal.displayName).toHaveLength(120);
    const extra = await server
      .browser()
      .post("/api/join", { code: roomCode.code, displayName: "A", role: "facilitator" });
    expect(extra.statusCode).toBe(400);
  });

  it("refuses expired, revoked, and used-up codes", async () => {
    const once = await facilitator.createCode(workshop.id, { kind: "room", maxUses: 1 });
    await server.browser().join(once.code, "First");
    const second = await server.browser().post("/api/join", { code: once.code, displayName: "Second" });
    expect(second.statusCode).toBe(410);
    expect(errorCode(second)).toBe("code_used_up");

    await db.query("UPDATE join_codes SET expires_at = now() - interval '1 second' WHERE id = $1", [roomCode.id]);
    expect(errorCode(await server.browser().post("/api/join", { code: roomCode.code, displayName: "Late" }))).toBe(
      "code_expired",
    );

    const revoked = await facilitator.createCode(workshop.id, { kind: "room" });
    await facilitator.delete(`/api/workshops/${workshop.id}/codes/${revoked.id}`);
    expect(errorCode(await server.browser().post("/api/join", { code: revoked.code, displayName: "Late" }))).toBe(
      "code_revoked",
    );
    expect(errorCode(await server.browser().post("/api/join", { code: "ZZZZ-ZZZZ", displayName: "Lost" }))).toBe(
      "code_not_found",
    );
  });

  it("never lets concurrent joins pass the use cap", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "room", maxUses: 3 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        server.browser().post("/api/join", { code: code.code, displayName: `Guest ${i}` }),
      ),
    );
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 410)).toHaveLength(9);
    expect(results.filter((r) => r.statusCode === 410).every((r) => errorCode(r) === "code_used_up")).toBe(true);
    const { rows } = await db.query<{ uses: number; sessions: number }>(
      `SELECT uses, (SELECT count(*)::int FROM sessions WHERE join_code_id = $1) AS sessions
         FROM join_codes WHERE id = $1`,
      [code.id],
    );
    expect(rows[0]).toEqual({ uses: 3, sessions: 3 });
  });

  it("replaces whatever session the browser had", async () => {
    const browser = server.browser();
    await browser.signIn("switcher@example.com");
    const staffToken = browser.cookies.get("gt_sid")!;
    const staffHandle = handleOf(browser);
    await browser.join(roomCode.code, "Now a guest");
    expect(server.bridge.endedHandles()).toEqual([staffHandle]);
    expect((await browser.get("/api/me")).json().principal).toMatchObject({ kind: "guest" });
    const { rowCount } = await db.query("SELECT 1 FROM sessions WHERE id_hash = $1", [sessionIdHash(staffToken)]);
    expect(rowCount).toBe(0);

    const guestHandle = handleOf(browser);
    await browser.join(roomCode.code, "Joined again");
    expect(server.bridge.endedHandles()).toEqual([staffHandle, guestHandle]);
    const sessions = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sessions WHERE join_code_id = $1", [
      roomCode.id,
    ]);
    expect(sessions.rows[0]!.n).toBe(1);
  });

  it("ends the guest session when the code expires", async () => {
    const guest = server.browser();
    await guest.join(roomCode.code, "Pat");
    await db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE join_code_id = $1", [
      roomCode.id,
    ]);
    expect((await guest.get("/api/me")).json().principal).toBeNull();
    expect((await guest.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(401);
  });
});

describe("joins racing deletions", () => {
  const joinMany = (code: string, count: number) =>
    Array.from({ length: count }, (_, i) => server.browser().post("/api/join", { code, displayName: `Guest ${i}` }));

  it("either finish before a table is deleted or find its code gone", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: tableOf(1) });
    const [deleted, ...joins] = await Promise.all([
      facilitator.delete(`/api/workshops/${workshop.id}/tables/${tableOf(1)}`),
      ...joinMany(code.code, 8),
    ]);
    expect(deleted!.statusCode).toBe(204);
    for (const res of joins) expect([201, 404]).toContain(res.statusCode);
    const left = await db.query("SELECT 1 FROM sessions WHERE workshop_id = $1 AND table_id = $2", [
      workshop.id,
      tableOf(1),
    ]);
    expect(left.rowCount).toBe(0);
  });

  it("either finish before the workshop is deleted or find the code gone", async () => {
    const [deleted, ...joins] = await Promise.all([
      facilitator.delete(`/api/workshops/${workshop.id}`),
      ...joinMany(roomCode.code, 8),
    ]);
    expect(deleted!.statusCode).toBe(204);
    for (const res of joins) expect([201, 404]).toContain(res.statusCode);
    const left = await db.query("SELECT 1 FROM sessions WHERE workshop_id = $1", [workshop.id]);
    expect(left.rowCount).toBe(0);
  });
});

describe("guests changing their settings", () => {
  it("lets participants rename themselves and switch tables", async () => {
    const guest = server.browser();
    await guest.join(roomCode.code, "Pat");
    const renamed = await guest.patch("/api/me", { displayName: "Patricia", tableId: tableOf(0) });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().principal).toMatchObject({ displayName: "Patricia", tableId: tableOf(0) });
    expect((await guest.get("/api/me")).json().principal).toMatchObject({
      displayName: "Patricia",
      tableId: tableOf(0),
    });
    expect((await guest.patch("/api/me", { tableId: tableOf(1) })).json().principal.tableId).toBe(tableOf(1));
    expect((await guest.patch("/api/me", { tableId: null })).json().principal.tableId).toBeNull();

    const missing = await guest.patch("/api/me", { tableId: "t_missing" });
    expect(missing.statusCode).toBe(400);
    expect(errorCode(missing)).toBe("table_not_found");
    expect((await guest.patch("/api/me", { displayName: "" })).statusCode).toBe(400);
    expect((await guest.get("/api/me")).json().principal).toMatchObject({ displayName: "Patricia", tableId: null });
  });

  it("keeps scribes at their table", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: tableOf(0) });
    const scribe = server.browser();
    await scribe.join(code.code, "Sam");
    expect((await scribe.patch("/api/me", { tableId: tableOf(1) })).statusCode).toBe(403);
    expect(
      (await scribe.patch("/api/me", { tableId: tableOf(0), displayName: "Samantha" })).json().principal,
    ).toMatchObject({
      tableId: tableOf(0),
      displayName: "Samantha",
    });
  });

  it("is for guests only", async () => {
    expect((await server.browser().patch("/api/me", { displayName: "Nobody" })).statusCode).toBe(401);
    const staff = await facilitator.patch("/api/me", { displayName: "Staff" });
    expect(staff.statusCode).toBe(403);
    expect(errorCode(staff)).toBe("guest_only");
  });
});

describe("join rate limits", () => {
  it("allows six hundred previews and joins a minute from one address, together", async () => {
    // The budgets' clock stands still, so none of the budget comes back while the test runs.
    const limited = await startServer(db, { overrides: { rateLimits: DEFAULT_RATE_LIMITS, rateLimitClock: () => 0 } });
    try {
      for (let i = 0; i < 300; i++) {
        expect((await limited.browser().post("/api/join/preview", { code: roomCode.code })).statusCode).toBe(200);
      }
      // A join without a name is refused before anyone is let in, so it uses the budget without filling the room.
      for (let i = 0; i < 300; i++) {
        expect((await limited.browser().post("/api/join", { code: roomCode.code, displayName: " " })).statusCode).toBe(
          400,
        );
      }
      const blocked = await limited.browser().post("/api/join/preview", { code: roomCode.code });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toEqual({
        error: { code: "rate_limited", message: "Too many requests from this network. Wait a minute and try again." },
      });
      expect(Number(blocked.headers["retry-after"])).toBe(1);
      expect((await limited.browser().post("/api/join", { code: roomCode.code, displayName: "x" })).statusCode).toBe(
        429,
      );
      // Other routes keep their own budget.
      expect((await limited.browser().get("/api/me")).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("blocks an address after fifty failed code lookups across both routes, and only that address", async () => {
    const limited = await startServer(db, { overrides: { rateLimits: DEFAULT_RATE_LIMITS } });
    try {
      for (let i = 0; i < 25; i++) {
        expect((await limited.browser().post("/api/join/preview", { code: "ZZZZ-ZZZZ" })).statusCode).toBe(404);
        expect((await limited.browser().post("/api/join", { code: "not a code", displayName: "x" })).statusCode).toBe(
          400,
        );
      }
      // A good code from the same address is refused too, without saying whether it was good.
      for (const url of ["/api/join/preview", "/api/join"]) {
        const res = await limited.browser().post(url, { code: roomCode.code, displayName: "x" });
        expect(res.statusCode).toBe(429);
        expect(errorCode(res)).toBe("too_many_attempts");
        expect(Number(res.headers["retry-after"])).toBeGreaterThan(14 * 60);
        expect(res.body).not.toContain(roomCode.code);
      }
      const elsewhere = await limited.app.inject({
        method: "POST",
        url: "/api/join/preview",
        remoteAddress: "198.51.100.7",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ code: roomCode.code }),
      });
      expect(elsewhere.statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("does not count codes that exist but cannot be used", async () => {
    const limited = await startServer(db, {
      overrides: { rateLimits: { ...DEFAULT_RATE_LIMITS, failedJoins: { max: 2, timeWindow: 60_000 } } },
    });
    try {
      const revoked = await facilitator.createCode(workshop.id, { kind: "room" });
      expect((await facilitator.delete(`/api/workshops/${workshop.id}/codes/${revoked.id}`)).statusCode).toBe(204);
      for (let i = 0; i < 3; i++) {
        expect(errorCode(await limited.browser().post("/api/join/preview", { code: revoked.code }))).toBe(
          "code_revoked",
        );
      }
      expect((await limited.browser().post("/api/join/preview", { code: roomCode.code })).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
});
