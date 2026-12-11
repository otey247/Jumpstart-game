import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import { todayUtc } from "../../src/workshops/queries.ts";
import {
  auditRows,
  errorCode,
  resetDatabase,
  startServer,
  testConfig,
  testPool,
  type Browser,
  type TestServer,
} from "./helpers.ts";

let db: Db;
let server: TestServer;
let facilitator: Browser;

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db, { config: testConfig({ ADMIN_EMAILS: "admin@example.com" }) });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fac");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(() => server.bridge.reset());

describe("creating a workshop", () => {
  it("makes the creator a facilitator, with one table and today's date by default", async () => {
    const res = await facilitator.post("/api/workshops", {});
    expect(res.statusCode).toBe(201);
    const workshop = res.json().workshop;
    expect(workshop).toMatchObject({
      title: "",
      date: todayUtc(),
      status: "active",
      role: "facilitator",
      tableIds: [],
      tableId: null,
      viaAdmin: false,
    });
    expect(workshop.id).toMatch(/^ws_[0-9a-z]{16}$/);
    expect(workshop.tables).toEqual([{ id: expect.stringMatching(/^t_[0-9a-z]{16}$/), name: "Table 1", position: 0 }]);
    expect(new Date(workshop.purgeAfter).getTime()).toBe(new Date(`${todayUtc()}T00:00:00Z`).getTime() + 90 * DAY_MS);

    const members = await db.query("SELECT email, role FROM workshop_members WHERE workshop_id = $1", [workshop.id]);
    expect(members.rows).toEqual([{ email: "fac@example.com", role: "facilitator" }]);
    expect(server.bridge.of("onWorkshopCreated")).toEqual([
      [
        { id: workshop.id, client: "", date: todayUtc(), session: "current-state", createdAt: expect.any(String) },
        workshop.tables,
      ],
    ]);
    const audit = await auditRows(db, workshop.id);
    expect(audit).toEqual([
      {
        action: "workshop.created",
        actor_kind: "staff",
        actor_id: expect.any(String),
        actor_label: "fac@example.com",
        detail: { tables: 1, session: "current-state" },
      },
    ]);
  });

  it("takes a client, date, session, and named tables", async () => {
    const date = isoDate(Date.now() - 10 * DAY_MS);
    const workshop = await facilitator.createWorkshop({
      client: "  Acme\nCorp  ",
      date,
      session: "deep-dive",
      tables: [{ name: "North" }, {}, { name: "   " }],
    });
    expect(workshop).toMatchObject({ title: "Acme Corp", date });
    expect(workshop.tables.map((t) => [t.name, t.position])).toEqual([
      ["North", 0],
      ["Table 2", 1],
      ["Table 3", 2],
    ]);
    expect(server.bridge.of("onWorkshopCreated")[0]![0]).toMatchObject({ client: "Acme Corp", session: "deep-dive" });
  });

  it("validates the request", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ date: "2026-02-30" }, "Enter the workshop date as YYYY-MM-DD."],
      [{ date: "1999-01-01" }, "Pick a workshop date in this century."],
      [{ session: "nope" }, "Pick one of the session decks."],
      [{ tables: [] }, "A workshop needs at least one table."],
      [{ tables: Array.from({ length: 51 }, () => ({})) }, "A workshop can have at most 50 tables."],
      [{ client: 42 }, "Enter the client's name as text."],
      [{ owner: "me" }, "The request has a field that is not accepted: owner."],
    ];
    for (const [body, message] of cases) {
      const res = await facilitator.post("/api/workshops", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.message).toBe(message);
    }
    const old = await facilitator.post("/api/workshops", { date: isoDate(Date.now() - 100 * DAY_MS) });
    expect(errorCode(old)).toBe("date_too_old");
  });

  it("is for staff only", async () => {
    expect((await server.browser().post("/api/workshops", {})).statusCode).toBe(401);
    const room = await facilitator.createWorkshop();
    const code = await facilitator.createCode(room.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Guest");
    const res = await guest.post("/api/workshops", {});
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("staff_only");
  });
});

describe("reading workshops", () => {
  it("lists the workshops a user is a member of, and every workshop for admins", async () => {
    const own = await facilitator.createWorkshop({ client: "Mine" });
    const stranger = server.browser();
    await stranger.signIn("stranger@example.com");
    const theirs = await stranger.createWorkshop({ client: "Theirs" });

    const mine = (await facilitator.get("/api/workshops")).json().workshops.map((w: { id: string }) => w.id);
    expect(mine).toContain(own.id);
    expect(mine).not.toContain(theirs.id);

    const admin = server.browser();
    await admin.signIn("admin@example.com");
    const all = (await admin.get("/api/workshops")).json().workshops;
    expect(all.find((w: { id: string }) => w.id === theirs.id)).toMatchObject({ role: "facilitator", viaAdmin: true });
  });

  it("shows a workshop to its members and guests, and hides it from everyone else", async () => {
    const workshop = await facilitator.createWorkshop({ client: "Private" });
    const res = await facilitator.get(`/api/workshops/${workshop.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().workshop).toMatchObject({ id: workshop.id, title: "Private", role: "facilitator" });

    const outsider = server.browser();
    await outsider.signIn("outsider@example.com");
    const hidden = await outsider.get(`/api/workshops/${workshop.id}`);
    expect(hidden.statusCode).toBe(404);
    expect(errorCode(hidden)).toBe("workshop_not_found");
    // A workshop that does not exist looks exactly the same.
    const missing = await outsider.get("/api/workshops/ws_doesnotexist");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual(hidden.json());
    expect((await outsider.get("/api/workshops/not%20an%20id")).statusCode).toBe(404);
    expect((await server.browser().get(`/api/workshops/${workshop.id}`)).statusCode).toBe(401);

    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: workshop.tables[0]!.id });
    const scribe = server.browser();
    await scribe.join(code.code, "Sam");
    expect((await scribe.get(`/api/workshops/${workshop.id}`)).json().workshop).toMatchObject({
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
      tableId: workshop.tables[0]!.id,
    });
    const other = await outsider.createWorkshop();
    expect((await scribe.get(`/api/workshops/${other.id}`)).statusCode).toBe(404);
  });

  it("takes administrator rights away as soon as ADMIN_EMAILS no longer lists the person", async () => {
    const workshop = await facilitator.createWorkshop({ client: "Not theirs" });
    const admin = server.browser();
    await admin.signIn("admin@example.com");
    expect((await admin.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(200);

    // The same session, after a restart with the person removed from ADMIN_EMAILS.
    const restarted = await startServer(db, { config: testConfig({ ADMIN_EMAILS: "" }) });
    try {
      const sameSession = restarted.browser();
      for (const [name, value] of admin.cookies) sameSession.cookies.set(name, value);
      expect((await sameSession.get("/api/me")).json().principal).toMatchObject({
        email: "admin@example.com",
        isAdmin: false,
      });
      expect((await sameSession.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(404);
      expect((await sameSession.patch(`/api/workshops/${workshop.id}`, { status: "archived" })).statusCode).toBe(404);
      const listed = (await sameSession.get("/api/workshops")).json().workshops as Array<{ id: string }>;
      expect(listed.map((w) => w.id)).not.toContain(workshop.id);
    } finally {
      await restarted.close();
    }
  });

  it("audits an administrator's access to a workshop they are not a member of, once an hour", async () => {
    const workshop = await facilitator.createWorkshop({ client: "Watched" });
    const admin = server.browser();
    await admin.signIn("admin@example.com");
    expect((await admin.get(`/api/workshops/${workshop.id}`)).json().workshop.viaAdmin).toBe(true);
    await admin.get(`/api/workshops/${workshop.id}`);
    expect((await admin.patch(`/api/workshops/${workshop.id}`, { status: "archived" })).statusCode).toBe(200);
    const actions = (await auditRows(db, workshop.id)).map((r) => [r.action, r.actor_label]);
    expect(actions).toEqual([
      ["workshop.created", "fac@example.com"],
      ["admin.access", "admin@example.com"],
      ["workshop.archived", "admin@example.com"],
    ]);
  });
});

describe("changing a workshop", () => {
  it("archives and reactivates, telling the realtime server", async () => {
    const workshop = await facilitator.createWorkshop();
    const archived = await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    expect(archived.json().workshop.status).toBe("archived");
    const again = await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    expect(again.statusCode).toBe(200);
    await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "active" });
    expect(server.bridge.of("onWorkshopStatusChanged")).toEqual([
      [workshop.id, true],
      [workshop.id, false],
    ]);
    expect((await auditRows(db, workshop.id)).map((r) => r.action)).toEqual([
      "workshop.created",
      "workshop.archived",
      "workshop.reactivated",
    ]);
  });

  it("moves the purge date up to 365 days after the workshop date", async () => {
    const date = todayUtc();
    const workshop = await facilitator.createWorkshop({ date });
    const later = isoDate(new Date(`${date}T00:00:00Z`).getTime() + 200 * DAY_MS);
    const res = await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: later });
    expect(res.statusCode).toBe(200);
    expect(res.json().workshop.purgeAfter).toBe(`${later}T00:00:00.000Z`);

    const tooLate = isoDate(new Date(`${date}T00:00:00Z`).getTime() + 366 * DAY_MS);
    const refused = await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: tooLate });
    expect(refused.statusCode).toBe(400);
    expect(errorCode(refused)).toBe("purge_date_too_late");
    const past = await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: "2020-01-01" });
    expect(errorCode(past)).toBe("purge_date_past");
    const instant = new Date(Date.now() + 2 * DAY_MS).toISOString();
    expect(
      (await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: instant })).json().workshop.purgeAfter,
    ).toBe(instant);
    expect((await facilitator.patch(`/api/workshops/${workshop.id}`, { purgeAfter: "soon" })).statusCode).toBe(400);
    const audit = (await auditRows(db, workshop.id)).filter((r) => r.action === "workshop.retention_changed");
    expect(audit).toHaveLength(2);
  });

  it("is for facilitators only", async () => {
    const workshop = await facilitator.createWorkshop();
    const scribe = server.browser();
    await scribe.signIn("member-scribe@example.com");
    await facilitator.post(`/api/workshops/${workshop.id}/members`, {
      email: "member-scribe@example.com",
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
    });
    const res = await scribe.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("facilitator_only");
    expect((await scribe.delete(`/api/workshops/${workshop.id}`)).statusCode).toBe(403);
  });
});

describe("deleting a workshop", () => {
  it("deletes everything now, ends guest sessions, and keeps an audit record with the id only", async () => {
    const workshop = await facilitator.createWorkshop({ client: "Doomed" });
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat");
    await db.query("INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, '\\x00')", [
      `ws:${workshop.id}:meta`,
      workshop.id,
    ]);

    const res = await facilitator.delete(`/api/workshops/${workshop.id}`);
    expect(res.statusCode).toBe(204);
    for (const table of ["workshops", "workshop_tables", "workshop_members", "join_codes", "sessions", "documents"]) {
      const column = table === "workshops" ? "id" : "workshop_id";
      const left = await db.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [workshop.id]);
      expect(left.rowCount, table).toBe(0);
    }
    expect(server.bridge.endedHandles()).toHaveLength(1);
    expect(server.bridge.of("onWorkshopDeleted")).toEqual([[workshop.id]]);
    expect((await guest.get("/api/me")).json().principal).toBeNull();
    const audit = await auditRows(db, workshop.id);
    expect(audit.at(-1)).toMatchObject({ action: "workshop.deleted", detail: {} });
    expect(JSON.stringify(audit)).not.toContain("Doomed");
    expect((await facilitator.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(404);
    expect((await facilitator.delete(`/api/workshops/${workshop.id}`)).statusCode).toBe(404);
  });
});
