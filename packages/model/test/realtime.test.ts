import { describe, expect, it } from "vitest";
import {
  AWARENESS_FIELDS,
  REALTIME_AUTH_FAILURE,
  REALTIME_CLOSE,
  REALTIME_CLOSE_MESSAGES,
  REALTIME_LIMITS,
  entryCopyShownOver,
  isRealtimeAuthFailure,
  keptEntryCopy,
  realtimeCloseKind,
  sanitizeAwarenessState,
  writeEntry,
  type AwarenessUser,
  type EntryHome,
} from "@gt/model";
import { DocStore, entry, grant, rng, seedWorkshop, view, WID } from "./helpers.ts";

describe("realtime close events", () => {
  it("have distinct codes in the application range and distinct reasons, each with a message", () => {
    const closes = Object.values(REALTIME_CLOSE);
    expect(new Set(closes.map((c) => c.code)).size).toBe(closes.length);
    expect(new Set(closes.map((c) => c.reason)).size).toBe(closes.length);
    for (const c of closes) {
      expect(c.code).toBeGreaterThanOrEqual(4000);
      expect(c.code).toBeLessThan(5000);
      expect(REALTIME_CLOSE_MESSAGES[c.reason]).toMatch(/\.$/);
    }
  });

  it("are recognized by code, or by reason when a document-level close reports code 1000", () => {
    expect(realtimeCloseKind({ code: 4001, reason: "" })).toBe("session-ended");
    expect(realtimeCloseKind({ code: 4029 })).toBe("too-many-messages");
    expect(realtimeCloseKind({ code: 1000, reason: "update-refused" })).toBe("update-refused");
    expect(realtimeCloseKind({ code: 1000, reason: "document-deleted" })).toBe("document-deleted");
    expect(realtimeCloseKind({ code: 1000, reason: "provider_initiated" })).toBeNull();
    expect(realtimeCloseKind({ code: 1006 })).toBeNull();
    expect(realtimeCloseKind(null)).toBeNull();
    expect(realtimeCloseKind({ code: "4001", reason: 4002 })).toBeNull();
  });

  it("refusal reasons are recognized", () => {
    for (const reason of Object.values(REALTIME_AUTH_FAILURE)) expect(isRealtimeAuthFailure(reason)).toBe(true);
    expect(isRealtimeAuthFailure("permission-denied")).toBe(false);
    expect(isRealtimeAuthFailure(undefined)).toBe(false);
  });

  it("size limits let a sync step 2 carry more than an incremental update, and are frozen", () => {
    expect(REALTIME_LIMITS.updateBytes).toBe(256 * 1024);
    expect(REALTIME_LIMITS.syncStep2Bytes).toBe(1024 * 1024);
    expect(REALTIME_LIMITS.syncStep2Bytes).toBeGreaterThan(REALTIME_LIMITS.updateBytes);
    expect(Object.isFrozen(REALTIME_LIMITS)).toBe(true);
  });
});

describe("sanitizeAwarenessState", () => {
  const user: AwarenessUser = { id: "p_dana", name: "Dana", role: "scribe", tableId: "t_a" };

  it("always carries the server's identity, whatever the device claimed", () => {
    const claimed = {
      user: { id: "p_boss", name: "Facilitator", role: "facilitator", tableId: "t_b" },
      name: "Mallory",
    };
    expect(sanitizeAwarenessState(claimed, user)).toEqual({ user });
    expect(sanitizeAwarenessState(null, user)).toEqual({ user });
    expect(sanitizeAwarenessState("text", user)).toEqual({ user });
  });

  it("keeps the allowed fields with the right shape and drops everything else", () => {
    const state = {
      color: "#12aBcD",
      view: "log",
      editing: "e_1",
      typing: true,
      cursor: { anchor: 1 },
      html: "<b>x</b>",
    };
    expect(sanitizeAwarenessState(state, user)).toEqual({
      user,
      color: "#12aBcD",
      view: "log",
      editing: "e_1",
      typing: true,
    });
    expect(Object.keys(sanitizeAwarenessState(state, user)).sort()).toEqual(["user", ...AWARENESS_FIELDS].sort());
    expect(sanitizeAwarenessState({ color: "red", view: "Log View", editing: "bad id", typing: "yes" }, user)).toEqual({
      user,
    });
    expect(sanitizeAwarenessState({ editing: null }, user)).toEqual({ user, editing: null });
  });

  it("reads only the state's own fields and cleans the identity", () => {
    const inherited = Object.create({ color: "#000000", typing: true }) as Record<string, unknown>;
    expect(sanitizeAwarenessState(inherited, user)).toEqual({ user });
    const odd: AwarenessUser = {
      id: "not an id",
      name: "  Ana\u0007 \n Lee ",
      role: "participant",
      tableId: "not an id",
    };
    expect(sanitizeAwarenessState({}, odd).user).toEqual({
      id: "",
      name: "Ana Lee",
      role: "participant",
      tableId: null,
    });
  });
});

describe("duplicated entry copies", () => {
  const home = (tableId: string, confidential: boolean): EntryHome => ({ tableId, confidential });

  it("keep the confidential copy first, then the lowest table id", () => {
    expect(keptEntryCopy([home("t_b", false), home("t_c", true), home("t_a", false)])).toEqual(home("t_c", true));
    expect(keptEntryCopy([home("t_b", false), home("t_a", false)])).toEqual(home("t_a", false));
    expect(keptEntryCopy([home("t_b", true), home("t_a", true)])).toEqual(home("t_a", true));
    expect(keptEntryCopy([])).toBeNull();
    expect(entryCopyShownOver(home("t_z", true), home("t_a", false))).toBe(true);
  });

  it("keep the copy materialize shows, for any set of copies", () => {
    const r = rng(7);
    const tables = ["t_a", "t_b", "t_c"];
    for (let round = 0; round < 60; round++) {
      const store = new DocStore(grant("facilitator"));
      seedWorkshop(store);
      const copies: EntryHome[] = [];
      for (const tableId of tables) {
        for (const confidential of [false, true]) {
          if (!r.chance(0.5)) continue;
          copies.push(home(tableId, confidential));
          const kind = confidential ? "private" : "table";
          writeEntry(
            store.raw({ kind, workshopId: WID, tableId }),
            entry({ id: "e_dup", table: tableId, confidential, text: `${tableId} ${confidential}` }),
            "server",
          );
        }
      }
      const shown = view(store).entries.filter((e) => e.id === "e_dup");
      const kept = keptEntryCopy(copies);
      if (!kept) {
        expect(shown).toEqual([]);
        continue;
      }
      expect(shown).toHaveLength(1);
      expect({ tableId: shown[0]!.table, confidential: shown[0]!.confidential }).toEqual(kept);
    }
  });
});
