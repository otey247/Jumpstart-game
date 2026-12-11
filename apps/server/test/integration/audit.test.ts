import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import { errorCode, resetDatabase, startServer, testPool, type Browser, type TestServer } from "./helpers.ts";

let db: Db;
let server: TestServer;
let facilitator: Browser;
let facilitatorId: string;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db);
  facilitator = server.browser();
  facilitatorId = (await facilitator.signIn("fac@example.com", "Fran Facilitator")).userId;
});

afterAll(async () => {
  await server.close();
  await db.end();
});

interface AuditEventJson {
  id: number;
  at: string;
  actorKind: string;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  detail: Record<string, unknown>;
}

describe("audit trail", () => {
  it("records what happened without any content people typed", async () => {
    const workshop = await facilitator.createWorkshop({
      client: "Confidential Client Co",
      tables: [{ name: "Table of secrets" }, { name: "Second" }],
    });
    const w = workshop.id;
    const added = (await facilitator.post(`/api/workshops/${w}/tables`, { name: "Hidden agenda" })).json().table;
    await facilitator.patch(`/api/workshops/${w}/tables/${added.id}`, { name: "Renamed agenda" });
    await facilitator.post(`/api/workshops/${w}/members`, {
      email: "scribe@example.com",
      role: "scribe",
      tableIds: [workshop.tables[0]!.id],
    });
    await facilitator.patch(`/api/workshops/${w}/members/scribe@example.com`, { role: "facilitator" });
    await facilitator.delete(`/api/workshops/${w}/members/scribe@example.com`);
    const code = await facilitator.createCode(w, { kind: "room", label: "Wall poster near the window" });
    const guest = server.browser();
    await guest.join(code.code, "Gail Guestname", workshop.tables[0]!.id);
    await guest.patch("/api/me", { displayName: "Gail Renamed" });
    await facilitator.delete(`/api/workshops/${w}/tables/${added.id}`);
    await facilitator.delete(`/api/workshops/${w}/codes/${code.id}`);
    await facilitator.patch(`/api/workshops/${w}`, { status: "archived" });
    await facilitator.patch(`/api/workshops/${w}`, { status: "active" });

    const res = await facilitator.get(`/api/workshops/${w}/audit`);
    expect(res.statusCode).toBe(200);
    const events = res.json().events as AuditEventJson[];
    expect(events.map((e) => e.action).reverse()).toEqual([
      "workshop.created",
      "table.added",
      "member.added",
      "member.changed",
      "member.removed",
      "code.created",
      "guest.joined",
      "table.removed",
      "code.revoked",
      "workshop.archived",
      "workshop.reactivated",
    ]);
    expect(events.at(-1)).toMatchObject({
      actorKind: "staff",
      actorId: facilitatorId,
      actorLabel: "fac@example.com",
      action: "workshop.created",
    });
    expect(events.find((e) => e.action === "guest.joined")).toMatchObject({
      actorKind: "guest",
      actorId: code.id,
      actorLabel: "participant",
    });
    expect(res.json().nextBefore).toBeNull();

    const everything = JSON.stringify((await db.query("SELECT * FROM audit_events WHERE workshop_id = $1", [w])).rows);
    for (const typed of [
      "Confidential Client",
      "Table of secrets",
      "Hidden agenda",
      "Renamed agenda",
      "Wall poster",
      "Gail",
      "Fran",
      code.code,
      code.code.replace("-", ""),
    ]) {
      expect(everything, typed).not.toContain(typed);
    }
  });

  it("pages from newest to oldest", async () => {
    const workshop = await facilitator.createWorkshop();
    for (let i = 0; i < 4; i++) await facilitator.createCode(workshop.id, { kind: "room" });
    const url = `/api/workshops/${workshop.id}/audit`;
    const first = (await facilitator.get(`${url}?limit=2`)).json();
    expect(first.events.map((e: AuditEventJson) => e.action)).toEqual(["code.created", "code.created"]);
    expect(first.nextBefore).toBe(first.events[1].id);
    const second = (await facilitator.get(`${url}?limit=2&before=${first.nextBefore}`)).json();
    expect(second.events).toHaveLength(2);
    expect(second.events[0].id).toBeLessThan(first.nextBefore);
    const third = (await facilitator.get(`${url}?limit=2&before=${second.nextBefore}`)).json();
    expect(third.events.map((e: AuditEventJson) => e.action)).toEqual(["workshop.created"]);
    expect(third.nextBefore).toBeNull();

    for (const bad of ["limit=0", "limit=501", "limit=abc", "before=-1"]) {
      const res = await facilitator.get(`${url}?${bad}`);
      expect(res.statusCode, bad).toBe(400);
      expect(errorCode(res)).toBe("invalid_request");
    }
  });

  it("keeps each workshop's events to its own facilitators", async () => {
    const workshop = await facilitator.createWorkshop();
    const other = server.browser();
    await other.signIn("other@example.com");
    expect((await other.get(`/api/workshops/${workshop.id}/audit`)).statusCode).toBe(404);
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat");
    expect((await guest.get(`/api/workshops/${workshop.id}/audit`)).statusCode).toBe(403);
  });
});
