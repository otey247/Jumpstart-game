import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CHALLENGE, OUTCOME_IDS, SESSION_IDS } from "@gt/content";
import {
  EPOCH_ISO,
  ID_RE,
  LOCAL_ORIGIN,
  MAP,
  absorbRemote,
  applyChanges,
  blanksIn,
  cloneWorkshop,
  commitLocal,
  compareEntries,
  compareTables,
  diffWorkshop,
  docName,
  fitUseCase,
  initTableDoc,
  isLocalOrigin,
  newSpotlight,
  normalizeWorkshop,
  own,
  parseDocName,
  patchInPlace,
  readBanner,
  readClock,
  readEntries,
  readSuggestions,
  readTablesRegistry,
  removeEntry,
  removeRegistryTable,
  spotlightAdvance,
  spotlightDraw,
  spotlightTick,
  updateEntryField,
  upsertRegistryTable,
  writeEntry,
  writeMetaField,
  writePlayers,
  writeSpotlight,
  type Change,
  type CommitResult,
  type DocRef,
  type Entry,
  type Grant,
  type RegistryChange,
  type Spotlight,
  type Table,
  type Workshop,
} from "@gt/model";
import {
  BASE_TIME,
  DocStore,
  REMOTE,
  SERVER,
  WID,
  canon,
  entry,
  grant,
  iso,
  rng,
  seedWorkshop,
  settle,
  sync,
  view,
  watch,
  type Rng,
} from "./helpers.ts";

const ref = {
  meta: { kind: "meta", workshopId: WID } satisfies DocRef,
  tables: { kind: "tables", workshopId: WID } satisfies DocRef,
  table: (tableId: string): DocRef => ({ kind: "table", workshopId: WID, tableId }),
  private: (tableId: string): DocRef => ({ kind: "private", workshopId: WID, tableId }),
  spotlight: (tableId: string): DocRef => ({ kind: "spotlight", workshopId: WID, tableId }),
};
const OPTS = { workshopId: WID, updatedAt: "" };
const FRONT_LINE = CHALLENGE.lines.findIndex((l) => blanksIn(l.text) > 0);
const BACK_LINE = CHALLENGE.back.lines.findIndex((l) => blanksIn(l.text) > 0);

/** Three notes: public on t_a and t_b, and a confidential one on t_a. */
function seedNotes(store: DocStore): void {
  writeEntry(store.raw(ref.table("t_a")), entry({ id: "e_1", table: "t_a", card: "W1" }), SERVER);
  writeEntry(store.raw(ref.table("t_b")), entry({ id: "e_2", table: "t_b", at: iso(BASE_TIME + 1000) }), SERVER);
  writeEntry(
    store.raw(ref.private("t_a")),
    entry({ id: "e_3", table: "t_a", confidential: true, at: iso(BASE_TIME + 2000) }),
    SERVER,
  );
}

function setup(g: Grant = grant("facilitator")): DocStore {
  const store = new DocStore(g);
  seedWorkshop(store);
  seedNotes(store);
  return store;
}

/** The documents of a store that hold an entry with this id, by name. Markers are not entries. */
function homes(store: DocStore, id: string): string[] {
  return [...store.docs]
    .filter(([, doc]) => doc.getMap(MAP.entries).has(id))
    .map(([name]) => name)
    .sort();
}

function find(w: Workshop, id: string): Entry {
  const e = w.entries.find((x) => x.id === id);
  if (!e) throw new Error(`No entry ${id}`);
  return e;
}

function drawn(table: string, seed = 11): Spotlight {
  const r = spotlightDraw(newSpotlight({ session: "current-state", table, seed }), { players: 3, now: BASE_TIME });
  if (!r.ok) throw new Error(r.reason);
  return r.spotlight;
}

/** The REST API's side of registry changes: the server writes the documents. */
function serve(store: DocStore, registry: readonly RegistryChange[]): void {
  const tables = store.raw(ref.tables);
  for (const c of registry) {
    if (c.kind === "table-add") {
      initTableDoc(store.raw(ref.table(c.table.id)), c.table, SERVER);
      upsertRegistryTable(tables, { id: c.table.id, name: c.table.name, position: c.table.position }, SERVER);
    } else if (c.kind === "table-rename") upsertRegistryTable(tables, { id: c.table, name: c.name }, SERVER);
    else if (c.kind === "table-move") upsertRegistryTable(tables, { id: c.table, position: c.position }, SERVER);
    else removeRegistryTable(tables, c.table, SERVER);
  }
}

/** One device following the never-revert contract: what a hosted sync store does around the reconciler. */
class Device {
  live: Workshop;
  snapshot: Workshop;
  /** Writes this device made to the tables registry itself. Only the server may write it. */
  registryWrites = 0;

  constructor(readonly store: DocStore) {
    // Rules 1 and 4: absorb every transaction that is not this device's own, synchronously, in the observer.
    const observe = (doc: Y.Doc, name: string): void => {
      doc.on("update", (_update: Uint8Array, origin: unknown) => {
        if (name.endsWith(":tables") && origin === LOCAL_ORIGIN) this.registryWrites += 1;
        if (!isLocalOrigin(origin)) this.absorb();
      });
    };
    store.docs.forEach((doc, name) => observe(doc, name));
    store.onOpen.push(observe);
    this.live = view(store);
    this.snapshot = cloneWorkshop(this.live);
  }

  absorb(): void {
    this.snapshot = absorbRemote(this.store, this.live, OPTS);
  }

  /** Rule 2: mutate and commit in one synchronous step, as touch() does; refused edits come back out. */
  edit(mutate: (w: Workshop) => void): CommitResult {
    mutate(this.live);
    const r = commitLocal(this.store, this.snapshot, this.live);
    this.snapshot = r.snapshot;
    if (r.result.rejected.length) this.absorb();
    serve(this.store, r.result.registry);
    return r;
  }
}

/**
 * Bring every device in step, with the server's part in between: it finishes moves and deletes on a replica that
 * holds every document. The first device is a facilitator's, which does.
 */
function syncAll(devices: readonly Device[]): void {
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < devices.length; i++)
      for (let j = i + 1; j < devices.length; j++) sync(devices[i]!.store, devices[j]!.store);
    settle(devices[0]!.store);
  }
}

/** Devices on one seeded workshop, in step with each other. */
function room(grants: readonly Grant[]): Device[] {
  const devices = grants.map((g) => new Device(new DocStore(g)));
  seedWorkshop(devices[0]!.store);
  seedNotes(devices[0]!.store);
  syncAll(devices);
  return devices;
}

describe("materialize", () => {
  it("builds the workshop from the documents", () => {
    const w = view(setup());
    expect(w).toMatchObject({
      id: WID,
      client: "Northwind",
      date: "2026-12-11",
      session: "current-state",
      createdAt: "2026-12-11T08:00:00.000Z",
      updatedAt: "",
    });
    expect(w.tables.map((t) => [t.id, t.name, t.position, t.players])).toEqual([
      ["t_a", "Table A", 0, ["Ana", "Ben", "Cy"]],
      ["t_b", "Table B", 1, ["Dee", "Eli"]],
      ["t_c", "Table C", 2, []],
    ]);
    expect(w.entries.map((e) => [e.id, e.table, e.confidential])).toEqual([
      ["e_1", "t_a", false],
      ["e_2", "t_b", false],
      ["e_3", "t_a", true],
    ]);
    expect({ ...w.spotlights }).toEqual({ t_a: null, t_b: null, t_c: null });
    expect(Object.getPrototypeOf(w.spotlights)).toBeNull();
  });

  it("shows confidential notes only to those who may read them", () => {
    const store = setup();
    writeEntry(store.raw(ref.private("t_b")), entry({ id: "e_4", table: "t_b", confidential: true }), SERVER);
    const ids = (g: Grant) => view(store.as(g)).entries.map((e) => e.id);
    expect(ids(grant("facilitator"))).toEqual(["e_1", "e_4", "e_2", "e_3"]);
    expect(ids(grant("scribe", ["t_b"]))).toEqual(["e_1", "e_4", "e_2"]);
    expect(ids(grant("participant"))).toEqual(["e_1", "e_2"]);
    expect(view(store.as(grant("facilitator", [], false, "ws_other")))).toMatchObject({
      tables: [],
      entries: [],
      client: "",
    });
  });

  it("reads documents that are not open yet as empty", () => {
    const store = setup();
    store.closed.add(docName(ref.table("t_a")));
    store.closed.add(docName(ref.meta));
    const w = view(store);
    expect(w.tables[0]).toMatchObject({ id: "t_a", players: [] });
    expect(w.entries.map((e) => e.id)).toEqual(["e_2", "e_3"]);
    expect(w).toMatchObject({ client: "", date: "", createdAt: EPOCH_ISO });
  });

  it("is deterministic, and shows a note left in two documents once", () => {
    const store = setup();
    writeEntry(store.raw(ref.table("t_b")), { ...entry({ id: "e_1", table: "t_b" }), text: "stale copy" }, SERVER);
    const w = view(store);
    expect(w.entries.filter((e) => e.id === "e_1")).toEqual([
      expect.objectContaining({ table: "t_a", text: "Note e_1" }),
    ]);
    expect(view(store)).toEqual(w);
  });
});

describe("diffWorkshop", () => {
  it("finds nothing between equal workshops, and refuses two different workshops", () => {
    const w = view(setup());
    expect(diffWorkshop(w, cloneWorkshop(w))).toEqual([]);
    expect(() => diffWorkshop(w, { ...w, id: "ws_other" })).toThrow();
  });

  it("emits one change per changed field", () => {
    const prev = view(setup());
    const next = cloneWorkshop(prev);
    next.client = "Contoso";
    next.challenge.front[FRONT_LINE]![0] = "dispatch";
    next.tables[0]!.name = "Ops";
    next.tables[1]!.position = 7;
    next.tables[1]!.players.push("Fay");
    next.tables[2]!.useCase[BACK_LINE]![0] = "routing";
    find(next, "e_1").text = "Edited";
    find(next, "e_1").starred = true;
    const base = { workshopId: WID };
    expect(diffWorkshop(prev, next)).toEqual([
      { ...base, kind: "meta", field: "client", value: "Contoso" },
      { ...base, kind: "challenge", line: FRONT_LINE, blank: 0, value: "dispatch" },
      { ...base, kind: "table-rename", table: "t_a", name: "Ops" },
      { ...base, kind: "table-move", table: "t_b", position: 7 },
      { ...base, kind: "players", table: "t_b", value: ["Dee", "Eli", "Fay"] },
      { ...base, kind: "use-case", table: "t_c", line: BACK_LINE, blank: 0, value: "routing" },
      { ...base, kind: "entry-update", id: "e_1", table: "t_a", confidential: false, field: "text", value: "Edited" },
      { ...base, kind: "entry-update", id: "e_1", table: "t_a", confidential: false, field: "starred", value: true },
    ]);
  });

  it("moves a note to another table or into confidence", () => {
    const prev = view(setup());
    const next = cloneWorkshop(prev);
    find(next, "e_1").table = "t_b";
    find(next, "e_2").confidential = true;
    expect(diffWorkshop(prev, next)).toEqual([
      { workshopId: WID, kind: "entry-move", entry: find(next, "e_1"), from: { table: "t_a", confidential: false } },
      { workshopId: WID, kind: "entry-move", entry: find(next, "e_2"), from: { table: "t_b", confidential: false } },
    ]);
  });

  it("sends a new table whole, and leaves a removed table's notes to the server", () => {
    const store = setup();
    writeEntry(store.raw(ref.table("t_b")), entry({ id: "e_5", table: "t_b" }), SERVER);
    const prev = view(store);
    const next = cloneWorkshop(prev);
    const added: Table = { id: "t_d", name: "Table D", position: 3, players: ["Gus"], useCase: fitUseCase(undefined) };
    next.tables.push(added);
    next.spotlights.t_d = drawn("t_d");
    next.entries.push(entry({ id: "e_9", table: "t_d" }));
    next.tables = next.tables.filter((t) => t.id !== "t_b");
    delete next.spotlights.t_b;
    find(next, "e_2").table = "t_c"; // rescued before its table goes
    next.entries = next.entries.filter((e) => e.id !== "e_5");
    const changes = diffWorkshop(prev, next);
    expect(changes.map((c) => c.kind)).toEqual(["table-add", "table-remove", "entry-insert", "entry-insert"]);
    expect(changes[0]).toEqual({ workshopId: WID, kind: "table-add", table: added });
    expect((changes[0] as Extract<Change, { kind: "table-add" }>).table.players).not.toBe(added.players);
    expect(changes[2]).toMatchObject({ entry: { id: "e_2", table: "t_c" } });
  });

  it("sets, plays, adjusts, and clears a Spotlight", () => {
    const prev = view(setup());
    const set = cloneWorkshop(prev);
    const sp = newSpotlight({ session: "current-state", table: "t_a", seed: 3 });
    set.spotlights.t_a = sp;
    expect(diffWorkshop(prev, set)).toEqual([{ workshopId: WID, kind: "spotlight-set", table: "t_a", value: sp }]);
    const played = cloneWorkshop(set);
    played.spotlights.t_a = { ...drawn("t_a", 3), answerSeconds: 45 };
    const changes = diffWorkshop(set, played);
    expect(changes.map((c) => c.kind)).toEqual(["spotlight-play", "spotlight-setting"]);
    expect(changes[0]).not.toHaveProperty("value.answerSeconds");
    expect(changes[1]).toEqual({
      workshopId: WID,
      kind: "spotlight-setting",
      table: "t_a",
      field: "answerSeconds",
      value: 45,
    });
    const cleared = cloneWorkshop(played);
    cleared.spotlights.t_a = null;
    expect(diffWorkshop(played, cleared)).toEqual([{ workshopId: WID, kind: "spotlight-clear", table: "t_a" }]);
  });
});

describe("applyChanges", () => {
  it("writes each document in one transaction, as this device's own change", () => {
    const store = setup();
    const prev = view(store);
    const next = cloneWorkshop(prev);
    next.client = "Contoso";
    next.challenge.front[FRONT_LINE]![0] = "dispatch";
    find(next, "e_1").text = "Edited";
    find(next, "e_1").starred = true;
    next.tables[0]!.players = ["Ana"];
    const meta = watch(store.raw(ref.meta));
    const table = watch(store.raw(ref.table("t_a")));
    const result = applyChanges(store, diffWorkshop(prev, next));
    expect(result).toMatchObject({ rejected: [], registry: [] });
    expect(result.applied).toHaveLength(5);
    expect(meta).toEqual([{ origin: LOCAL_ORIGIN }]);
    expect(table).toEqual([{ origin: LOCAL_ORIGIN }]);
    expect(canon(view(store))).toEqual(canon(next));
  });

  it("refuses writes the viewer may not make, and writes nothing for them", () => {
    const store = setup(grant("scribe", ["t_a"]));
    const prev = view(store);
    const next = cloneWorkshop(prev);
    next.client = "Contoso";
    next.tables[1]!.players = [];
    next.entries.push(entry({ id: "e_7", table: "t_b", confidential: true }));
    find(next, "e_1").text = "Allowed";
    const updates = new Map([...store.docs].map(([name, doc]) => [name, watch(doc)]));
    const result = applyChanges(store, diffWorkshop(prev, next));
    expect(result.rejected.map((r) => [r.change.kind, r.reason])).toEqual([
      ["meta", "read-only"],
      ["players", "read-only"],
      ["entry-insert", "no-access"],
    ]);
    expect(result.applied.map((c) => c.kind)).toEqual(["entry-update"]);
    for (const [name, seen] of updates) expect(seen, name).toHaveLength(name === docName(ref.table("t_a")) ? 1 : 0);
  });

  it("lets a participant, or anyone in an archived workshop, write nothing", () => {
    for (const g of [grant("participant"), grant("facilitator", [], true), grant("scribe", ["t_a"], true)]) {
      const store = setup(g);
      const prev = view(store);
      const next = cloneWorkshop(prev);
      next.client = "Contoso";
      find(next, "e_1").text = "Edited";
      next.entries.push(entry({ id: "e_8", table: "t_a" }));
      next.spotlights.t_a = drawn("t_a");
      const updates = [...store.docs.values()].map(watch);
      const result = applyChanges(store, diffWorkshop(prev, next));
      expect(result.applied).toEqual([]);
      expect(result.rejected.map((r) => r.reason)).toEqual(["read-only", "read-only", "read-only", "read-only"]);
      expect(updates.flat()).toEqual([]);
    }
  });

  it("refuses a move whole when the viewer cannot write both documents", () => {
    const store = setup(grant("scribe", ["t_a"]));
    const prev = view(store);
    const next = cloneWorkshop(prev);
    find(next, "e_1").table = "t_b";
    const seen = watch(store.raw(ref.table("t_a")));
    const result = applyChanges(store, diffWorkshop(prev, next));
    expect(result.rejected).toEqual([{ change: expect.objectContaining({ kind: "entry-move" }), reason: "read-only" }]);
    expect(seen).toEqual([]);
    expect(readEntries(store.raw(ref.table("t_a")), { tableId: "t_a", confidential: false }).map((e) => e.id)).toEqual([
      "e_1",
    ]);
  });

  it("writes a moved note whole into its new document, and leaves the old copy for the server", () => {
    const store = setup();
    const prev = view(store);
    const next = cloneWorkshop(prev);
    Object.assign(find(next, "e_1"), { table: "t_b", confidential: true, text: "Moved and edited" });
    const old = watch(store.raw(ref.table("t_a")));
    const result = applyChanges(store, diffWorkshop(prev, next));
    expect(result.applied.map((c) => c.kind)).toEqual(["entry-move"]);
    // In the document the note leaves, the mover says only that it is leaving: the note itself is untouched.
    expect(old).toEqual([{ origin: LOCAL_ORIGIN }]);
    expect(readEntries(store.raw(ref.table("t_a")), { tableId: "t_a", confidential: false })).toEqual([
      find(prev, "e_1"),
    ]);
    expect(homes(store, "e_1")).toEqual([docName(ref.private("t_b")), docName(ref.table("t_a"))].sort());
    expect(readEntries(store.raw(ref.private("t_b")), { tableId: "t_b", confidential: true })).toEqual([
      find(next, "e_1"),
    ]);
    // Every reader shows the moved note, once.
    expect(canon(view(store))).toEqual(canon(next));
    settle(store);
    expect(readEntries(store.raw(ref.table("t_a")), { tableId: "t_a", confidential: false })).toEqual([]);
    expect(homes(store, "e_1")).toEqual([docName(ref.private("t_b"))]);
    expect(canon(view(store))).toEqual(canon(next));
  });

  it("refuses a closed document, a value a field cannot hold, and an edit to a note that is gone", () => {
    const store = setup();
    store.closed.add(docName(ref.table("t_c")));
    removeEntry(store.raw(ref.table("t_b")), "e_2", REMOTE);
    const base = { workshopId: WID };
    const changes = [
      { ...base, kind: "players", table: "t_c", value: ["Ana"] },
      { ...base, kind: "meta", field: "session", value: "bogus" },
      { ...base, kind: "meta", field: "date", value: "2026-02-30" },
      { ...base, kind: "challenge", line: 99, blank: 0, value: "x" },
      { ...base, kind: "entry-update", id: "e_1", table: "t_a", confidential: false, field: "type", value: "bogus" },
      { ...base, kind: "entry-update", id: "e_1", table: "t_a", confidential: false, field: "id", value: "e_2" },
      { ...base, kind: "entry-update", id: "e_1", table: "t_a", confidential: false, field: "__proto__", value: {} },
      { ...base, kind: "entry-insert", entry: { ...entry({ id: "e_x", table: "t_a" }), id: "not valid" } },
      { ...base, kind: "spotlight-setting", table: "t_a", field: "answerSeconds", value: Number.NaN },
      { ...base, kind: "spotlight-set", table: "t_a", value: { order: ["<b>"] } },
      { workshopId: "../ws", kind: "meta", field: "client", value: "x" },
      {
        ...base,
        kind: "entry-update",
        id: "e_2",
        table: "t_b",
        confidential: false,
        field: "text",
        value: "late edit",
      },
    ] as unknown as Change[];
    const before = canon(view(store));
    const result = applyChanges(store, changes);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      "unavailable",
      ...Array<string>(10).fill("invalid"),
      "missing",
    ]);
    expect(canon(view(store))).toEqual(before);
  });

  it("routes table changes to the API and never writes the registry", () => {
    const store = setup();
    const prev = view(store);
    const next = cloneWorkshop(prev);
    next.tables[0]!.name = "Ops";
    next.tables[1]!.position = 9;
    next.tables = next.tables.filter((t) => t.id !== "t_c");
    next.tables.push({ id: "t_d", name: "Table D", position: 3, players: [], useCase: fitUseCase(undefined) });
    const seen = watch(store.raw(ref.tables));
    const result = applyChanges(store, diffWorkshop(prev, next));
    expect(result.registry.map((c) => c.kind)).toEqual(["table-rename", "table-move", "table-add", "table-remove"]);
    expect(result).toMatchObject({ applied: [], rejected: [] });
    expect(seen).toEqual([]);
    expect(readTablesRegistry(store.raw(ref.tables)).map((t) => t.id)).toEqual(["t_a", "t_b", "t_c"]);
  });
});

describe("patchInPlace and cloneWorkshop", () => {
  it("keeps every object and array the UI holds, by id", () => {
    const store = setup();
    const live = view(store);
    const { tables, entries } = live;
    const front = live.challenge.front;
    const ta = live.tables[0]!;
    const players = ta.players;
    const e1 = find(live, "e_1");
    writeMetaField(store.raw(ref.meta), "client", "Contoso", REMOTE);
    upsertRegistryTable(store.raw(ref.tables), { id: "t_a", name: "Ops" }, SERVER);
    writePlayers(store.raw(ref.table("t_a")), ["Zed"], REMOTE);
    updateEntryField(store.raw(ref.table("t_a")), "e_1", "text", "Remote", REMOTE);
    removeEntry(store.raw(ref.table("t_b")), "e_2", REMOTE);
    writeSpotlight(store.raw(ref.spotlight("t_a")), drawn("t_a"), REMOTE);
    const next = absorbRemote(store, live, OPTS);
    expect(live.tables).toBe(tables);
    expect(live.tables[0]).toBe(ta);
    expect(ta.players).toBe(players);
    expect(live.entries).toBe(entries);
    expect(find(live, "e_1")).toBe(e1);
    expect(live.challenge.front).toBe(front);
    expect(ta).toMatchObject({ name: "Ops", players: ["Zed"] });
    expect(e1.text).toBe("Remote");
    expect(live.entries.map((e) => e.id)).toEqual(["e_1", "e_3"]);
    expect(canon(live)).toEqual(canon(next));

    const sp = live.spotlights.t_a!;
    const order = sp.order;
    writeSpotlight(store.raw(ref.spotlight("t_a")), spotlightAdvance(drawn("t_a"), 3), REMOTE);
    absorbRemote(store, live, OPTS);
    expect(live.spotlights.t_a).toBe(sp);
    expect(sp.order).toBe(order);
    expect(sp.turn).toBe(1);
  });

  it("shares nothing with the new snapshot, so every local mutation shows in the next diff", () => {
    const store = setup();
    writeSpotlight(store.raw(ref.spotlight("t_a")), drawn("t_a"), SERVER);
    const live = view(store);
    const next = absorbRemote(store, live, OPTS);
    live.tables[0]!.players.push("Xi");
    live.tables[0]!.useCase[BACK_LINE]![0] = "routing";
    find(live, "e_1").text = "Local";
    live.challenge.front[FRONT_LINE]![0] = "dispatch";
    live.spotlights.t_a!.order.reverse();
    live.spotlights.t_a!.current!.turn = 2;
    expect(canon(next)).toEqual(canon(view(store)));
    expect(diffWorkshop(next, live).map((c) => c.kind)).toEqual([
      "challenge",
      "players",
      "use-case",
      "entry-update",
      "spotlight-play",
    ]);

    const copy = cloneWorkshop(live);
    copy.tables[0]!.players.length = 0;
    copy.challenge.front[FRONT_LINE]![0] = "";
    copy.spotlights.t_a!.order.length = 0;
    find(copy, "e_1").text = "Copy";
    expect(live.tables[0]!.players).toHaveLength(4);
    expect(live.challenge.front[FRONT_LINE]![0]).toBe("dispatch");
    expect(live.spotlights.t_a!.order.length).toBeGreaterThan(0);
    expect(find(live, "e_1").text).toBe("Local");
  });

  it("is safe with table ids such as __proto__ and constructor", () => {
    const store = new DocStore(grant("facilitator"));
    seedWorkshop(store, [
      { id: "__proto__", name: "Proto", players: ["Ana"] },
      { id: "constructor", name: "Ctor" },
    ]);
    writeSpotlight(store.raw(ref.spotlight("__proto__")), drawn("__proto__"), SERVER);
    const w = view(store);
    expect(Object.keys(w.spotlights)).toEqual(["__proto__", "constructor"]);
    expect(own(w.spotlights, "__proto__")).toMatchObject({ table: "__proto__" });

    // A UI may keep Spotlights in an ordinary object: patching it must not touch its prototype.
    const target: Workshop = { ...cloneWorkshop(w), spotlights: {} };
    patchInPlace(target, w);
    expect(Object.getPrototypeOf(target.spotlights)).toBe(Object.prototype);
    expect(Object.keys(target.spotlights)).toEqual(["__proto__", "constructor"]);
    expect(own(target.spotlights, "__proto__")!.table).toBe("__proto__");
    expect(own(target.spotlights, "constructor")).toBeNull();
    expect(({} as Record<string, unknown>).order).toBeUndefined();

    const next = cloneWorkshop(w);
    own(next.spotlights, "__proto__")!.answerSeconds = 45;
    expect(applyChanges(store, diffWorkshop(w, next)).applied).toEqual([
      { workshopId: WID, kind: "spotlight-setting", table: "__proto__", field: "answerSeconds", value: 45 },
    ]);
    expect(own(view(store).spotlights, "__proto__")!.answerSeconds).toBe(45);
  });
});

describe("the never-revert contract", () => {
  it("keeps a remote edit when the next local edit changes another field of the same note", () => {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    a.edit((w) => {
      find(w, "e_1").text = "From A";
    });
    sync(a.store, b.store);
    expect(find(b.live, "e_1").text).toBe("From A");
    const r = b.edit((w) => {
      find(w, "e_1").starred = true;
    });
    expect(r.changes).toEqual([
      {
        workshopId: WID,
        kind: "entry-update",
        id: "e_1",
        table: "t_a",
        confidential: false,
        field: "starred",
        value: true,
      },
    ]);
    sync(a.store, b.store);
    for (const d of [a, b]) expect(find(d.live, "e_1")).toMatchObject({ text: "From A", starred: true });
  });

  it("keeps remote changes of every kind through a later local edit", () => {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    a.edit((w) => {
      w.client = "Contoso";
      w.challenge.front[FRONT_LINE]![0] = "dispatch";
      w.tables[0]!.players.push("Dan");
      w.tables[1]!.useCase[BACK_LINE]![0] = "routing";
      w.tables[2]!.name = "Field";
      w.entries.push(entry({ id: "e_9", table: "t_c" }));
      w.entries.splice(w.entries.indexOf(find(w, "e_2")), 1);
      find(w, "e_3").confidential = false;
      w.spotlights.t_a = drawn("t_a");
    });
    sync(a.store, b.store);
    const before = canon(view(b.store)) as Record<string, unknown>;
    expect(canon(b.live)).toEqual(before);
    const r = b.edit((w) => {
      w.date = "2026-12-12";
    });
    expect(r.changes).toEqual([{ workshopId: WID, kind: "meta", field: "date", value: "2026-12-12" }]);
    sync(a.store, b.store);
    expect(canon(a.live)).toEqual({ ...before, date: "2026-12-12" });
    expect(canon(b.live)).toEqual(canon(a.live));
  });

  it("keeps a remote deletion through a later local edit", () => {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    b.edit((w) => {
      w.entries.splice(w.entries.indexOf(find(w, "e_1")), 1);
    });
    sync(a.store, b.store);
    const r = a.edit((w) => {
      find(w, "e_2").text = "Still here";
    });
    expect(r.changes.map((c) => c.kind)).toEqual(["entry-update"]);
    sync(a.store, b.store);
    for (const d of [a, b]) expect(d.live.entries.map((e) => e.id)).toEqual(["e_2", "e_3"]);
  });

  it("puts a refused edit back from the documents instead of trying it again", () => {
    const [, s] = room([grant("facilitator"), grant("scribe", ["t_a"])]) as [Device, Device];
    const r = s.edit((w) => {
      w.tables[1]!.players = ["Nobody"];
      find(w, "e_1").text = "Allowed";
    });
    expect(r.result.rejected.map((x) => x.reason)).toEqual(["read-only"]);
    expect(s.live.tables[1]!.players).toEqual(["Dee", "Eli"]);
    expect(find(s.live, "e_1").text).toBe("Allowed");
    const next = s.edit((w) => {
      find(w, "e_1").starred = true;
    });
    expect(next.changes.map((c) => c.kind)).toEqual(["entry-update"]);
  });

  it("is why live and the snapshot are refreshed together", () => {
    const store = setup();
    const live = view(store);
    let snapshot = cloneWorkshop(live);
    writeMetaField(store.raw(ref.meta), "client", "Remote Co", REMOTE);
    const client = (value: string): Change => ({ workshopId: WID, kind: "meta", field: "client", value });
    // Refreshing only the snapshot: the diff would send live's stale value back, reverting the remote change.
    expect(diffWorkshop(view(store), live)).toEqual([client("Northwind")]);
    // Patching only live: the diff would resend the remote value as this device's own edit.
    expect(diffWorkshop(snapshot, patchInPlace(cloneWorkshop(live), view(store)))).toEqual([client("Remote Co")]);
    // absorbRemote does both: nothing left to send.
    snapshot = absorbRemote(store, live, OPTS);
    expect(diffWorkshop(snapshot, live)).toEqual([]);
    expect(live.client).toBe("Remote Co");
  });
});

describe("convergence", () => {
  it("brings two replicas that edited at once to the same workshop", () => {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    a.edit((w) => {
      w.client = "A Co";
      find(w, "e_1").text = "From A";
      w.tables[0]!.players = ["Ana"];
      w.spotlights.t_b = newSpotlight({ session: "current-state", table: "t_b", seed: 1 });
    });
    b.edit((w) => {
      w.client = "B Co";
      find(w, "e_1").starred = true;
      w.tables[0]!.players = ["Ben"];
      w.entries.push(entry({ id: "e_b", table: "t_a" }));
      w.spotlights.t_b = newSpotlight({ session: "current-state", table: "t_b", seed: 2 });
    });
    sync(a.store, b.store);
    expect(canon(a.live)).toEqual(canon(b.live));
    expect(canon(a.live)).toEqual(canon(view(a.store)));
    expect(["A Co", "B Co"]).toContain(a.live.client);
    expect(find(a.live, "e_1")).toMatchObject({ text: "From A", starred: true });
    expect(find(a.live, "e_b").table).toBe("t_a");
    // One writer's whole Spotlight, never a mix of the two.
    const sp = a.live.spotlights.t_b!;
    expect([1, 2].map((seed) => newSpotlight({ session: "current-state", table: "t_b", seed }))).toContainEqual(sp);
  });

  it("keeps both a move and an edit made at the same time", () => {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    a.edit((w) => {
      find(w, "e_1").table = "t_b";
    });
    b.edit((w) => {
      find(w, "e_1").text = "Edited during the move";
    });
    syncAll([a, b]);
    for (const d of [a, b]) {
      expect(find(d.live, "e_1")).toMatchObject({ table: "t_b", text: "Edited during the move" });
    }
    expect(canon(a.live)).toEqual(canon(b.live));
    expect(homes(a.store, "e_1")).toEqual([docName(ref.table("t_b"))]);
  });
});

describe("one note moved by two devices at once", () => {
  /** Two facilitators move e_1 at once, to t_b and to t_c: each destination gets a whole copy. */
  function split(): [Device, Device] {
    const [a, b] = room([grant("facilitator"), grant("facilitator")]) as [Device, Device];
    a.edit((w) => {
      find(w, "e_1").table = "t_b";
    });
    b.edit((w) => {
      find(w, "e_1").table = "t_c";
    });
    // Before the server's pass, which leaves one of them.
    sync(a.store, b.store);
    expect(homes(a.store, "e_1")).toEqual(["t_a", "t_b", "t_c"].map((t) => docName(ref.table(t))));
    return [a, b];
  }

  it("shows the same copy on every device, whatever the table order, so edits stay in view", () => {
    const [a, b] = split();
    a.edit((w) => {
      find(w, "e_1").text = "Edited after the split";
    });
    // A new order must not swap in the other copy, which never saw the edit.
    b.edit((w) => {
      w.tables.find((t) => t.id === "t_c")!.position = -1;
    });
    sync(a.store, b.store);
    for (const d of [a, b]) {
      expect(find(d.live, "e_1")).toMatchObject({ table: "t_b", text: "Edited after the split" });
      expect(canon(d.live)).toEqual(canon(view(d.store)));
    }
  });

  it("deletes every copy, so no stale one comes back", () => {
    const [a, b] = split();
    a.edit((w) => {
      w.entries.splice(w.entries.indexOf(find(w, "e_1")), 1);
    });
    expect(view(a.store).entries.map((e) => e.id)).not.toContain("e_1");
    sync(a.store, b.store);
    for (const d of [a, b]) expect(d.live.entries.map((e) => e.id)).not.toContain("e_1");
    expect(homes(a.store, "e_1")).toEqual([]);
  });

  it("moves the note on whole, and leaves no copy behind", () => {
    const [a, b] = split();
    a.edit((w) => {
      Object.assign(find(w, "e_1"), { table: "t_a", confidential: true });
    });
    syncAll([a, b]);
    for (const d of [a, b]) expect(find(d.live, "e_1")).toMatchObject({ table: "t_a", confidential: true });
    expect(homes(a.store, "e_1")).toEqual([docName(ref.private("t_a"))]);
  });

  it("shows the confidential copy when the note was marked confidential as it was moved", () => {
    const [f, s] = room([grant("facilitator"), grant("scribe", ["t_b"])]) as [Device, Device];
    f.edit((w) => {
      find(w, "e_2").table = "t_a";
    });
    s.edit((w) => {
      find(w, "e_2").confidential = true;
    });
    sync(f.store, s.store);
    expect(find(f.live, "e_2")).toMatchObject({ table: "t_b", confidential: true });
    expect(find(s.live, "e_2")).toMatchObject({ table: "t_b", confidential: true });
    // Moving it on clears the public copy the race left at t_a.
    f.edit((w) => {
      find(w, "e_2").table = "t_c";
    });
    expect(find(f.live, "e_2")).toMatchObject({ table: "t_c", confidential: true });
    settle(f.store);
    expect(homes(f.store, "e_2")).toEqual([docName(ref.private("t_c"))]);
  });

  it("leaves copies alone in documents the viewer cannot write", () => {
    const [f, s] = room([grant("facilitator"), grant("scribe", ["t_a"])]) as [Device, Device];
    writeEntry(f.store.raw(ref.table("t_b")), entry({ id: "e_1", table: "t_b" }), SERVER);
    sync(f.store, s.store);
    const r = s.edit((w) => {
      w.entries.splice(w.entries.indexOf(find(w, "e_1")), 1);
    });
    expect(r.result.rejected).toEqual([]);
    expect(homes(s.store, "e_1")).toEqual([docName(ref.table("t_b"))]);
  });

  it("removes the old copy of a note rescued from a table whose removal the server refused", () => {
    const [f] = room([grant("facilitator")]) as [Device];
    const live = cloneWorkshop(f.live);
    find(live, "e_2").table = "t_a";
    live.tables = live.tables.filter((t) => t.id !== "t_b");
    const r = commitLocal(f.store, f.snapshot, live);
    expect(r.result.registry).toEqual([{ workshopId: WID, kind: "table-remove", table: "t_b" }]);
    // The table stays: its removal never reached the registry.
    expect(homes(f.store, "e_2")).toEqual([docName(ref.table("t_a"))]);
    expect(view(f.store).entries.filter((e) => e.id === "e_2")).toMatchObject([{ table: "t_a" }]);
  });
});

describe("hostile documents", () => {
  const HOSTILE = "hostile";

  /**
   * A map nested `depth` deep under `key` of `parent`, built level by level as a client could send it. Readers
   * survive any depth (see ydoc.test.ts); Yjs itself deletes and garbage-collects nested types recursively,
   * so here, where devices delete what they read, the depth stays within what Yjs can remove.
   */
  function nest(parent: Y.Map<unknown>, key: string, depth = 200): void {
    let cur = new Y.Map<unknown>();
    parent.set(key, cur);
    for (let i = 0; i < depth; i++) {
      const next = new Y.Map<unknown>();
      cur.set("text", next);
      cur = next;
    }
  }

  /** Write values no honest client writes, under the keys honest ones use and some they never would. */
  function inject(store: DocStore): void {
    const tx = (r: DocRef, fn: (doc: Y.Doc) => void): void => {
      const doc = store.raw(r);
      doc.transact(() => fn(doc), HOSTILE);
    };
    const json = (text: string): unknown => JSON.parse(text);
    tx(ref.table("t_a"), (doc) => {
      const m = doc.getMap<unknown>(MAP.entries);
      m.set("e_text", new Y.Text("phantom"));
      m.set("e_array", Y.Array.from(["phantom"]));
      m.set("e_bin", new Uint8Array([1, 2, 3]));
      m.set("e_null", null);
      m.set("e_num", 7);
      m.set("<img src=x onerror=alert(1)>", new Y.Map<unknown>([["text", "bad id"]]));
      m.set("constructor", json('{"text":"named like a prototype key","at":"2026-12-11T09:00:00Z"}'));
      m.set("e_proto", json('{"__proto__":{"text":"inherited"},"who":"Ana"}'));
      m.set("e_link", json('{"text":"odd link","link":{"__proto__":null,"x":1}}'));
      nest(m, "e_deep");
      const fields = new Y.Map<unknown>();
      m.set("e_fields", fields);
      const fieldValues: Array<[string, unknown]> = [
        ["who", 123],
        ["type", "<script>"],
        ["outcome", "boom"],
        ["lens", "__proto__"],
        ["card", "ZZ9"],
        ["tag", { x: 1 }],
        ["link", "javascript:alert(1)"],
        ["at", "2026-02-30T10:00:00Z"],
        ["confidential", "yes"],
        ["starred", "no"],
        ["table", "t_b"],
        ["id", "e_other"],
        ["source", "evil"],
        ["group", ["x"]],
        ["due", 5],
      ];
      for (const [k, v] of fieldValues) fields.set(k, v);
      fields.set("text", new Y.Text("rich"));
      nest(fields, "how");
      doc.getMap<unknown>(MAP.table).set("players", '[1, null, "<b>Ana</b>", {"x": 1}]');
      doc.getMap<unknown>(MAP.table).set("useCase.0.0", Y.Array.from(["x"]));
    });
    tx(ref.private("t_a"), (doc) => {
      doc.getMap<unknown>(MAP.entries).set(
        "e_secret",
        new Y.Map<unknown>([
          ["text", "secret"],
          ["confidential", false],
        ]),
      );
      const sg = doc.getMap<unknown>(MAP.suggestions);
      sg.set("sg_text", new Y.Map<unknown>([["text", new Y.Text("x")]]));
      sg.set("__proto__", json('{"text":"hello","status":"boom","at":"2026-12-11T09:00:00Z"}'));
      nest(sg, "sg_deep");
    });
    tx(ref.tables, (doc) => {
      const m = doc.getMap<unknown>(MAP.tables);
      m.set(
        "__proto__",
        new Y.Map<unknown>([
          ["name", "Proto"],
          ["position", 5],
        ]),
      );
      m.set("constructor", json('{"name":5,"position":"NaN"}'));
      m.set("t_bad<", new Y.Map<unknown>([["name", "bad id"]]));
      m.set("t_text", new Y.Text("x"));
      m.set(
        "t_inf",
        new Y.Map<unknown>([
          ["name", ""],
          ["position", Infinity],
        ]),
      );
      nest(m, "t_deep");
    });
    tx(ref.spotlight("t_a"), (doc) => doc.getMap<unknown>(MAP.spotlight).set("order", Y.Array.from(["W1"])));
    tx(ref.spotlight("t_b"), (doc) => {
      const m = doc.getMap<unknown>(MAP.spotlight);
      m.set("order", ["W1", "<x>"]);
      m.set("session", "current-state");
    });
    tx(ref.spotlight("t_c"), (doc) => {
      const m = doc.getMap<unknown>(MAP.spotlight);
      const values: Array<[string, unknown]> = [
        ["order", ["W1", "W2"]],
        ["current", { key: "__proto__", turn: "x", at: 5 }],
        ["phase", "boom"],
        ["endsAt", -5],
        ["running", "true"],
        ["readSeconds", 1e9],
        ["seed", -1],
        ["dir", "up"],
      ];
      for (const [k, v] of values) m.set(k, v);
    });
    tx(ref.meta, (doc) => {
      const w = doc.getMap<unknown>(MAP.workshop);
      w.set("client", new Y.Text("x"));
      w.set("date", "2026-02-30");
      w.set("session", "__proto__");
      w.set("createdAt", "garbage");
      const c = doc.getMap<unknown>(MAP.challenge);
      nest(c, "front.0.0");
      c.set("front.999.0", "x");
      c.set("__proto__", "x");
    });
    tx({ kind: "live", workshopId: WID }, (doc) => {
      const clock = doc.getMap<unknown>(MAP.clock);
      const values: Array<[string, unknown]> = [
        ["status", "running"],
        ["startedAt", "abc"],
        ["durationMs", -1],
        ["preset", "__proto__"],
        ["round", "x"],
      ];
      for (const [k, v] of values) clock.set(k, v);
      nest(clock, "callAtMs");
      const banner = doc.getMap<unknown>(MAP.banner);
      banner.set("text", 5);
      nest(banner, "by");
    });
  }

  /** Only JSON a renderer can take as it is: finite numbers, strings, plain objects and arrays. */
  function expectPlainJson(v: unknown, path = "$"): void {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number") return void expect(Number.isFinite(v), path).toBe(true);
    if (Array.isArray(v)) return v.forEach((x: unknown, i) => expectPlainJson(x, `${path}[${i}]`));
    expect(typeof v, path).toBe("object");
    const proto: unknown = Object.getPrototypeOf(v);
    expect(proto === Object.prototype || proto === null, path).toBe(true);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) expectPlainJson(x, `${path}.${k}`);
  }

  function expectClean(d: Device): void {
    const w = d.live;
    expect(canon(w)).toEqual(canon(view(d.store)));
    expectPlainJson(w);
    // Every value is already normalized: normalizing the workshop again changes nothing.
    const fixed = { ...w, updatedAt: EPOCH_ISO };
    expect(canon(normalizeWorkshop(fixed, { fallbackAt: EPOCH_ISO }))).toEqual(canon(fixed));
    const tableIds = new Set(w.tables.map((t) => t.id));
    for (const id of [...tableIds, ...w.entries.map((e) => e.id)]) expect(ID_RE.test(id), id).toBe(true);
    for (const e of w.entries) expect(tableIds.has(e.table), e.id).toBe(true);
  }

  it("reads as a clean workshop on every device, and every device can still edit it", () => {
    const devices = room([grant("facilitator"), grant("facilitator"), grant("scribe", ["t_a"]), grant("participant")]);
    const [f1, f2, scribe, participant] = devices as [Device, Device, Device, Device];
    // The hostile writer is another replica: every device reads what it sent as decoded from the wire.
    const hostile = new DocStore(grant("facilitator"));
    sync(hostile, f2.store);
    inject(hostile);
    sync(hostile, f2.store);
    syncAll(devices);
    for (const d of devices) expectClean(d);

    const ids = f1.live.entries.map((e) => e.id).sort();
    expect(ids).toEqual(["constructor", "e_1", "e_2", "e_3", "e_deep", "e_fields", "e_link", "e_proto", "e_secret"]);
    expect(find(f1.live, "e_fields")).toMatchObject({ table: "t_a", confidential: false, text: "", link: null });
    expect(find(f1.live, "e_secret")).toMatchObject({ table: "t_a", confidential: true });
    expect(find(f1.live, "e_link")).toMatchObject({ text: "odd link", link: null });
    expect(find(f1.live, "e_proto")).toMatchObject({ text: "", who: "Ana" });
    expect(participant.live.entries.some((e) => e.confidential)).toBe(false);
    // Damaged positions read as 0, and ties go by id.
    expect(f1.live.tables.map((t) => t.id)).toEqual([
      "constructor",
      "t_a",
      "t_deep",
      "t_inf",
      "t_b",
      "t_c",
      "__proto__",
    ]);
    expect(Object.keys(f1.live.spotlights).sort()).toEqual([
      "__proto__",
      "constructor",
      "t_a",
      "t_b",
      "t_c",
      "t_deep",
      "t_inf",
    ]);
    expect(f1.live.spotlights.t_a).toBeNull();
    expect(f1.live.spotlights.t_b).toBeNull();
    expect(f1.live.spotlights.t_c).toMatchObject({ current: null, phase: "idle", running: false, endsAt: 0 });
    const live = f1.store.raw({ kind: "live", workshopId: WID });
    expect(readClock(live)).toMatchObject({ status: "idle", preset: "standard" });
    // A number reads as its text, as the companion's str() reads it; the nested map as nothing.
    expect(readBanner(live)).toEqual({ text: "5", by: "", at: "" });
    expect(readSuggestions(f1.store.raw(ref.private("t_a"))).map((x) => x.id)).toEqual(["__proto__"]);

    // Edit, move, and delete what the hostile writer left, from every device.
    const r1 = f1.edit((w) => {
      for (const e of w.entries) e.text = `Checked ${e.id}`;
      find(w, "e_fields").table = "__proto__";
      find(w, "e_deep").confidential = true;
      w.entries.splice(w.entries.indexOf(find(w, "constructor")), 1);
      w.tables.find((t) => t.id === "t_b")!.players = ["Dee"];
      w.client = "Contoso";
    });
    expect(r1.result.rejected).toEqual([]);
    syncAll(devices);
    const r2 = scribe.edit((w) => {
      for (const e of w.entries) if (e.table === "t_a") e.starred = true;
    });
    expect(r2.result.rejected.map((x) => x.reason)).toEqual([]);
    const r3 = participant.edit((w) => {
      for (const e of w.entries) e.text = "Not mine to change";
    });
    expect(new Set(r3.result.rejected.map((x) => x.reason))).toEqual(new Set(["read-only"]));
    syncAll(devices);
    for (const d of devices) expectClean(d);
    expect(canon(f2.live)).toEqual(canon(f1.live));
    expect(find(f2.live, "e_fields")).toMatchObject({ table: "__proto__", text: "Checked e_fields" });
    expect(find(f2.live, "e_deep")).toMatchObject({ confidential: true, text: "Checked e_deep" });
    expect(f2.live.entries.map((e) => e.id)).not.toContain("constructor");
    expect(f2.live.client).toBe("Contoso");
  });
});

// ---------------------------------------------------------------- seeded random edits

type Op = (w: Workshop, r: Rng, now: number) => void;

const WORDS = ["dispatch", "backlog", "handoff", "pricing", "triage", "audit", "forecast", "routing"];
const NAMES = ["Ana", "Ben", "Cy", "Dee", "Eli", "Fay"];
const blanksOf = (lines: ReadonlyArray<{ text: string }>): Array<[number, number]> =>
  lines.flatMap((l, i) => Array.from({ length: blanksIn(l.text) }, (_, k): [number, number] => [i, k]));
const FRONT_BLANKS = blanksOf(CHALLENGE.lines);
const BACK_BLANKS = blanksOf(CHALLENGE.back.lines);

// Ops pick from sorted copies, so the same seed picks the same table or note in two equal workshops.
const someTable = (w: Workshop, r: Rng): Table => r.pick([...w.tables].sort(compareTables));
function someEntry(w: Workshop, r: Rng): Entry | null {
  const list = [...w.entries].sort(compareEntries);
  return list.length ? r.pick(list) : null;
}
const someSpotlight = (w: Workshop, r: Rng): { table: Table; sp: Spotlight | null } => {
  const table = someTable(w, r);
  return { table, sp: own(w.spotlights, table.id) ?? null };
};

const NOTE_OPS: Op[] = [
  (w, r, now) => {
    w.entries.push(
      entry({
        id: `e_${r.int(1e9)}`,
        table: someTable(w, r).id,
        confidential: r.chance(0.3),
        text: r.pick(WORDS),
        who: r.pick(NAMES),
        at: iso(now),
      }),
    );
  },
  (w, r) => {
    const e = someEntry(w, r);
    if (e) e.text = `${r.pick(WORDS)} ${r.int(100)}`;
  },
  (w, r) => {
    const e = someEntry(w, r);
    if (e) e.starred = !e.starred;
  },
  (w, r) => {
    const e = someEntry(w, r);
    if (e) e.outcome = r.pick(OUTCOME_IDS);
  },
  (w, r) => {
    const e = someEntry(w, r);
    if (e) w.entries.splice(w.entries.indexOf(e), 1);
  },
];

const TABLE_OPS: Op[] = [
  (w, r) => {
    someTable(w, r).players = NAMES.filter(() => r.chance(0.5));
  },
  (w, r) => {
    const [line, blank] = r.pick(BACK_BLANKS);
    someTable(w, r).useCase[line]![blank] = r.pick(WORDS);
  },
  (w, r) => {
    const t = someTable(w, r);
    w.spotlights[t.id] = newSpotlight({ session: w.session, table: t.id, seed: r.int(2 ** 32) });
  },
  (w, r, now) => {
    const { table, sp } = someSpotlight(w, r);
    const d = sp && spotlightDraw(sp, { players: table.players.length, now });
    if (d && d.ok) w.spotlights[table.id] = d.spotlight;
  },
  (w, r, now) => {
    const { table, sp } = someSpotlight(w, r);
    const next = sp && spotlightTick(sp, now + r.int(60_000));
    if (next) w.spotlights[table.id] = next;
  },
  (w, r) => {
    const { sp } = someSpotlight(w, r);
    if (sp) sp.answerSeconds = r.pick([20, 30, 45]);
  },
  (w, r) => {
    w.spotlights[someTable(w, r).id] = null;
  },
];

const WORKSHOP_OPS: Op[] = [
  (w, r) => {
    w.client = r.pick(WORDS);
  },
  (w, r) => {
    w.date = r.pick(["2026-12-11", "2026-12-12", "2027-01-05"]);
  },
  (w, r) => {
    w.session = r.pick(SESSION_IDS);
  },
  (w, r) => {
    const [line, blank] = r.pick(FRONT_BLANKS);
    w.challenge.front[line]![blank] = r.chance(0.2) ? "" : r.pick(WORDS);
  },
  (w, r) => {
    someTable(w, r).name = `Table ${r.pick(WORDS)}`;
  },
  (w, r) => {
    someTable(w, r).position = r.int(10);
  },
  (w, r) => {
    const id = `t_${r.int(1e9)}`;
    w.tables.push({
      id,
      name: `Table ${r.pick(WORDS)}`,
      position: r.int(10),
      players: [],
      useCase: fitUseCase(undefined),
    });
    w.spotlights[id] = null;
  },
];

// Two devices moving one note at once leave a copy in each destination. A facilitator's next move or delete of
// the note clears them all, but a scribe can only clear the copies on its own table, so the storm with a scribe
// has one mover, and the storm with two movers has none.
const MOVE_OPS: Op[] = [
  (w, r) => {
    const e = someEntry(w, r);
    if (e) e.table = someTable(w, r).id;
  },
  (w, r) => {
    const e = someEntry(w, r);
    if (e) e.confidential = !e.confidential;
  },
];

/**
 * Move every note once more, then delete them all, as one facilitator: each move must leave one copy, and no
 * stale copy may come back after the deletes.
 */
function clearUp(f: Device, devices: readonly Device[]): void {
  const first = [...f.live.tables].sort(compareTables)[0]!.id;
  f.edit((w) => {
    for (const e of w.entries) Object.assign(e, { table: first, confidential: !e.confidential });
  });
  syncAll(devices);
  for (const e of f.live.entries) expect(homes(f.store, e.id), e.id).toHaveLength(1);
  f.edit((w) => {
    w.entries.length = 0;
  });
  syncAll(devices);
  for (const d of devices) expect(d.live.entries).toEqual([]);
  for (const [name, doc] of f.store.docs) {
    const kind = parseDocName(name)?.kind;
    if (kind !== "table" && kind !== "private") continue;
    expect(
      [...doc.getMap(MAP.entries).keys()].filter((key) => ID_RE.test(key)),
      name,
    ).toEqual([]);
  }
}

function runRandom(seed: number, steps: number, twoMovers = false): void {
  const r = rng(seed);
  const devices = room(
    twoMovers
      ? [grant("facilitator"), grant("facilitator"), grant("participant")]
      : [grant("facilitator"), grant("facilitator"), grant("scribe", ["t_a"]), grant("participant")],
  );
  const [f1, f2] = devices as [Device, Device];
  const scribe = twoMovers ? null : devices[2]!;
  const participant = devices[devices.length - 1]!;
  const actors: Array<[Device, Op[]]> = [
    [f1, [...NOTE_OPS, ...TABLE_OPS, ...WORKSHOP_OPS, ...MOVE_OPS]],
    [f2, [...NOTE_OPS, ...TABLE_OPS, ...WORKSHOP_OPS, ...(twoMovers ? MOVE_OPS : [])]],
  ];
  if (scribe) actors.push([scribe, [...NOTE_OPS, ...TABLE_OPS]]);
  for (let step = 0; step < steps; step++) {
    const now = BASE_TIME + step * 1000;
    const [device, ops] = r.pick(actors);
    const op = r.pick(ops);
    const opSeed = r.int(2 ** 31);
    const before = view(device.store);
    const expected = view(device.store);
    op(expected, rng(opSeed), now);

    const result = device.edit((w) => op(w, rng(opSeed), now)).result;
    const after = canon(view(device.store));
    if (result.rejected.length) {
      // A refused edit writes nothing, and the device shows the documents again.
      expect(result.applied).toEqual([]);
      expect(after).toEqual(canon(before));
    } else {
      // The documents changed by exactly this edit: nothing absorbed earlier was reverted, nothing was lost.
      expect(after).toEqual(canon(expected));
    }
    expect(canon(device.live)).toEqual(after);

    if (r.chance(0.4)) {
      const x = r.pick(devices);
      const y = r.pick(devices.filter((d) => d !== x));
      sync(x.store, y.store);
      for (const d of [x, y]) expect(canon(d.live)).toEqual(canon(view(d.store)));
    }
  }

  syncAll(devices);
  for (const d of devices) {
    expect(canon(d.live)).toEqual(canon(view(d.store)));
    // Every device shows what its viewer may read of one and the same workshop.
    expect(canon(d.live)).toEqual(canon(view(f1.store.as(d.store.grant))));
    expect(d.registryWrites).toBe(0);
  }
  expect(canon(f2.live)).toEqual(canon(f1.live));
  expect(participant.live.entries.filter((e) => e.confidential)).toEqual([]);
  if (scribe) expect(scribe.live.entries.filter((e) => e.confidential && e.table !== "t_a")).toEqual([]);
  clearUp(f1, devices);
}

describe("seeded random edits on four devices", () => {
  for (const seed of [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233]) {
    it(`never revert a remote change, never lose a local one, and converge (seed ${seed})`, () => runRandom(seed, 60));
  }
});

describe("seeded random edits with two facilitators moving notes at once", () => {
  for (const seed of [4, 7, 11, 19, 29, 42, 77, 101, 202, 303, 404, 505]) {
    it(`show one copy of each note, never bring a stale copy back, and converge (seed ${seed})`, () =>
      runRandom(seed, 80, true));
  }
});
