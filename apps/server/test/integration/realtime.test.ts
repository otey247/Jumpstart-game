import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessionHandle, sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import { verifyRealtimeToken } from "../../src/realtime/token.ts";
import {
  errorCode,
  resetDatabase,
  startServer,
  testConfig,
  testPool,
  type Browser,
  type TestServer,
  type WorkshopJson,
} from "./helpers.ts";

let db: Db;
let server: TestServer;
let facilitator: Browser;
let facilitatorId: string;
let workshop: WorkshopJson;
let t0: string;
let t1: string;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db, { config: testConfig({ ADMIN_EMAILS: "admin@example.com" }) });
  facilitator = server.browser();
  facilitatorId = (await facilitator.signIn("fac@example.com")).userId;
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({ tables: [{ name: "One" }, { name: "Two" }] });
  [t0, t1] = workshop.tables.map((t) => t.id) as [string, string];
  server.bridge.reset();
});

interface TokenResponse {
  token: string;
  expiresAt: string;
  grant: { workshopId: string; role: string; tableIds: string[]; archived: boolean };
  docs: Array<{ name: string; access: "read" | "write"; ref: { kind: string; workshopId: string; tableId?: string } }>;
}

async function fetchToken(browser: Browser): Promise<TokenResponse> {
  const res = await browser.get(`/api/workshops/${workshop.id}/realtime-token`);
  expect(res.statusCode).toBe(200);
  return res.json() as TokenResponse;
}

/** Document name → access, for compact comparisons. */
const accessByName = (docs: TokenResponse["docs"]) => Object.fromEntries(docs.map((d) => [d.name, d.access]));
const handleOf = (browser: Browser) => sessionHandle(sessionIdHash(browser.cookies.get("gt_sid")!));

describe("realtime token", () => {
  it("gives facilitators every document with write access, and a ten-minute token", async () => {
    const before = Date.now();
    const body = await fetchToken(facilitator);
    const w = workshop.id;
    expect(body.grant).toEqual({ workshopId: w, role: "facilitator", tableIds: [], archived: false });
    expect(accessByName(body.docs)).toEqual({
      [`ws:${w}:meta`]: "write",
      [`ws:${w}:tables`]: "read",
      [`ws:${w}:live`]: "write",
      [`ws:${w}:t:${t0}`]: "write",
      [`ws:${w}:t:${t0}:p`]: "write",
      [`ws:${w}:t:${t0}:sp`]: "write",
      [`ws:${w}:t:${t1}`]: "write",
      [`ws:${w}:t:${t1}:p`]: "write",
      [`ws:${w}:t:${t1}:sp`]: "write",
    });
    expect(body.docs.find((d) => d.name === `ws:${w}:t:${t1}:sp`)!.ref).toEqual({
      kind: "spotlight",
      workshopId: w,
      tableId: t1,
    });

    const claims = await verifyRealtimeToken(server.config.keys, body.token);
    expect(claims).toEqual({
      sub: `staff:${facilitatorId}`,
      sid: handleOf(facilitator),
      wid: w,
      role: "facilitator",
      tables: [t0, t1],
    });
    const expires = new Date(body.expiresAt).getTime();
    expect(expires).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 600_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  it("gives staff scribes write access to their tables only", async () => {
    await facilitator.post(`/api/workshops/${workshop.id}/members`, {
      email: "scribe@example.com",
      role: "scribe",
      tableIds: [t1],
    });
    const scribe = server.browser();
    const user = await scribe.signIn("scribe@example.com");
    const body = await fetchToken(scribe);
    const w = workshop.id;
    expect(body.grant).toEqual({ workshopId: w, role: "scribe", tableIds: [t1], archived: false });
    expect(accessByName(body.docs)).toEqual({
      [`ws:${w}:meta`]: "read",
      [`ws:${w}:tables`]: "read",
      [`ws:${w}:live`]: "read",
      [`ws:${w}:t:${t0}`]: "read",
      [`ws:${w}:t:${t0}:sp`]: "read",
      [`ws:${w}:t:${t1}`]: "write",
      [`ws:${w}:t:${t1}:p`]: "write",
      [`ws:${w}:t:${t1}:sp`]: "write",
    });
    expect(await verifyRealtimeToken(server.config.keys, body.token)).toMatchObject({
      sub: `staff:${user.userId}`,
      role: "scribe",
      tables: [t1],
    });
  });

  it("gives guest scribes their code's table", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t0 });
    const guest = server.browser();
    await guest.join(code.code, "Sam");
    const body = await fetchToken(guest);
    expect(body.grant).toEqual({ workshopId: workshop.id, role: "scribe", tableIds: [t0], archived: false });
    expect(body.docs.filter((d) => d.access === "write").map((d) => d.name)).toEqual([
      `ws:${workshop.id}:t:${t0}`,
      `ws:${workshop.id}:t:${t0}:p`,
      `ws:${workshop.id}:t:${t0}:sp`,
    ]);
    expect(await verifyRealtimeToken(server.config.keys, body.token)).toEqual({
      sub: `guest:${handleOf(guest)}`,
      sid: handleOf(guest),
      wid: workshop.id,
      role: "scribe",
      tables: [t0],
    });
  });

  it("gives participants read access and never the confidential documents", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat", t0);
    const body = await fetchToken(guest);
    expect(body.grant).toEqual({ workshopId: workshop.id, role: "participant", tableIds: [], archived: false });
    expect(body.docs.every((d) => d.access === "read")).toBe(true);
    expect(body.docs.some((d) => d.ref.kind === "private")).toBe(false);
    expect(body.docs).toHaveLength(7);
    expect((await verifyRealtimeToken(server.config.keys, body.token)).tables).toEqual([]);
  });

  it("makes everything read-only in an archived workshop", async () => {
    await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    const body = await fetchToken(facilitator);
    expect(body.grant.archived).toBe(true);
    expect(body.docs).toHaveLength(9);
    expect(body.docs.every((d) => d.access === "read")).toBe(true);
  });

  it("lists documents of tables added later, and refuses people outside the workshop", async () => {
    const added = (await facilitator.post(`/api/workshops/${workshop.id}/tables`, { name: "Three" })).json().table;
    expect(accessByName((await fetchToken(facilitator)).docs)[`ws:${workshop.id}:t:${added.id}:p`]).toBe("write");

    const outsider = server.browser();
    await outsider.signIn("outsider@example.com");
    const refused = await outsider.get(`/api/workshops/${workshop.id}/realtime-token`);
    expect(refused.statusCode).toBe(404);
    expect(errorCode(refused)).toBe("workshop_not_found");
    expect((await server.browser().get(`/api/workshops/${workshop.id}/realtime-token`)).statusCode).toBe(401);

    const otherCode = await facilitator.createCode((await facilitator.createWorkshop()).id, { kind: "room" });
    const guestElsewhere = server.browser();
    await guestElsewhere.join(otherCode.code, "Elsewhere");
    expect((await guestElsewhere.get(`/api/workshops/${workshop.id}/realtime-token`)).statusCode).toBe(404);
  });

  it("lets administrators in as facilitators, and records it", async () => {
    const admin = server.browser();
    await admin.signIn("admin@example.com");
    const body = await fetchToken(admin);
    expect(body.grant.role).toBe("facilitator");
    const { rows } = await db.query("SELECT 1 FROM audit_events WHERE workshop_id = $1 AND action = 'admin.access'", [
      workshop.id,
    ]);
    expect(rows).toHaveLength(1);
  });
});

describe("presence", () => {
  it("reports the realtime server's counts to facilitators", async () => {
    server.bridge.presenceSnapshot = {
      total: 3,
      byRole: { facilitator: 1, scribe: 1, participant: 1 },
      byTable: { [t0]: { facilitator: 0, scribe: 1, participant: 1 } },
    };
    const res = await facilitator.get(`/api/workshops/${workshop.id}/presence`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ presence: server.bridge.presenceSnapshot });
    expect(server.bridge.of("presence")).toEqual([[workshop.id]]);
  });

  it("is for facilitators only", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t0 });
    const scribe = server.browser();
    await scribe.join(code.code, "Sam");
    const res = await scribe.get(`/api/workshops/${workshop.id}/presence`);
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("facilitator_only");
    expect(server.bridge.of("presence")).toEqual([]);
  });
});
