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

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(() => server.bridge.reset());

const tablesOf = async (workshopId: string) =>
  (await facilitator.get(`/api/workshops/${workshopId}`)).json().workshop.tables as WorkshopJson["tables"];

describe("adding tables", () => {
  it("adds a table at the end with a default name, and rewrites the registry", async () => {
    const workshop = await facilitator.createWorkshop();
    const res = await facilitator.post(`/api/workshops/${workshop.id}/tables`, {});
    expect(res.statusCode).toBe(201);
    expect(res.json().table).toMatchObject({ name: "Table 2", position: 1 });
    expect(res.json().tables).toHaveLength(2);
    expect(server.bridge.of("onTablesChanged")).toEqual([[workshop.id]]);
    const named = await facilitator.post(`/api/workshops/${workshop.id}/tables`, { name: "  Window\tside " });
    expect(named.json().table).toMatchObject({ name: "Window side", position: 2 });
    expect((await auditRows(db, workshop.id)).filter((r) => r.action === "table.added")).toHaveLength(2);
  });

  it("accepts a valid, unused id from the client", async () => {
    const workshop = await facilitator.createWorkshop();
    const res = await facilitator.post(`/api/workshops/${workshop.id}/tables`, { id: "t_offline1", name: "Laptop" });
    expect(res.json().table).toEqual({ id: "t_offline1", name: "Laptop", position: 1 });
    const taken = await facilitator.post(`/api/workshops/${workshop.id}/tables`, { id: "t_offline1", name: "Again" });
    expect(taken.statusCode).toBe(409);
    expect(errorCode(taken)).toBe("table_exists");
    const invalid = await facilitator.post(`/api/workshops/${workshop.id}/tables`, { id: "bad id!", name: "X" });
    expect(invalid.statusCode).toBe(400);
    expect(errorCode(invalid)).toBe("invalid_table_id");
    // Ids are per workshop.
    const other = await facilitator.createWorkshop();
    expect((await facilitator.post(`/api/workshops/${other.id}/tables`, { id: "t_offline1" })).statusCode).toBe(201);
  });

  it("caps a workshop at 50 tables and refuses changes while archived", async () => {
    const workshop = await facilitator.createWorkshop({ tables: Array.from({ length: 50 }, () => ({})) });
    const full = await facilitator.post(`/api/workshops/${workshop.id}/tables`, {});
    expect(errorCode(full)).toBe("too_many_tables");

    const archived = await facilitator.createWorkshop();
    await facilitator.patch(`/api/workshops/${archived.id}`, { status: "archived" });
    const res = await facilitator.post(`/api/workshops/${archived.id}/tables`, {});
    expect(res.statusCode).toBe(409);
    expect(errorCode(res)).toBe("workshop_archived");
  });
});

describe("changing tables", () => {
  it("renames and reorders, renumbering positions", async () => {
    const workshop = await facilitator.createWorkshop({ tables: [{ name: "A" }, { name: "B" }, { name: "C" }] });
    const [a, b, c] = workshop.tables;
    const renamed = await facilitator.patch(`/api/workshops/${workshop.id}/tables/${b!.id}`, { name: "Bee" });
    expect(renamed.json().table).toEqual({ id: b!.id, name: "Bee", position: 1 });

    const moved = await facilitator.patch(`/api/workshops/${workshop.id}/tables/${c!.id}`, { position: 0 });
    expect(moved.json().tables.map((t: { name: string }) => t.name)).toEqual(["C", "A", "Bee"]);
    const last = await facilitator.patch(`/api/workshops/${workshop.id}/tables/${c!.id}`, { position: 99 });
    expect(last.json().tables.map((t: { id: string; position: number }) => [t.id, t.position])).toEqual([
      [a!.id, 0],
      [b!.id, 1],
      [c!.id, 2],
    ]);
    expect(server.bridge.of("onTablesChanged")).toHaveLength(3);

    // Nothing changed, nothing to tell.
    server.bridge.reset();
    await facilitator.patch(`/api/workshops/${workshop.id}/tables/${a!.id}`, { name: "A", position: 0 });
    expect(server.bridge.of("onTablesChanged")).toHaveLength(0);
  });

  it("validates the change", async () => {
    const workshop = await facilitator.createWorkshop();
    const table = workshop.tables[0]!;
    expect(
      (await facilitator.patch(`/api/workshops/${workshop.id}/tables/${table.id}`, { name: " " })).json().error,
    ).toEqual({ code: "invalid_request", message: "Enter a table name.", field: "name" });
    expect(
      (await facilitator.patch(`/api/workshops/${workshop.id}/tables/${table.id}`, { position: -1 })).statusCode,
    ).toBe(400);
    expect(
      (await facilitator.patch(`/api/workshops/${workshop.id}/tables/${table.id}`, { position: 1.5 })).statusCode,
    ).toBe(400);
    const missing = await facilitator.patch(`/api/workshops/${workshop.id}/tables/t_missing`, { name: "X" });
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing)).toBe("table_not_found");
  });
});

describe("removing tables", () => {
  it("removes the table, its documents, its scribe codes, and the scribe sessions bound to it", async () => {
    const workshop = await facilitator.createWorkshop({
      tables: [{ name: "Keep" }, { name: "Drop" }, { name: "Last" }],
    });
    const [keep, drop, last] = workshop.tables;

    const scribeCode = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: drop!.id });
    const scribe = server.browser();
    await scribe.join(scribeCode.code, "Scribe");
    const roomCode = await facilitator.createCode(workshop.id, { kind: "room" });
    const participant = server.browser();
    await participant.join(roomCode.code, "Follower", drop!.id);
    const bystander = server.browser();
    await bystander.join(roomCode.code, "Bystander", keep!.id);

    const staffScribe = server.browser();
    const { userId } = await staffScribe.signIn("staff-scribe@example.com");
    await facilitator.post(`/api/workshops/${workshop.id}/members`, {
      email: "staff-scribe@example.com",
      role: "scribe",
      tableIds: [keep!.id, drop!.id],
    });
    for (const suffix of ["", ":p", ":sp"]) {
      await db.query("INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, '\\x00')", [
        `ws:${workshop.id}:t:${drop!.id}${suffix}`,
        workshop.id,
      ]);
    }
    await db.query("INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, '\\x00')", [
      `ws:${workshop.id}:t:${keep!.id}`,
      workshop.id,
    ]);
    server.bridge.reset();

    const res = await facilitator.delete(`/api/workshops/${workshop.id}/tables/${drop!.id}`);
    expect(res.statusCode).toBe(204);

    expect((await tablesOf(workshop.id)).map((t) => [t.id, t.position])).toEqual([
      [keep!.id, 0],
      [last!.id, 1],
    ]);
    const docs = await db.query<{ name: string }>("SELECT name FROM documents WHERE workshop_id = $1", [workshop.id]);
    expect(docs.rows.map((r) => r.name)).toEqual([`ws:${workshop.id}:t:${keep!.id}`]);
    expect((await db.query("SELECT 1 FROM join_codes WHERE id = $1", [scribeCode.id])).rowCount).toBe(0);

    expect((await scribe.get("/api/me")).json().principal).toBeNull();
    expect((await participant.get("/api/me")).json().principal).toMatchObject({
      displayName: "Follower",
      tableId: null,
    });
    expect((await bystander.get("/api/me")).json().principal).toMatchObject({ tableId: keep!.id });
    const membership = await db.query(
      "SELECT table_ids FROM workshop_members WHERE email = 'staff-scribe@example.com'",
    );
    expect(membership.rows[0]).toEqual({ table_ids: [keep!.id] });

    expect(server.bridge.calls.map((c) => c.hook)).toEqual([
      "onSessionsEnded",
      "onTableDeleted",
      "onTablesChanged",
      "onMemberAccessChanged",
    ]);
    expect(server.bridge.endedHandles()).toHaveLength(1);
    expect(server.bridge.of("onTableDeleted")).toEqual([[workshop.id, drop!.id]]);
    expect(server.bridge.of("onMemberAccessChanged")).toEqual([[workshop.id, userId]]);
    expect((await auditRows(db, workshop.id)).at(-1)).toMatchObject({
      action: "table.removed",
      detail: { tableId: drop!.id, scribeSessionsEnded: 1 },
    });
  });

  it("keeps at least one table", async () => {
    const workshop = await facilitator.createWorkshop();
    const res = await facilitator.delete(`/api/workshops/${workshop.id}/tables/${workshop.tables[0]!.id}`);
    expect(res.statusCode).toBe(409);
    expect(errorCode(res)).toBe("last_table");
    expect((await facilitator.delete(`/api/workshops/${workshop.id}/tables/t_nope`)).statusCode).toBe(404);
  });

  it("is for facilitators only", async () => {
    const workshop = await facilitator.createWorkshop({ tables: [{}, {}] });
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: workshop.tables[0]!.id });
    const scribe = server.browser();
    await scribe.join(code.code, "Scribe");
    const res = await scribe.delete(`/api/workshops/${workshop.id}/tables/${workshop.tables[1]!.id}`);
    expect(res.statusCode).toBe(403);
    expect((await scribe.post(`/api/workshops/${workshop.id}/tables`, {})).statusCode).toBe(403);
  });
});
