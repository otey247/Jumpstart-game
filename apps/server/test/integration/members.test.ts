import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import {
  auditRows,
  errorCode,
  resetDatabase,
  startServer,
  testPool,
  type Browser,
  type TestServer,
  type WorkshopJson,
} from "./helpers.ts";

let db: Db;
let server: TestServer;
let facilitator: Browser;
let workshop: WorkshopJson;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fac");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({ tables: [{ name: "One" }, { name: "Two" }] });
  server.bridge.reset();
});

const membersUrl = () => `/api/workshops/${workshop.id}/members`;

describe("adding members", () => {
  it("adds staff by email with a role and tables, pending until they sign in", async () => {
    const table = workshop.tables[0]!;
    const res = await facilitator.post(membersUrl(), {
      email: "New@Example.com",
      role: "scribe",
      tableIds: [table.id, table.id],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().member).toMatchObject({
      email: "new@example.com",
      userId: null,
      name: null,
      role: "scribe",
      tableIds: [table.id],
      pending: true,
    });
    expect(server.bridge.of("onMemberAccessChanged")).toEqual([]);

    const list = (await facilitator.get(membersUrl())).json().members;
    expect(list.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual([
      ["fac@example.com", "facilitator"],
      ["new@example.com", "scribe"],
    ]);
    expect(list[0]).toMatchObject({ name: "Fac", pending: false });
    expect((await auditRows(db, workshop.id)).at(-1)).toMatchObject({
      action: "member.added",
      detail: { email: "new@example.com", role: "scribe", tableIds: [table.id] },
    });
  });

  it("binds people who have signed in before right away", async () => {
    const known = server.browser();
    const { userId } = await known.signIn("known@example.com", "Known");
    const res = await facilitator.post(membersUrl(), {
      email: "known@example.com",
      role: "facilitator",
      tableIds: ["x"],
    });
    expect(res.json().member).toMatchObject({ userId, name: "Known", pending: false, tableIds: [] });
    expect(server.bridge.of("onMemberAccessChanged")).toEqual([[workshop.id, userId]]);
    expect((await known.get(`/api/workshops/${workshop.id}`)).json().workshop.role).toBe("facilitator");
  });

  it("binds a pending membership when the person first signs in", async () => {
    await facilitator.post(membersUrl(), {
      email: "later@example.com",
      role: "scribe",
      tableIds: [workshop.tables[1]!.id],
    });
    const later = server.browser();
    const principal = await later.signIn("Later@example.com");
    const row = await db.query("SELECT user_id FROM workshop_members WHERE email = 'later@example.com'");
    expect(row.rows[0]).toEqual({ user_id: principal.userId });
    expect((await later.get(`/api/workshops/${workshop.id}`)).json().workshop).toMatchObject({
      role: "scribe",
      tableIds: [workshop.tables[1]!.id],
    });
  });

  it("validates the request", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ email: "nope", role: "scribe" }, 400, "invalid_request"],
      [{ email: "a@example.com", role: "owner" }, 400, "invalid_request"],
      [{ email: "a@example.com", role: "scribe" }, 400, "tables_required"],
      [{ email: "a@example.com", role: "scribe", tableIds: ["t_unknown"] }, 400, "table_not_found"],
      [{ email: "FAC@example.com", role: "scribe", tableIds: [workshop.tables[0]!.id] }, 409, "member_exists"],
    ];
    for (const [body, status, code] of cases) {
      const res = await facilitator.post(membersUrl(), body);
      expect(res.statusCode, JSON.stringify(body)).toBe(status);
      expect(errorCode(res)).toBe(code);
    }
  });
});

describe("changing and removing members", () => {
  it("changes a role and tables, and reconnects the person's realtime sessions", async () => {
    const person = server.browser();
    const { userId } = await person.signIn("change@example.com");
    await facilitator.post(membersUrl(), {
      email: "change@example.com",
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
    });
    server.bridge.reset();

    const moved = await facilitator.patch(`${membersUrl()}/change%40example.com`, {
      tableIds: [workshop.tables[1]!.id],
    });
    expect(moved.json().member).toMatchObject({ role: "scribe", tableIds: [workshop.tables[1]!.id] });
    const promoted = await facilitator.patch(`${membersUrl()}/CHANGE@example.com`, { role: "facilitator" });
    expect(promoted.json().member).toMatchObject({ role: "facilitator", tableIds: [] });
    expect(server.bridge.of("onMemberAccessChanged")).toEqual([
      [workshop.id, userId],
      [workshop.id, userId],
    ]);
    const unchanged = await facilitator.patch(`${membersUrl()}/change@example.com`, { role: "facilitator" });
    expect(unchanged.statusCode).toBe(200);
    expect(server.bridge.of("onMemberAccessChanged")).toHaveLength(2);
    const demoted = await facilitator.patch(`${membersUrl()}/change@example.com`, { role: "scribe" });
    expect(errorCode(demoted)).toBe("tables_required");
    expect((await auditRows(db, workshop.id)).filter((r) => r.action === "member.changed")).toHaveLength(2);
  });

  it("never leaves a workshop without a facilitator", async () => {
    const demote = await facilitator.patch(`${membersUrl()}/fac@example.com`, {
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
    });
    expect(demote.statusCode).toBe(409);
    expect(errorCode(demote)).toBe("last_facilitator");
    const remove = await facilitator.delete(`${membersUrl()}/fac@example.com`);
    expect(remove.statusCode).toBe(409);
    expect(errorCode(remove)).toBe("last_facilitator");

    // With a second facilitator, the first can step down.
    await facilitator.post(membersUrl(), { email: "second@example.com", role: "facilitator" });
    expect((await facilitator.delete(`${membersUrl()}/fac@example.com`)).statusCode).toBe(204);
    expect((await facilitator.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(404);
  });

  it("removes a member, who then loses access", async () => {
    const person = server.browser();
    const { userId } = await person.signIn("leaving@example.com");
    await facilitator.post(membersUrl(), { email: "leaving@example.com", role: "facilitator" });
    expect((await person.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(200);
    server.bridge.reset();
    expect((await facilitator.delete(`${membersUrl()}/leaving@example.com`)).statusCode).toBe(204);
    expect((await person.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(404);
    expect(server.bridge.of("onMemberAccessChanged")).toEqual([[workshop.id, userId]]);
    expect((await facilitator.delete(`${membersUrl()}/leaving@example.com`)).statusCode).toBe(404);
    expect((await auditRows(db, workshop.id)).at(-1)).toMatchObject({
      action: "member.removed",
      detail: { email: "leaving@example.com", role: "facilitator" },
    });
  });

  it("is for facilitators only", async () => {
    const scribe = server.browser();
    await scribe.signIn("just-a-scribe@example.com");
    await facilitator.post(membersUrl(), {
      email: "just-a-scribe@example.com",
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
    });
    expect((await scribe.get(membersUrl())).statusCode).toBe(403);
    expect((await scribe.post(membersUrl(), { email: "x@example.com", role: "facilitator" })).statusCode).toBe(403);
    expect((await scribe.delete(`${membersUrl()}/fac@example.com`)).statusCode).toBe(403);
  });
});
