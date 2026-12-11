import { readableDocs } from "@gt/model";
import { describe, expect, it } from "vitest";
import { AdminAccessAuditor, grantFor } from "../../src/access.ts";
import type { GuestPrincipal, StaffPrincipal } from "../../src/auth/principal.ts";
import type { Queryable } from "../../src/db/pool.ts";
import { writableTables } from "../../src/routes/realtime.ts";

const session = { sessionHandle: "h1", sessionIdHash: Buffer.alloc(32), expiresAt: new Date() };

const staff = (overrides: Partial<StaffPrincipal> = {}): StaffPrincipal => ({
  ...session,
  kind: "staff",
  id: "staff:u1",
  userId: "u1",
  email: "pat@example.com",
  name: "Pat",
  isAdmin: false,
  ...overrides,
});

const guest = (overrides: Partial<GuestPrincipal> = {}): GuestPrincipal => ({
  ...session,
  kind: "guest",
  id: "guest:h1",
  workshopId: "ws_1",
  role: "participant",
  tableId: null,
  displayName: "Sam",
  joinCodeId: "c_1",
  ...overrides,
});

const active = { id: "ws_1", status: "active" as const };
const archived = { id: "ws_1", status: "archived" as const };

describe("grantFor", () => {
  it("gives staff members their membership's role and tables", () => {
    expect(grantFor(staff(), active, { role: "facilitator", tableIds: ["t_1"] })).toEqual({
      grant: { workshopId: "ws_1", role: "facilitator", tableIds: [], archived: false },
      viaAdmin: false,
    });
    expect(grantFor(staff(), active, { role: "scribe", tableIds: ["t_1", "t_2"] })).toEqual({
      grant: { workshopId: "ws_1", role: "scribe", tableIds: ["t_1", "t_2"], archived: false },
      viaAdmin: false,
    });
  });

  it("lets administrators act as facilitators without a membership, flagged for the audit", () => {
    expect(grantFor(staff({ isAdmin: true }), active, null)).toEqual({
      grant: { workshopId: "ws_1", role: "facilitator", tableIds: [], archived: false },
      viaAdmin: true,
    });
  });

  it("makes administrators facilitators even where they hold a scribe membership, without the outsider audit", () => {
    expect(grantFor(staff({ isAdmin: true }), active, { role: "scribe", tableIds: ["t_1"] })).toEqual({
      grant: { workshopId: "ws_1", role: "facilitator", tableIds: [], archived: false },
      viaAdmin: false,
    });
    expect(grantFor(staff({ isAdmin: true }), active, { role: "facilitator", tableIds: [] })?.viaAdmin).toBe(false);
    expect(grantFor(staff({ isAdmin: true }), archived, { role: "scribe", tableIds: ["t_1"] })?.grant).toEqual({
      workshopId: "ws_1",
      role: "facilitator",
      tableIds: [],
      archived: true,
    });
  });

  it("gives nothing to staff outside the workshop", () => {
    expect(grantFor(staff(), active, null)).toBeNull();
  });

  it("gives guests their session's role in their own workshop only", () => {
    expect(grantFor(guest({ role: "scribe", tableId: "t_2" }), active, null)?.grant).toEqual({
      workshopId: "ws_1",
      role: "scribe",
      tableIds: ["t_2"],
      archived: false,
    });
    expect(grantFor(guest({ tableId: "t_2" }), active, null)?.grant).toEqual({
      workshopId: "ws_1",
      role: "participant",
      tableIds: [],
      archived: false,
    });
    expect(grantFor(guest(), { id: "ws_2", status: "active" }, null)).toBeNull();
  });

  it("marks archived workshops read-only for everyone", () => {
    expect(grantFor(staff(), archived, { role: "facilitator", tableIds: [] })?.grant.archived).toBe(true);
    expect(grantFor(guest({ role: "scribe", tableId: "t_1" }), archived, null)?.grant.archived).toBe(true);
  });
});

describe("realtime documents per role", () => {
  const tables = ["t_1", "t_2"];
  const docsOf = (role: "facilitator" | "scribe" | "participant", tableIds: string[], isArchived = false) =>
    Object.fromEntries(
      readableDocs({ workshopId: "ws_1", role, tableIds, archived: isArchived }, tables).map((d) => [d.name, d.access]),
    );

  it("lists what each role opens", () => {
    expect(docsOf("facilitator", [])).toEqual({
      "ws:ws_1:meta": "write",
      "ws:ws_1:tables": "read",
      "ws:ws_1:live": "write",
      "ws:ws_1:t:t_1": "write",
      "ws:ws_1:t:t_1:p": "write",
      "ws:ws_1:t:t_1:sp": "write",
      "ws:ws_1:t:t_2": "write",
      "ws:ws_1:t:t_2:p": "write",
      "ws:ws_1:t:t_2:sp": "write",
    });
    expect(docsOf("scribe", ["t_2"])).toEqual({
      "ws:ws_1:meta": "read",
      "ws:ws_1:tables": "read",
      "ws:ws_1:live": "read",
      "ws:ws_1:t:t_1": "read",
      "ws:ws_1:t:t_1:sp": "read",
      "ws:ws_1:t:t_2": "write",
      "ws:ws_1:t:t_2:p": "write",
      "ws:ws_1:t:t_2:sp": "write",
    });
    const participant = docsOf("participant", []);
    expect(Object.keys(participant).some((name) => name.endsWith(":p"))).toBe(false);
    expect(Object.values(participant).every((access) => access === "read")).toBe(true);
    expect(Object.values(docsOf("facilitator", [], true)).every((access) => access === "read")).toBe(true);
  });

  it("puts the tables each role may write in the token", () => {
    const grant = (role: "facilitator" | "scribe" | "participant", tableIds: string[]) => ({
      workshopId: "ws_1",
      role,
      tableIds,
      archived: false,
    });
    expect(writableTables(grant("facilitator", []), tables)).toEqual(["t_1", "t_2"]);
    expect(writableTables(grant("scribe", ["t_2", "t_9"]), tables)).toEqual(["t_2"]);
    expect(writableTables(grant("participant", []), tables)).toEqual([]);
  });
});

describe("AdminAccessAuditor", () => {
  function recorder() {
    const actions: unknown[][] = [];
    const db = {
      query: async (_text: string, values: unknown[]) => {
        actions.push(values);
        return { rows: [], rowCount: 1 };
      },
    } as unknown as Queryable;
    return { db, actions };
  }

  it("records each admin's access once per session, workshop, and hour", async () => {
    const { db, actions } = recorder();
    let now = 0;
    const auditor = new AdminAccessAuditor(db, () => now);
    const admin = staff({ isAdmin: true });
    await auditor.record(admin, "ws_1");
    await auditor.record(admin, "ws_1");
    await auditor.record(admin, "ws_2");
    await auditor.record({ ...admin, sessionHandle: "h2" }, "ws_1");
    expect(actions).toHaveLength(3);
    now = 59 * 60 * 1000;
    await auditor.record(admin, "ws_1");
    expect(actions).toHaveLength(3);
    now = 60 * 60 * 1000;
    await auditor.record(admin, "ws_1");
    expect(actions).toHaveLength(4);
    expect(actions[0]).toEqual(["ws_1", "staff", "u1", "pat@example.com", "admin.access", "{}"]);
  });

  it("tries again after a failed write", async () => {
    let fail = true;
    const db = {
      query: async () => {
        if (fail) throw new Error("database down");
        return { rows: [], rowCount: 1 };
      },
    } as unknown as Queryable;
    const auditor = new AdminAccessAuditor(db, () => 0);
    await expect(auditor.record(staff({ isAdmin: true }), "ws_1")).rejects.toThrow("database down");
    fail = false;
    await expect(auditor.record(staff({ isAdmin: true }), "ws_1")).resolves.toBeUndefined();
  });
});
