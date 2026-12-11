import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessionHandle, sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import {
  auditRows,
  errorCode,
  ORIGIN,
  resetDatabase,
  SECRET,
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
let workshop: WorkshopJson;

const HOUR_MS = 60 * 60 * 1000;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db, { config: testConfig({ CODE_TTL_HOURS: "48" }) });
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({ tables: [{ name: "One" }, { name: "Two" }] });
  server.bridge.reset();
});

const codesUrl = () => `/api/workshops/${workshop.id}/codes`;

describe("creating codes", () => {
  it("creates a room code with the default lifetime, and shows it with its join link", async () => {
    const before = Date.now();
    const res = await facilitator.post(codesUrl(), { kind: "room", label: " Front\nboard ", maxUses: 40 });
    expect(res.statusCode).toBe(201);
    const code = res.json().code;
    expect(code).toMatchObject({
      kind: "room",
      tableId: null,
      label: "Front board",
      maxUses: 40,
      uses: 0,
      state: "active",
    });
    expect(code.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
    expect(code.joinUrl).toBe(`${ORIGIN}/join#code=${code.code}`);
    const expires = new Date(code.expiresAt).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 48 * HOUR_MS);
    expect(expires).toBeLessThanOrEqual(Date.now() + 48 * HOUR_MS);

    // Stored as an HMAC and a ciphertext, never as text.
    const { rows } = await db.query<{ code_hmac: Buffer; code_enc: Buffer }>(
      "SELECT code_hmac, code_enc FROM join_codes WHERE id = $1",
      [code.id],
    );
    const plain = code.code.replace("-", "");
    expect(rows[0]!.code_hmac.toString("latin1")).not.toContain(plain);
    expect(rows[0]!.code_enc.toString("latin1")).not.toContain(plain);

    const audit = (await auditRows(db, workshop.id)).at(-1)!;
    expect(audit).toMatchObject({
      action: "code.created",
      detail: { codeId: code.id, kind: "room", tableId: null, maxUses: 40 },
    });
    expect(JSON.stringify(audit)).not.toContain(plain);
    expect(JSON.stringify(audit)).not.toContain(code.code);
  });

  it("creates scribe codes for one table", async () => {
    const table = workshop.tables[1]!;
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: table.id });
    expect(code).toMatchObject({ kind: "scribe", tableId: table.id });
    const missingTable = await facilitator.post(codesUrl(), { kind: "scribe" });
    expect(errorCode(missingTable)).toBe("table_required");
    const unknownTable = await facilitator.post(codesUrl(), { kind: "scribe", tableId: "t_unknown" });
    expect(errorCode(unknownTable)).toBe("table_not_found");
    const roomWithTable = await facilitator.post(codesUrl(), { kind: "room", tableId: table.id });
    expect(roomWithTable.statusCode).toBe(400);
  });

  it("keeps expiry in the future and within the workshop's retention", async () => {
    const soon = new Date(Date.now() + HOUR_MS).toISOString();
    expect((await facilitator.createCode(workshop.id, { kind: "room", expiresAt: soon })).expiresAt).toBe(soon);
    const past = await facilitator.post(codesUrl(), {
      kind: "room",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(past.json().error).toMatchObject({ code: "invalid_request", field: "expiresAt" });
    const beyond = new Date(new Date(workshop.purgeAfter).getTime() + HOUR_MS).toISOString();
    expect(errorCode(await facilitator.post(codesUrl(), { kind: "room", expiresAt: beyond }))).toBe(
      "expires_after_purge",
    );
    expect((await facilitator.post(codesUrl(), { kind: "room", expiresAt: "tomorrow" })).statusCode).toBe(400);

    // The default lifetime is cut short by an earlier purge date.
    const purgeSoon = new Date(Date.now() + 2 * HOUR_MS);
    await db.query("UPDATE workshops SET purge_after = $2 WHERE id = $1", [workshop.id, purgeSoon]);
    const clamped = await facilitator.createCode(workshop.id, { kind: "room" });
    expect(new Date(clamped.expiresAt).getTime()).toBe(purgeSoon.getTime());
  });

  it("validates the use cap", async () => {
    for (const maxUses of [0, -1, 1.5, 10_001, "5"]) {
      expect((await facilitator.post(codesUrl(), { kind: "room", maxUses })).statusCode, String(maxUses)).toBe(400);
    }
    expect((await facilitator.createCode(workshop.id, { kind: "room", maxUses: null })).maxUses).toBeNull();
  });
});

describe("listing codes", () => {
  it("shows every code with its plain text, link, uses, and state", async () => {
    const active = await facilitator.createCode(workshop.id, { kind: "room", maxUses: 1 });
    const revoked = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: workshop.tables[0]!.id });
    await facilitator.delete(`${codesUrl()}/${revoked.id}`);
    const expired = await facilitator.createCode(workshop.id, { kind: "room" });
    await db.query("UPDATE join_codes SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);
    await server.browser().join(active.code, "Pat");

    const codes = (await facilitator.get(codesUrl())).json().codes as Array<Record<string, unknown>>;
    const byId = Object.fromEntries(codes.map((c) => [c.id, c]));
    expect(byId[active.id]).toMatchObject({ code: active.code, joinUrl: active.joinUrl, uses: 1, state: "used_up" });
    expect(byId[revoked.id]).toMatchObject({ code: revoked.code, state: "revoked", revokedAt: expect.any(String) });
    expect(byId[expired.id]).toMatchObject({ state: "expired" });
  });

  it("still shows codes made before a secret rotation", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const rotated = await startServer(db, {
      config: testConfig({ APP_SECRET: Buffer.alloc(32, 9).toString("base64"), APP_SECRET_PREVIOUS: SECRET }),
    });
    try {
      const browser = rotated.browser();
      await browser.signIn("fac@example.com");
      const listed = (await browser.get(codesUrl())).json().codes.find((c: { id: string }) => c.id === code.id);
      expect(listed.code).toBe(code.code);
      // And the code still works for joining.
      expect((await rotated.browser().join(code.code, "After rotation")).role).toBe("participant");
    } finally {
      await rotated.close();
    }
  });

  it("is for facilitators only", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: workshop.tables[0]!.id });
    const scribe = server.browser();
    await scribe.join(code.code, "Scribe");
    expect((await scribe.get(codesUrl())).statusCode).toBe(403);
    expect((await scribe.post(codesUrl(), { kind: "room" })).statusCode).toBe(403);
    expect((await scribe.delete(`${codesUrl()}/${code.id}`)).statusCode).toBe(403);
  });
});

describe("revoking codes", () => {
  it("ends every session created with the code and closes their connections", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const first = server.browser();
    const second = server.browser();
    await first.join(code.code, "One");
    await second.join(code.code, "Two");
    const handles = [first, second].map((b) => sessionHandle(sessionIdHash(b.cookies.get("gt_sid")!)));
    const other = await facilitator.createCode(workshop.id, { kind: "room" });
    const unaffected = server.browser();
    await unaffected.join(other.code, "Three");
    server.bridge.reset();

    const res = await facilitator.delete(`${codesUrl()}/${code.id}`);
    expect(res.statusCode).toBe(204);
    expect(server.bridge.endedHandles().sort()).toEqual(handles.sort());
    expect((await first.get("/api/me")).json().principal).toBeNull();
    expect((await second.get(`/api/workshops/${workshop.id}`)).statusCode).toBe(401);
    expect((await unaffected.get("/api/me")).json().principal).toMatchObject({ displayName: "Three" });

    const join = await server.browser().post("/api/join", { code: code.code, displayName: "Late" });
    expect(join.statusCode).toBe(410);
    expect(errorCode(join)).toBe("code_revoked");

    // Revoking twice is harmless and recorded once.
    expect((await facilitator.delete(`${codesUrl()}/${code.id}`)).statusCode).toBe(204);
    expect((await auditRows(db, workshop.id)).filter((r) => r.action === "code.revoked")).toEqual([
      expect.objectContaining({ detail: { codeId: code.id } }),
    ]);
  });

  it("only revokes codes of this workshop", async () => {
    const otherWorkshop = await facilitator.createWorkshop();
    const code = await facilitator.createCode(otherWorkshop.id, { kind: "room" });
    const res = await facilitator.delete(`${codesUrl()}/${code.id}`);
    expect(res.statusCode).toBe(404);
    expect(errorCode(res)).toBe("code_not_found");
    expect((await facilitator.delete(`${codesUrl()}/not%20valid`)).statusCode).toBe(404);
  });

  it("can race the deletion of the workshop without a server error", async () => {
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    for (const name of ["One", "Two", "Three"]) await server.browser().join(code.code, name);
    const [deleted, ...revokes] = await Promise.all([
      facilitator.delete(`/api/workshops/${workshop.id}`),
      ...Array.from({ length: 4 }, () => facilitator.delete(`${codesUrl()}/${code.id}`)),
    ]);
    expect(deleted!.statusCode).toBe(204);
    for (const res of revokes) expect([204, 404]).toContain(res.statusCode);
    const left = await db.query("SELECT 1 FROM sessions WHERE workshop_id = $1", [workshop.id]);
    expect(left.rowCount).toBe(0);
  });
});
