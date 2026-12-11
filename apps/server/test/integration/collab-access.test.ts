// The realtime server over real sockets: who may open which document, how access changes reach open connections,
// the bridge hooks, presence, and awareness.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import WebSocket from "ws";
import * as Y from "yjs";
import { docName, MAP, readMeta, readTablesRegistry, writeEntry, writeMetaField, type DocKind } from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import { issueRealtimeToken } from "../../src/realtime/token.ts";
import {
  ORIGIN,
  resetDatabase,
  testConfig,
  testPool,
  type Browser,
  type CodeJson,
  type WorkshopJson,
} from "./helpers.ts";
import {
  awarenessMessage,
  FAST_REALTIME,
  inDays,
  LiveServer,
  OriginWebSocket,
  Refused,
  storedDoc,
  storedState,
  testEntry,
  until,
  type Device,
} from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let t0: string;
let t1: string;
let scribeCode: CodeJson;
let roomCode: CodeJson;
let scribe: Browser;
let participant: Browser;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({
    client: "Acme Freight",
    date: inDays(30),
    tables: [{ name: "Ops" }, { name: "Finance" }],
  });
  [t0, t1] = workshop.tables.map((t) => t.id) as [string, string];
  scribeCode = await facilitator.createCode(workshop.id, { kind: "scribe", tableId: t0 });
  roomCode = await facilitator.createCode(workshop.id, { kind: "room" });
  scribe = server.browser();
  await scribe.join(scribeCode.code, "Sam Scribe");
  participant = server.browser();
  await participant.join(roomCode.code, "Pat Participant", t1);
});

afterEach(() => {
  server.destroyDevices();
});

const name = (kind: DocKind, tableId?: string, workshopId = workshop.id) =>
  docName(tableId === undefined ? { kind, workshopId } : { kind, workshopId, tableId });

const allNames = () => [
  name("meta"),
  name("tables"),
  name("live"),
  ...[t0, t1].flatMap((t) => [name("table", t), name("private", t), name("spotlight", t)]),
];

const live = (doc: string) => server.realtime.hocuspocus.documents.get(doc) ?? null;

let barriers = 0;

/**
 * Waits until the server has handled every message `device` sent for `doc` so far: a new awareness value goes after
 * them on the same connection, and `observer` sees it once the server has relayed it.
 */
async function barrier(device: Device, observer: Device, doc: string): Promise<void> {
  const view = `b-${(barriers += 1)}`;
  const provider = device.provider(doc);
  provider.setAwarenessField("view", view);
  const clientId = provider.document.clientID;
  await until(() => observer.provider(doc).awareness?.getStates().get(clientId)?.view === view);
}

/** Opens every document and reports the access the server granted each: write, read, or the refusal. */
async function accessOf(browser: Browser): Promise<Record<string, string>> {
  const device = await server.device(browser, workshop.id);
  const out: Record<string, string> = {};
  await Promise.all(
    allNames().map(async (doc) => {
      try {
        const provider = await device.open(doc);
        out[doc] = provider.authorizedScope === "read-write" ? "write" : "read";
      } catch (err) {
        out[doc] = err instanceof Refused ? err.reason : String(err);
      }
    }),
  );
  return out;
}

describe("opening documents", () => {
  it("grants each role the access its documents allow, and refuses the rest", async () => {
    const w = (doc: string) => [doc, "write"];
    const r = (doc: string) => [doc, "read"];
    const no = (doc: string) => [doc, "no-access"];
    expect(await accessOf(facilitator)).toEqual(
      Object.fromEntries([
        w(name("meta")),
        r(name("tables")),
        w(name("live")),
        ...[t0, t1].flatMap((t) => [w(name("table", t)), w(name("private", t)), w(name("spotlight", t))]),
      ]),
    );
    expect(await accessOf(scribe)).toEqual(
      Object.fromEntries([
        r(name("meta")),
        r(name("tables")),
        r(name("live")),
        w(name("table", t0)),
        w(name("private", t0)),
        w(name("spotlight", t0)),
        r(name("table", t1)),
        no(name("private", t1)),
        r(name("spotlight", t1)),
      ]),
    );
    expect(await accessOf(participant)).toEqual(
      Object.fromEntries([
        r(name("meta")),
        r(name("tables")),
        r(name("live")),
        ...[t0, t1].flatMap((t) => [r(name("table", t)), no(name("private", t)), r(name("spotlight", t))]),
      ]),
    );
  });

  it("lets staff scribes write their tables only, and administrators in as facilitators", async () => {
    const staff = server.browser();
    await staff.signIn("staff-scribe@example.com", "Sky Staff");
    const added = await facilitator.post(`/api/workshops/${workshop.id}/members`, {
      email: "staff-scribe@example.com",
      role: "scribe",
      tableIds: [t1],
    });
    expect(added.statusCode).toBe(201);
    const access = await accessOf(staff);
    expect([access[name("table", t0)], access[name("private", t0)], access[name("table", t1)]]).toEqual([
      "read",
      "no-access",
      "write",
    ]);
    expect(access[name("private", t1)]).toBe("write");

    const admin = await LiveServer.start(db, { config: testConfig({ ADMIN_EMAILS: "admin@example.com" }) });
    try {
      const browser = admin.browser();
      await browser.signIn("admin@example.com", "Ada Admin");
      const device = await admin.device(browser, workshop.id);
      const provider = await device.open(name("private", t1));
      expect(provider.authorizedScope).toBe("read-write");
    } finally {
      await admin.close();
    }
  });

  it("refuses a token for another workshop, a table that is not in the workshop, and a bad token", async () => {
    const other = await facilitator.createWorkshop({ client: "Other", tables: [{ name: "Elsewhere" }] });
    const device = await server.device(participant, workshop.id);
    await expect(device.open(name("meta", undefined, other.id))).rejects.toThrow(new Refused("no-access"));
    await expect(device.open(name("table", other.tables[0]!.id))).rejects.toThrow(new Refused("no-access"));
    await expect(device.open(name("table", "t_nonexistent"))).rejects.toThrow(new Refused("no-access"));

    const forged = server.deviceWithToken("not.a.token");
    await expect(forged.open(name("meta"))).rejects.toThrow(new Refused("token-invalid"));

    const { token } = await issueRealtimeToken(
      server.config.keys,
      { sub: "staff:nobody", sid: "x".repeat(43), wid: workshop.id, role: "facilitator", tables: [] },
      new Date(Date.now() - 60 * 60 * 1000),
    );
    const expired = server.deviceWithToken(token);
    await expect(expired.open(name("meta"))).rejects.toThrow(new Refused("token-invalid"));
  });

  it("holds back duplicate cleanup for a device that authenticates, never for a refused token", async () => {
    // A long settle window, so one started by the refused attempt would still be open when checked.
    const settle = await LiveServer.start(db, { overrides: { realtime: { ...FAST_REALTIME, authSettleMs: 60_000 } } });
    const settling = (id: string) => (settle.realtime as unknown as { settling(id: string): boolean }).settling(id);
    try {
      const forged = settle.deviceWithToken("not.a.token");
      await expect(forged.open(name("meta"))).rejects.toThrow(new Refused("token-invalid"));
      expect(settling(workshop.id)).toBe(false);

      const signedIn = settle.browser();
      for (const [key, value] of facilitator.cookies) signedIn.cookies.set(key, value);
      await settle.connect(signedIn, workshop.id, [name("meta")]);
      expect(settling(workshop.id)).toBe(true);
    } finally {
      await settle.close();
    }
  });

  it("closes the socket of a device that addresses something that is not a document", async () => {
    const device = await server.device(facilitator, workshop.id);
    await device.open(name("meta"));
    void device.open(`ws:${workshop.id}:bogus`).catch(() => undefined);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 1008, reason: "invalid-message" });
  });

  it("refuses upgrades from another origin and on other paths", async () => {
    const status = (url: string, origin?: string) =>
      new Promise<number | string>((resolve) => {
        const ws = new WebSocket(url, origin === undefined ? {} : { origin });
        ws.on("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.terminate();
        });
        ws.on("open", () => {
          resolve("open");
          ws.close();
        });
        ws.on("error", (err) => resolve((err as Error & { code?: string }).code ?? "error"));
      });
    expect(await status(server.url, "https://evil.example")).toBe(403);
    expect(await status(server.url)).toBe(403);
    expect(await status(server.url, ORIGIN)).toBe("open");
    expect(await status(`${server.url}?x=1`, ORIGIN)).toBe("open");
    expect(await status(server.url.replace("/collab", "/collab/x"), ORIGIN)).toBe("ECONNRESET");
    expect(await status(server.url.replace("/collab", "/other"), ORIGIN)).toBe("ECONNRESET");
  });

  it("refuses a socket past the per-address limit", async () => {
    const limited = await LiveServer.start(db, { overrides: { realtime: { maxSocketsPerAddress: 2 } } });
    try {
      const open = () =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new OriginWebSocket(limited.url);
          ws.on("open", () => resolve(ws));
          ws.on("unexpected-response", (_req, res) => reject(new Error(String(res.statusCode))));
          ws.on("error", reject);
        });
      const sockets = [await open(), await open()];
      await expect(open()).rejects.toThrow("429");
      sockets[0]!.close();
      await until(async () => {
        try {
          sockets.push(await open());
          return true;
        } catch {
          return false;
        }
      });
      for (const ws of sockets) ws.terminate();
    } finally {
      await limited.close();
    }
  });
});

describe("access changes", () => {
  it("ends a session's connections when it ends, and refuses its token afterwards", async () => {
    const device = await server.connect(participant, workshop.id, [name("meta"), name("table", t1)]);
    expect((await participant.post("/api/auth/logout")).statusCode).toBe(204);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 4001, reason: "session-ended" });
    // The provider reconnects on its own; the session is gone.
    await until(() => device.failures.length === 2);
    expect(device.failures.map((f) => f.reason)).toEqual(["session-ended", "session-ended"]);
  });

  it("closes a revoked code's sessions", async () => {
    const device = await server.connect(scribe, workshop.id, [name("table", t0)]);
    const revoked = await facilitator.delete(`/api/workshops/${workshop.id}/codes/${scribeCode.id}`);
    expect(revoked.statusCode).toBe(204);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]!.reason).toBe("session-ended");
  });

  it("closes an archived workshop's connections, which come back read-only", async () => {
    const meta = name("meta");
    const device = await server.connect(facilitator, workshop.id, [meta]);
    const bystander = await server.connect(facilitator, workshop.id, [meta]);
    const archived = await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "archived" });
    expect(archived.statusCode).toBe(200);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 4002, reason: "access-changed" });
    await until(() => device.provider(meta).isAuthenticated && bystander.provider(meta).isAuthenticated);
    expect(device.provider(meta).authorizedScope).toBe("readonly");

    const before = await storedState(db, meta);
    writeMetaField(device.doc(meta), "client", "Archived edit");
    await barrier(device, bystander, meta);
    expect(readMeta(live(meta)!).client).toBe("Acme Freight");
    expect(readMeta(bystander.doc(meta)).client).toBe("Acme Freight");
    expect(await storedState(db, meta)).toEqual(before);

    expect((await facilitator.patch(`/api/workshops/${workshop.id}`, { status: "active" })).statusCode).toBe(200);
    await until(() => device.socketCloses.length > 1);
    await until(() => device.provider(meta).isAuthenticated && device.provider(meta).authorizedScope === "read-write");
  });

  it("closes a staff member's connections when their tables change", async () => {
    const staff = server.browser();
    await staff.signIn("moving-scribe@example.com", "Mo Scribe");
    await facilitator.post(`/api/workshops/${workshop.id}/members`, {
      email: "moving-scribe@example.com",
      role: "scribe",
      tableIds: [t0],
    });
    const device = await server.connect(staff, workshop.id, [name("table", t0), name("table", t1)]);
    const guest = await server.connect(participant, workshop.id, [name("meta")]);
    expect(device.provider(name("table", t0)).authorizedScope).toBe("read-write");
    expect(device.provider(name("table", t1)).authorizedScope).toBe("readonly");

    const changed = await facilitator.patch(`/api/workshops/${workshop.id}/members/moving-scribe@example.com`, {
      tableIds: [t1],
    });
    expect(changed.statusCode).toBe(200);
    await until(() => device.socketCloses.length > 0);
    expect(device.socketCloses[0]).toEqual({ code: 4002, reason: "access-changed" });
    await until(
      () =>
        device.provider(name("table", t0)).authorizedScope === "readonly" &&
        device.provider(name("table", t1)).authorizedScope === "read-write",
    );
    expect(guest.socketCloses).toEqual([]);
  });
});

describe("bridge hooks", () => {
  it("stores a new workshop's documents with its client, date, session, and tables", async () => {
    const date = inDays(45);
    const created = await facilitator.createWorkshop({
      client: "Seeded Co",
      date,
      session: "deep-dive",
      tables: [{ name: "North" }, { name: "South" }],
    });
    const meta = await storedDoc(db, name("meta", undefined, created.id));
    expect(meta && readMeta(meta)).toMatchObject({ client: "Seeded Co", date, session: "deep-dive" });
    const registry = await storedDoc(db, name("tables", undefined, created.id));
    expect(registry && readTablesRegistry(registry).map((t) => t.name)).toEqual(["North", "South"]);
    for (const t of created.tables) {
      expect(await storedState(db, name("table", t.id, created.id))).not.toBeNull();
    }
  });

  it("keeps the tables registry in step with the tables", async () => {
    const tables = name("tables");
    const device = await server.connect(participant, workshop.id, [tables]);
    const registry = () => readTablesRegistry(device.doc(tables)).map((t) => t.name);
    expect(registry()).toEqual(["Ops", "Finance"]);

    const added = await facilitator.post(`/api/workshops/${workshop.id}/tables`, { name: "Legal" });
    expect(added.statusCode).toBe(201);
    await until(() => registry().length === 3);
    expect(registry()).toEqual(["Ops", "Finance", "Legal"]);

    await facilitator.patch(`/api/workshops/${workshop.id}/tables/${t0}`, { name: "Operations", position: 2 });
    await until(() => registry()[2] === "Operations");
    expect(registry()).toEqual(["Finance", "Legal", "Operations"]);
    const stored = await storedDoc(db, tables);
    expect(stored && readTablesRegistry(stored).map((t) => t.name)).toEqual(["Finance", "Legal", "Operations"]);
  });

  it("drops a deleted table's documents without storing them, and keeps the rest open", async () => {
    const meta = name("meta");
    const docs = [name("table", t1), name("private", t1), name("spotlight", t1)];
    const device = await server.connect(facilitator, workshop.id, [meta, name("tables"), ...docs]);
    writeEntry(device.doc(name("table", t1)), testEntry(t1, "Note on a table about to go"));
    await device.applied(name("table", t1));

    expect((await facilitator.delete(`/api/workshops/${workshop.id}/tables/${t1}`)).statusCode).toBe(204);
    for (const doc of docs) await until(() => device.closeReasons(doc).includes("document-deleted"));
    expect(device.socketCloses).toEqual([]);
    for (const doc of docs) expect(live(doc)).toBeNull();

    // The rest of the socket still syncs.
    writeMetaField(device.doc(meta), "client", "Still here");
    await device.applied(meta);
    await until(
      async () =>
        (await storedDoc(db, meta)) !== null && readMeta((await storedDoc(db, meta))!).client === "Still here",
    );
    await until(() => readTablesRegistry(device.doc(name("tables"))).length === 1);
    // Nothing brings the deleted documents back.
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const doc of docs) expect(await storedState(db, doc)).toBeNull();
  });

  it("drops every document of a deleted workshop", async () => {
    const docs = [name("meta"), name("tables"), name("table", t0)];
    const device = await server.connect(facilitator, workshop.id, docs);
    const guest = await server.connect(participant, workshop.id, [name("meta")]);
    writeMetaField(device.doc(name("meta")), "client", "Gone soon");
    expect((await facilitator.delete(`/api/workshops/${workshop.id}`)).statusCode).toBe(204);
    for (const doc of docs) await until(() => device.closeReasons(doc).includes("document-deleted"));
    await until(() => guest.socketCloses.length > 0);
    expect(guest.socketCloses[0]!.reason).toBe("session-ended");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { rows } = await db.query("SELECT name FROM documents WHERE workshop_id = $1", [workshop.id]);
    expect(rows).toEqual([]);
    for (const doc of docs) expect(live(doc)).toBeNull();
    const again = server.deviceWithToken(device.token);
    await expect(again.open(name("meta"))).rejects.toThrow(new Refused("no-access"));
  });
});

describe("presence", () => {
  it("counts each session once, by role, and by the table it is at", async () => {
    const meta = name("meta");
    await server.connect(facilitator, workshop.id, [meta, name("live")]);
    const second = await server.connect(facilitator, workshop.id, [meta]);
    await server.connect(scribe, workshop.id, [meta, name("table", t0)]);
    const guest = await server.connect(participant, workshop.id, [meta]);
    const presence = async () => (await facilitator.get(`/api/workshops/${workshop.id}/presence`)).json().presence;
    const counts = (facilitators: number, scribes: number, participants: number) => ({
      facilitator: facilitators,
      scribe: scribes,
      participant: participants,
    });
    expect(await presence()).toEqual({
      total: 3,
      byRole: counts(1, 1, 1),
      byTable: { [t0]: counts(0, 1, 0), [t1]: counts(0, 0, 1) },
    });

    expect((await participant.patch("/api/me", { tableId: t0 })).statusCode).toBe(200);
    expect((await presence()).byTable).toEqual({ [t0]: counts(0, 1, 1) });

    second.destroy();
    guest.destroy();
    await until(async () => (await presence()).total === 2);
    expect((await presence()).byRole).toEqual(counts(1, 1, 0));
  });
});

describe("awareness", () => {
  it("shows the server's view of each device and only the fields other devices use", async () => {
    const meta = name("meta");
    const watcher = await server.connect(facilitator, workshop.id, [meta]);
    const device = await server.connect(participant, workshop.id, [meta]);
    const provider = device.provider(meta);
    provider.awareness!.setLocalState({
      user: { name: "The Boss", role: "facilitator", tableId: t0 },
      color: "#12ab34",
      view: "notes",
      editing: null,
      typing: true,
      secret: "do not share",
    });
    const clientId = provider.document.clientID;
    await until(() => watcher.provider(meta).awareness?.getStates().get(clientId)?.view === "notes");
    expect(watcher.provider(meta).awareness!.getStates().get(clientId)).toEqual({
      user: {
        id: expect.stringMatching(/^p_[A-Za-z0-9_-]{22}$/),
        name: "Pat Participant",
        role: "participant",
        tableId: t1,
      },
      color: "#12ab34",
      view: "notes",
      editing: null,
      typing: true,
    });

    // A name change reaches the next awareness update.
    expect((await participant.patch("/api/me", { displayName: "Patricia" })).statusCode).toBe(200);
    provider.setAwarenessField("view", "board");
    await until(() => watcher.provider(meta).awareness?.getStates().get(clientId)?.view === "board");
    expect(watcher.provider(meta).awareness!.getStates().get(clientId)!.user.name).toBe("Patricia");
  });

  it("lets a device speak only for its own clients, and a few of them", async () => {
    const meta = name("meta");
    const watcher = await server.connect(facilitator, workshop.id, [meta]);
    const victim = await server.connect(scribe, workshop.id, [meta]);
    const attacker = await server.connect(participant, workshop.id, [meta]);
    const victimId = victim.doc(meta).clientID;
    // A provider's first awareness state has clock 0, which other devices ignore; the app sets its fields at once.
    victim.provider(meta).setAwarenessField("view", "log");
    await until(() => watcher.provider(meta).awareness?.getStates().get(victimId)?.view === "log");
    await barrier(attacker, watcher, meta);

    const forge = (clientId: number, state: Record<string, unknown> | null) => {
      const doc = new Y.Doc();
      doc.clientID = clientId;
      const awareness = new Awareness(doc);
      try {
        for (let i = 0; i < 50; i += 1) awareness.setLocalState({ ...state, i });
        if (state === null) awareness.setLocalState(null);
        return encodeAwarenessUpdate(awareness, [clientId]);
      } finally {
        awareness.destroy();
        doc.destroy();
      }
    };
    attacker.send(awarenessMessage(meta, forge(victimId, { user: { name: "Spoofed" }, view: "spoof" })));
    attacker.send(awarenessMessage(meta, forge(victimId, null)));
    for (let i = 0; i < 6; i += 1) {
      attacker.send(awarenessMessage(meta, forge(2_000_000 + i, { view: "extra" })));
    }
    await barrier(attacker, watcher, meta);

    const states = watcher.provider(meta).awareness!.getStates();
    expect(states.get(victimId)?.user).toEqual({
      id: expect.stringMatching(/^p_[A-Za-z0-9_-]{22}$/),
      name: "Sam Scribe",
      role: "scribe",
      tableId: t0,
    });
    const attackers = [...states.values()].filter((s) => s.user?.name === "Pat Participant");
    expect(attackers).toHaveLength(4);
    expect(states.has(attacker.doc(meta).clientID)).toBe(true);
    expect(states.has(server.realtime.hocuspocus.documents.get(meta)!.awareness.clientID)).toBe(false);
    expect([...states.values()].some((s) => s.user?.name === "Spoofed")).toBe(false);
    expect(watcher.doc(meta).getMap(MAP.workshop).get("client")).toBe("Acme Freight");
  });

  it("checks a long list of clients against the other devices once per message, not once per client", async () => {
    const meta = name("meta");
    const watcher = await server.connect(facilitator, workshop.id, [meta]);
    const attacker = await server.connect(participant, workshop.id, [meta]);
    await barrier(attacker, watcher, meta);
    const scans = vi.spyOn(live(meta)!, "getConnections");
    try {
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);
      try {
        // About as many as fit in the 16 KiB an awareness update may take.
        const ids = Array.from({ length: 600 }, (_, i) => 3_000_000 + i);
        for (const id of ids) {
          awareness.states.set(id, { view: "extra" });
          awareness.meta.set(id, { clock: 1, lastUpdated: 0 });
        }
        attacker.send(awarenessMessage(meta, encodeAwarenessUpdate(awareness, ids)));
      } finally {
        awareness.destroy();
        doc.destroy();
      }
      await barrier(attacker, watcher, meta);
      expect(scans.mock.calls.length).toBeLessThan(10);
    } finally {
      scans.mockRestore();
    }
    const states = watcher.provider(meta).awareness!.getStates();
    expect([...states.values()].filter((s) => s.user?.name === "Pat Participant")).toHaveLength(4);
  });
});
