// The tables registry in hosted mode. The store shows a registry change at once and keeps showing it until the
// registry document has it; the server's answer and its registry write travel separately, so a change to another
// table that lands in between must not drop the overlay. And RemoteStore's requests, as the REST API takes them.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  docAccess,
  docName,
  parseDocName,
  readTablesRegistry,
  upsertRegistryTable,
  type DocRef,
  type DocSource,
  type Grant,
  type OfflineWorkshop,
} from "@gt/model";
import { StoreCore, type RegistryRequest } from "../src/store/core.ts";
import { ManualFrames } from "../src/store/emitter.ts";
import { RemoteHub } from "../src/store/remote/hub.ts";
import type { FetchLike } from "../src/store/remote/http.ts";
import { RemoteStore } from "../src/store/remote-store.ts";
import { seedStates } from "../src/store/seed.ts";
import {
  StoreError,
  type CreatedWorkshop,
  type MergeResult,
  type StoreCapabilities,
  type SuggestionKind,
  type WorkshopSummary,
} from "../src/store/types.ts";

const WID = "ws_test";
const [T1, T2, T3] = ["t_front", "t_billing", "t_care"] as const;
const SERVER = "server";

interface Held {
  op: RegistryRequest;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/** A store over in-memory documents whose registry requests wait until the test answers them. */
class ScriptedStore extends StoreCore {
  readonly mode = "hosted" as const;
  readonly capabilities: StoreCapabilities = { createWorkshops: false, deleteWorkshop: false };
  protected readonly src: DocSource;
  readonly held: Held[] = [];

  constructor(
    readonly docs: Map<string, Y.Doc>,
    grant: Grant,
  ) {
    super(
      {
        workshopId: WID,
        grant,
        principal: { id: "p_fran", name: "Fran", role: grant.role, tableIds: [], tableId: null },
        // Views are not under test: "change" renders wait for a flush that never comes.
        frames: new ManualFrames(),
      },
      "live",
    );
    this.src = {
      doc: (ref: DocRef) => docs.get(docName(ref)) ?? null,
      access: (ref: DocRef) => docAccess(grant, ref),
    };
    for (const [name, doc] of docs) {
      const ref = parseDocName(name);
      if (ref) this.watchDoc(ref, doc);
    }
    this.start();
  }

  protected registryRequest(op: RegistryRequest): Promise<void> {
    return new Promise((resolve, reject) => this.held.push({ op, resolve, reject }));
  }

  /** Answer the oldest request. */
  answer(err?: unknown): RegistryRequest {
    const h = this.held.shift();
    if (!h) throw new Error("No request is waiting");
    if (err) h.reject(err);
    else h.resolve();
    return h.op;
  }

  get registry(): Y.Doc {
    return this.docs.get(docName({ kind: "tables", workshopId: WID }))!;
  }

  submitSuggestion(_tableId: string, _kind: SuggestionKind, _text: string): Promise<void> {
    return Promise.reject(new StoreError("unsupported", "Not here."));
  }
  listWorkshops(): Promise<WorkshopSummary[]> {
    return Promise.resolve([]);
  }
  createWorkshop(): Promise<CreatedWorkshop> {
    return Promise.reject(new StoreError("unsupported", "Not here."));
  }
  importWorkshop(_backup: OfflineWorkshop): Promise<CreatedWorkshop> {
    return Promise.reject(new StoreError("unsupported", "Not here."));
  }
  mergeBackup(_backup: OfflineWorkshop): Promise<MergeResult> {
    return Promise.reject(new StoreError("unsupported", "Not here."));
  }
  deleteWorkshop(): Promise<{ href: string | null }> {
    return Promise.reject(new StoreError("unsupported", "Not here."));
  }
}

function scripted(): ScriptedStore {
  const docs = new Map<string, Y.Doc>();
  for (const [name, state] of seedStates(WID, "sample", { tableIds: [T1, T2, T3], now: Date.UTC(2026, 11, 11) })) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state, SERVER);
    docs.set(name, doc);
  }
  return new ScriptedStore(docs, { workshopId: WID, role: "facilitator", tableIds: [], archived: false });
}

/** Let promise callbacks run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const nameOf = (s: ScriptedStore, id: string): string | undefined => s.workshop.tables.find((t) => t.id === id)?.name;

afterEach(() => {
  vi.useRealTimers();
});

describe("a registry change while its request is on its way", () => {
  it("keeps showing a rename when another table changes between the server's answer and its registry write", async () => {
    const s = scripted();
    const before = nameOf(s, T1);
    const renamed = s.renameTable(T1, "Intake");
    expect(nameOf(s, T1)).toBe("Intake");
    expect(s.pendingTable(T1)).toBe("renaming");
    await settle();
    expect(s.answer()).toEqual({ kind: "rename", tableId: T1, name: "Intake" });
    await renamed;

    // Someone renames another table; this table's own write has not arrived yet.
    upsertRegistryTable(s.registry, { id: T2, name: "Claims" }, SERVER);
    expect(nameOf(s, T2)).toBe("Claims");
    expect(nameOf(s, T1)).toBe("Intake");
    expect(s.pendingTable(T1)).toBe("renaming");
    expect(readTablesRegistry(s.registry).find((t) => t.id === T1)?.name).toBe(before);

    upsertRegistryTable(s.registry, { id: T1, name: "Intake" }, SERVER);
    expect(nameOf(s, T1)).toBe("Intake");
    expect(s.pendingTable(T1)).toBeNull();
    s.destroy();
  });

  it("gives way to someone else's later change to the same table", async () => {
    const s = scripted();
    const renamed = s.renameTable(T1, "Intake");
    await settle();
    s.answer();
    await renamed;
    upsertRegistryTable(s.registry, { id: T1, name: "Reception" }, SERVER);
    expect(nameOf(s, T1)).toBe("Reception");
    expect(s.pendingTable(T1)).toBeNull();
    s.destroy();
  });

  it("keeps a move through other tables' moves, and settles on the position the server clamps to", async () => {
    const s = scripted();
    const moved = s.moveTable(T1, 9);
    expect(s.workshop.tables.map((t) => t.id)).toEqual([T2, T3, T1]);
    await settle();
    expect(s.answer()).toEqual({ kind: "move", tableId: T1, position: 9 });
    await moved;
    upsertRegistryTable(s.registry, { id: T2, position: 1 }, SERVER);
    upsertRegistryTable(s.registry, { id: T3, position: 0 }, SERVER);
    expect(s.pendingTable(T1)).toBe("moving");
    expect(s.workshop.tables.map((t) => t.id)).toEqual([T3, T2, T1]);
    upsertRegistryTable(s.registry, { id: T1, position: 2 }, SERVER);
    expect(s.pendingTable(T1)).toBeNull();
    expect(s.workshop.tables.map((t) => t.id)).toEqual([T3, T2, T1]);
    s.destroy();
  });

  it("gives up waiting for the registry after a while, and puts the table back when a request fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const s = scripted();
    const before = nameOf(s, T2);
    const renamed = s.renameTable(T1, "Intake");
    await settle();
    s.answer();
    await renamed;
    expect(s.pendingTable(T1)).toBe("renaming");
    await vi.advanceTimersByTimeAsync(8000);
    expect(s.pendingTable(T1)).toBeNull();

    const failed = s.renameTable(T2, "Never saved");
    expect(nameOf(s, T2)).toBe("Never saved");
    await settle();
    s.answer(new StoreError("invalid", "Names can't be that."));
    await expect(failed).rejects.toMatchObject({ code: "invalid" });
    expect(nameOf(s, T2)).toBe(before);
    expect(s.pendingTable(T2)).toBeNull();
    s.destroy();
  });
});

// ---------------------------------------------------------------- RemoteStore's requests

/** A WebSocket that never connects: the store's documents stay closed, its REST calls still go out. */
class SilentSocket extends EventTarget {
  readyState = 0;
  binaryType = "arraybuffer";
  identifier = 0;
  send(): void {}
  close(): void {}
}

describe("RemoteStore's registry requests", () => {
  it("map to the REST API: add, rename, move, and remove, with the server's refusals as store errors", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const fetch: FetchLike = async (input, init = {}) => {
      const path = input.replace("http://gt.test", "");
      calls.push({
        method: init.method ?? "GET",
        path,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (path === "/api/time") return Response.json({ now: Date.now() });
      if (init.method === "DELETE" && path.endsWith("/t_last")) {
        return Response.json(
          { error: { code: "last_table", message: "A workshop needs at least one table." } },
          { status: 409 },
        );
      }
      return new Response(null, { status: 204 });
    };
    const hub = new RemoteHub({
      http: { origin: "http://gt.test", fetch },
      collabUrl: "ws://gt.test/collab",
      WebSocket: SilentSocket,
      persist: false,
      network: { online: () => true, watch: () => () => undefined },
    });
    const grant: Grant = { workshopId: WID, role: "facilitator", tableIds: [], archived: false };
    const store = new RemoteStore({
      hub,
      workshopId: WID,
      info: { token: "t", expiresAt: Date.now() + 600_000, grant, docs: [] },
      grant,
      principal: { id: "p_fran", name: "Fran", role: "facilitator", tableIds: [], tableId: null },
      awarenessTableId: null,
      staff: true,
    });
    // With no documents the workshop doesn't open; its requests still go out as they would.
    await expect(store.ready).rejects.toBeInstanceOf(StoreError);
    const send = (op: RegistryRequest): Promise<void> =>
      (store as unknown as { registryRequest(op: RegistryRequest): Promise<void> }).registryRequest(op);

    await send({ kind: "add", tableId: "t_new", name: "  Care   team ", position: 3 });
    await send({ kind: "rename", tableId: "t_new", name: "" });
    await send({ kind: "move", tableId: "t_new", position: 5 });
    await send({ kind: "remove", tableId: "t_new" });
    await expect(send({ kind: "remove", tableId: "t_last" })).rejects.toMatchObject({ code: "last-table" });
    const base = `/api/workshops/${WID}/tables`;
    expect(calls.filter((c) => c.path !== "/api/time")).toEqual([
      { method: "POST", path: base, body: { id: "t_new", name: "Care team" } },
      { method: "PATCH", path: `${base}/t_new`, body: { name: "Table 1" } },
      { method: "PATCH", path: `${base}/t_new`, body: { position: 0 } },
      { method: "DELETE", path: `${base}/t_new`, body: undefined },
      { method: "DELETE", path: `${base}/t_last`, body: undefined },
    ]);
    store.destroy();
    hub.destroy();
  });

  it("sends at most one rename of a table a second, however fast the names come", async () => {
    const renames: number[] = [];
    const fetch: FetchLike = async (input, init = {}) => {
      if (init.method === "PATCH") renames.push(Date.now());
      if (input.endsWith("/api/time")) return Response.json({ now: Date.now() });
      return new Response(null, { status: 204 });
    };
    const hub = new RemoteHub({
      http: { origin: "http://gt.test", fetch },
      collabUrl: "ws://gt.test/collab",
      WebSocket: SilentSocket,
      persist: false,
      network: { online: () => true, watch: () => () => undefined },
    });
    const grant: Grant = { workshopId: WID, role: "facilitator", tableIds: [], archived: false };
    const store = new RemoteStore({
      hub,
      workshopId: WID,
      info: { token: "t", expiresAt: Date.now() + 600_000, grant, docs: [] },
      grant,
      principal: { id: "p_fran", name: "Fran", role: "facilitator", tableIds: [], tableId: null },
      awarenessTableId: null,
      staff: true,
    });
    await expect(store.ready).rejects.toBeInstanceOf(StoreError);
    const send = (op: RegistryRequest): Promise<void> =>
      (store as unknown as { registryRequest(op: RegistryRequest): Promise<void> }).registryRequest(op);

    // The second name comes while the first is on its way, as when the registry has not caught up yet.
    await send({ kind: "rename", tableId: "t_new", name: "Bill" });
    await send({ kind: "rename", tableId: "t_new", name: "Billing" });
    expect(renames).toHaveLength(2);
    expect(renames[1]! - renames[0]!).toBeGreaterThanOrEqual(990);
    store.destroy();
    hub.destroy();
  });
});
