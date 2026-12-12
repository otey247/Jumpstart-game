import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionHandle, sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import { runRetention, scheduleRetention, type RetentionResult } from "../../src/jobs/retention.ts";
import { RecordingBridge, resetDatabase, startServer, testPool, type Browser, type TestServer } from "./helpers.ts";

let db: Db;
let server: TestServer;
let facilitator: Browser;

beforeAll(async () => {
  db = testPool();
  server = await startServer(db);
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  await resetDatabase(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

const handleOf = (browser: Browser) => sessionHandle(sessionIdHash(browser.cookies.get("gt_sid")!));
const count = async (sql: string, values: unknown[] = []) =>
  (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]!.n;

describe("retention", () => {
  it("purges workshops past their purge date with everything in them", async () => {
    const due = await facilitator.createWorkshop({ tables: [{ name: "One" }, { name: "Two" }] });
    const kept = await facilitator.createWorkshop();
    await facilitator.post(`/api/workshops/${due.id}/members`, {
      email: "scribe@example.com",
      role: "scribe",
      tableIds: [due.tables[0]!.id],
    });
    const code = await facilitator.createCode(due.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat");
    for (const w of [due.id, kept.id]) {
      await db.query("INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, '\\x00')", [`ws:${w}:meta`, w]);
    }
    await db.query("UPDATE workshops SET purge_after = now() - interval '1 minute' WHERE id = $1", [due.id]);

    const bridge = new RecordingBridge();
    const result = await runRetention(db, bridge);
    expect(result).toEqual({ workshopsPurged: 1, sessionsDeleted: 0, codesDeleted: 0 });

    for (const table of [
      "workshops WHERE id = $1",
      "workshop_tables WHERE workshop_id = $1",
      "workshop_members WHERE workshop_id = $1",
      "join_codes WHERE workshop_id = $1",
      "sessions WHERE workshop_id = $1",
      "documents WHERE workshop_id = $1",
    ]) {
      expect(await count(table, [due.id]), table).toBe(0);
    }
    expect(await count("workshops WHERE id = $1", [kept.id])).toBe(1);
    expect(await count("documents WHERE workshop_id = $1", [kept.id])).toBe(1);
    expect(bridge.endedHandles()).toEqual([handleOf(guest)]);
    expect(bridge.of("onWorkshopDeleted")).toEqual([[due.id]]);
    expect((await guest.get("/api/me")).json().principal).toBeNull();

    // The record of the purge names the workshop and nothing else.
    const { rows } = await db.query(
      "SELECT actor_kind, actor_id, actor_label, detail FROM audit_events WHERE workshop_id = $1 AND action = 'workshop.purged'",
      [due.id],
    );
    expect(rows).toEqual([{ actor_kind: "system", actor_id: null, actor_label: "Ground Truth live", detail: {} }]);
    // Earlier audit events outlive the workshop.
    expect(await count("audit_events WHERE workshop_id = $1 AND action = 'workshop.created'", [due.id])).toBe(1);

    expect(await runRetention(db, bridge)).toEqual({ workshopsPurged: 0, sessionsDeleted: 0, codesDeleted: 0 });
  });

  it("deletes expired sessions and codes that ended more than 30 days ago", async () => {
    const workshop = await facilitator.createWorkshop();
    const live = await facilitator.createCode(workshop.id, { kind: "room" });
    const oldExpired = await facilitator.createCode(workshop.id, { kind: "room" });
    const recentExpired = await facilitator.createCode(workshop.id, { kind: "room" });
    const oldRevoked = await facilitator.createCode(workshop.id, { kind: "room" });
    const recentRevoked = await facilitator.createCode(workshop.id, { kind: "room" });
    await facilitator.delete(`/api/workshops/${workshop.id}/codes/${oldRevoked.id}`);
    await facilitator.delete(`/api/workshops/${workshop.id}/codes/${recentRevoked.id}`);
    await db.query("UPDATE join_codes SET expires_at = now() - interval '31 days' WHERE id = $1", [oldExpired.id]);
    await db.query("UPDATE join_codes SET expires_at = now() - interval '1 day' WHERE id = $1", [recentExpired.id]);
    await db.query("UPDATE join_codes SET revoked_at = now() - interval '31 days' WHERE id = $1", [oldRevoked.id]);

    const expiredGuest = server.browser();
    await expiredGuest.join(live.code, "Pat");
    const liveGuest = server.browser();
    await liveGuest.join(live.code, "Sam");
    const expiredStaff = server.browser();
    await expiredStaff.signIn("old@example.com");
    for (const browser of [expiredGuest, expiredStaff]) {
      await db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id_hash = $1", [
        sessionIdHash(browser.cookies.get("gt_sid")!),
      ]);
    }

    const bridge = new RecordingBridge();
    expect(await runRetention(db, bridge)).toEqual({ workshopsPurged: 0, sessionsDeleted: 2, codesDeleted: 2 });
    expect(bridge.endedHandles().sort()).toEqual([handleOf(expiredGuest), handleOf(expiredStaff)].sort());
    const { rows } = await db.query<{ id: string }>("SELECT id FROM join_codes ORDER BY id");
    expect(rows.map((r) => r.id).sort()).toEqual([live.id, recentExpired.id, recentRevoked.id].sort());
    expect((await liveGuest.get("/api/me")).json().principal).toMatchObject({ displayName: "Sam" });
    expect((await facilitator.get("/api/me")).json().principal).toMatchObject({ kind: "staff" });
  });

  it("skips rows another transaction holds and takes them at the next run", async () => {
    const workshop = await facilitator.createWorkshop();
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat");
    const idHash = sessionIdHash(guest.cookies.get("gt_sid")!);
    await db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id_hash = $1", [idHash]);

    const holder = await db.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM sessions WHERE id_hash = $1 FOR UPDATE", [idHash]);
      const bridge = new RecordingBridge();
      expect((await runRetention(db, bridge)).sessionsDeleted).toBe(0);
      await holder.query("ROLLBACK");
      expect((await runRetention(db, bridge)).sessionsDeleted).toBe(1);
      expect(bridge.endedHandles()).toEqual([sessionHandle(idHash)]);
    } finally {
      holder.release();
    }
  });

  it("purges each workshop once when two runs overlap, as runs in two replicas would", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push((await facilitator.createWorkshop()).id);
    const code = await facilitator.createCode(ids[0]!, { kind: "room" });
    const guest = server.browser();
    await guest.join(code.code, "Pat");
    // Due a minute apart, so both runs come to the first workshop first.
    for (const [i, id] of ids.entries()) {
      await db.query("UPDATE workshops SET purge_after = now() - make_interval(mins => $2) WHERE id = $1", [
        id,
        ids.length - i,
      ]);
    }

    // Another transaction holds the first workshop until both runs wait for it; then they go on together.
    const bridges = [new RecordingBridge(), new RecordingBridge()];
    const lockWaits = () => count("pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    let runs: Promise<RetentionResult[]>;
    const holder = await db.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workshops WHERE id = $1 FOR UPDATE", [ids[0]]);
      runs = Promise.all(bridges.map((bridge) => runRetention(db, bridge)));
      await vi.waitFor(async () => expect(await lockWaits()).toBe(2), { timeout: 5000 });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    const results = await runs;

    expect(results.reduce((sum, r) => sum + r.workshopsPurged, 0)).toBe(ids.length);
    for (const id of ids) {
      expect(await count("workshops WHERE id = $1", [id])).toBe(0);
      expect(await count("audit_events WHERE workshop_id = $1 AND action = 'workshop.purged'", [id])).toBe(1);
    }
    const deleted = bridges.flatMap((bridge) => bridge.of("onWorkshopDeleted").map(([id]) => id as string));
    expect(deleted.sort()).toEqual([...ids].sort());
    expect(bridges.flatMap((bridge) => bridge.endedHandles())).toEqual([handleOf(guest)]);
  });

  it("stops before its next deletion when asked to, and leaves the rest to the next run", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) ids.push((await facilitator.createWorkshop()).id);
    await db.query("UPDATE workshops SET purge_after = now() - interval '1 minute' WHERE id = ANY($1)", [ids]);
    const bridge = new RecordingBridge();
    // The server is told to stop while the first workshop is being deleted.
    const stopping = () => bridge.of("onWorkshopDeleted").length > 0;
    expect(await runRetention(db, bridge, new Date(), stopping)).toEqual({
      workshopsPurged: 1,
      sessionsDeleted: 0,
      codesDeleted: 0,
    });
    expect(await count("workshops WHERE id = ANY($1)", [ids])).toBe(2);
    expect((await runRetention(db, new RecordingBridge())).workshopsPurged).toBe(2);
  });

  it("runs on a schedule until stopped", async () => {
    const workshop = await facilitator.createWorkshop();
    await db.query("UPDATE workshops SET purge_after = now() - interval '1 minute' WHERE id = $1", [workshop.id]);
    const bridge = new RecordingBridge();
    const info = vi.fn();
    const error = vi.fn();
    const log = { info, warn: vi.fn(), error };
    const schedule = scheduleRetention({ db, bridge, log, firstRunMs: 5, intervalMs: 20 });
    try {
      await vi.waitFor(
        () => expect(info).toHaveBeenCalledWith(expect.objectContaining({ workshopsPurged: 1 }), expect.any(String)),
        {
          timeout: 2000,
        },
      );
    } finally {
      await schedule.stop();
    }
    expect(await count("workshops WHERE id = $1", [workshop.id])).toBe(0);
    const calls = bridge.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bridge.calls.length).toBe(calls);
    expect(error).not.toHaveBeenCalled();
  });

  it("logs a failed run and tries again later", async () => {
    const broken = { query: () => Promise.reject(new Error("database down")) } as unknown as Db;
    const error = vi.fn();
    const schedule = scheduleRetention({
      db: broken,
      bridge: new RecordingBridge(),
      log: { info: vi.fn(), warn: vi.fn(), error },
      firstRunMs: 1,
      intervalMs: 5,
    });
    try {
      await vi.waitFor(() => expect(error.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 2000 });
    } finally {
      await schedule.stop();
    }
    expect(error.mock.calls[0]![0]).toMatchObject({ err: expect.any(Error) });
  });
});
