import { afterEach, describe, expect, it } from "vitest";
import { GAME } from "@gt/content";
import {
  BACKUP_FORMAT,
  BACKUP_LIMITS,
  BACKUP_MESSAGES,
  BACKUP_VERSION,
  BackupError,
  backupTooLargeMessage,
  GAME_INFO,
  HOSTED_WORKSHOP_LIMITS,
  ID_RE,
  docName,
  fitUseCase,
  fromOfflineBackup,
  importDocWrites,
  mergeDocWrites,
  newSpotlight,
  normalizeOfflineWorkshop,
  nowIso,
  planImport,
  planMerge,
  readEntries,
  setTimeSource,
  spotlightDraw,
  toOfflineBackup,
  writeEntry,
  type Entry,
  type Spotlight,
  type Workshop,
} from "@gt/model";
import { BASE_TIME, DocStore, SERVER, WID, canon, entry, grant, iso, seedWorkshop, view, watch } from "./helpers.ts";

const SCRIPT = `"><img src=x onerror="window.__pwn=1">`;
const NOTES = (): Entry[] => [
  entry({ id: "e_1", table: "t_a", card: "W1", text: "Dispatch waits on paper", who: "Ana" }),
  entry({ id: "e_2", table: "t_b", at: iso(BASE_TIME + 1000), starred: true }),
  entry({ id: "e_3", table: "t_a", confidential: true, at: iso(BASE_TIME + 2000) }),
];

/** A hosted workshop with documents, three notes, and no Spotlight. */
function hostedStore(): DocStore {
  const store = new DocStore(grant("facilitator"));
  seedWorkshop(store);
  for (const e of NOTES()) {
    writeEntry(store.raw({ kind: e.confidential ? "private" : "table", workshopId: WID, tableId: e.table }), e, SERVER);
  }
  return store;
}

const hosted = (): Workshop => view(hostedStore());

function drawn(table: string, now = BASE_TIME): Spotlight {
  const r = spotlightDraw(newSpotlight({ session: "current-state", table, seed: 5 }), { players: 3, now });
  if (!r.ok) throw new Error(r.reason);
  return r.spotlight;
}

function failure(input: unknown): string {
  try {
    fromOfflineBackup(input);
  } catch (e) {
    expect(e).toBeInstanceOf(BackupError);
    return (e as Error).message;
  }
  return "accepted";
}

afterEach(() => setTimeSource(null));

describe("toOfflineBackup", () => {
  it("wraps the workshop as the offline companion saves it", () => {
    const w = hosted();
    const b = toOfflineBackup(w, GAME_INFO, BASE_TIME);
    expect(GAME_INFO).toEqual({ name: GAME.game.name, version: GAME.game.version });
    expect(b).toMatchObject({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      game: GAME_INFO,
      exportedAt: nowIso(BASE_TIME),
    });
    expect(b.workshop).toEqual({
      id: WID,
      client: "Northwind",
      date: "2026-12-11",
      session: "current-state",
      challenge: w.challenge,
      tables: w.tables.map(({ id, name, players, useCase }) => ({ id, name, players, useCase })),
      entries: w.entries,
      spotlight: null,
      ui: {},
      createdAt: w.createdAt,
      // The hosted workshop's updatedAt is this device's own and unset here: the export time stands in.
      updatedAt: nowIso(BASE_TIME),
    });
  });

  it("shares nothing with the hosted workshop", () => {
    const w = hosted();
    w.spotlights.t_a = drawn("t_a");
    const before = canon(w);
    const b = toOfflineBackup(w, GAME_INFO, BASE_TIME);
    b.workshop.tables[0]!.players.push("Zed");
    b.workshop.tables[0]!.useCase[0]!.push("x");
    b.workshop.entries[0]!.text = "Changed";
    b.workshop.challenge.front[0]!.push("x");
    b.workshop.spotlight!.order.length = 0;
    b.workshop.spotlight!.current!.turn = 9;
    expect(canon(w)).toEqual(before);
  });

  it("keeps the Spotlight of the first table, by position, that has one, stopped with the time left", () => {
    const w = hosted();
    w.spotlights.t_b = drawn("t_b");
    w.spotlights.t_c = newSpotlight({ session: "current-state", table: "t_c", seed: 2 });
    const reading = toOfflineBackup(w, GAME_INFO, BASE_TIME + 5_000).workshop.spotlight;
    expect(reading).toMatchObject({
      table: "t_b",
      phase: "read",
      running: false,
      endsAt: 0,
      remaining: 10_000,
      total: 15_000,
    });
    const answering = toOfflineBackup(w, GAME_INFO, BASE_TIME + 20_000).workshop.spotlight;
    expect(answering).toMatchObject({
      table: "t_b",
      phase: "answer",
      running: false,
      endsAt: 0,
      remaining: 25_000,
      total: 30_000,
    });
    w.tables[1]!.position = 9;
    expect(toOfflineBackup(w, GAME_INFO, BASE_TIME).workshop.spotlight).toMatchObject({ table: "t_c", phase: "idle" });
    expect(toOfflineBackup(w, GAME_INFO, BASE_TIME).workshop.tables.map((t) => t.id)).toEqual(["t_a", "t_c", "t_b"]);
  });
});

describe("fromOfflineBackup", () => {
  it("reads its own backup back, as text, parsed, or a bare workshop", () => {
    const w = hosted();
    w.spotlights.t_a = drawn("t_a");
    const b = toOfflineBackup(w, GAME_INFO, BASE_TIME + 5_000);
    const text = JSON.stringify(b);
    expect(fromOfflineBackup(text)).toEqual(b.workshop);
    expect(fromOfflineBackup(JSON.parse(text))).toEqual(b.workshop);
    expect(fromOfflineBackup(JSON.stringify(b.workshop))).toEqual(b.workshop);
  });

  it("refuses what is not a backup, with a message a person can act on", () => {
    expect(failure("{ not json")).toBe(BACKUP_MESSAGES.notJson);
    expect(BACKUP_MESSAGES.notJson).toBe("That file isn’t valid JSON.");
    expect(BACKUP_MESSAGES.notBackup).toBe("That file isn’t a Ground Truth companion backup.");
    for (const v of [
      "null",
      "[]",
      "42",
      '"text"',
      "{}",
      JSON.stringify({ format: BACKUP_FORMAT, version: 1 }),
      JSON.stringify({ entries: [], tables: {} }),
    ]) {
      expect(failure(v), v).toBe(BACKUP_MESSAGES.notBackup);
    }
    expect(failure({ format: BACKUP_FORMAT, version: 2, workshop: { entries: [], tables: [] } })).toBe(
      BACKUP_MESSAGES.newer,
    );
    expect(failure({ entries: [], tables: Array.from({ length: BACKUP_LIMITS.tables + 1 }, () => ({})) })).toBe(
      BACKUP_MESSAGES.tooLarge,
    );
    expect(failure({ entries: Array.from({ length: BACKUP_LIMITS.entries + 1 }, () => ({})), tables: [] })).toBe(
      BACKUP_MESSAGES.tooLarge,
    );
    expect(new BackupError("x").name).toBe("BackupError");
  });

  it("refuses a backup too large to import with what a workshop where it would go can hold", () => {
    expect(BACKUP_MESSAGES.tooLarge).toBe(
      "That backup is too large to import. A workshop can have up to 200 tables and 50,000 notes.",
    );
    expect(backupTooLargeMessage(HOSTED_WORKSHOP_LIMITS)).toBe(
      "That backup is too large to import. A workshop can have up to 50 tables and 15,000 notes.",
    );
    // A workshop on the server holds less than the format allows, so every backup the server exports imports on a
    // device as well.
    expect(HOSTED_WORKSHOP_LIMITS.tables).toBeLessThan(BACKUP_LIMITS.tables);
    expect(HOSTED_WORKSHOP_LIMITS.notes).toBeLessThan(BACKUP_LIMITS.entries);
  });

  it("fills in what a bare companion workshop leaves out", () => {
    setTimeSource(() => BASE_TIME);
    const w = fromOfflineBackup({
      tables: [],
      entries: [{ id: "e_1", text: "x" }],
      ui: { theme: "dark", nested: { a: 1 } },
    });
    expect(w.tables).toEqual([
      { id: expect.stringMatching(ID_RE), name: "Table 1", players: [], useCase: fitUseCase(undefined) },
    ]);
    expect(w.entries[0]).toMatchObject({ id: "e_1", table: w.tables[0]!.id, at: nowIso(BASE_TIME) });
    expect(w).toMatchObject({ createdAt: nowIso(BASE_TIME), spotlight: null, ui: { theme: "dark" } });
  });
});

describe("planImport", () => {
  it("keeps the backup's ids, order, and Spotlight table", () => {
    const w = hosted();
    w.spotlights.t_b = drawn("t_b");
    const offline = fromOfflineBackup(JSON.stringify(toOfflineBackup(w, GAME_INFO, BASE_TIME + 5_000)));
    const plan = planImport(offline);
    expect(plan.meta).toEqual({
      client: "Northwind",
      date: "2026-12-11",
      session: "current-state",
      createdAt: w.createdAt,
      challenge: w.challenge.front,
    });
    expect(plan.tables).toEqual(w.tables);
    expect(plan.entries).toEqual(w.entries);
    expect({ ...plan.spotlights }).toEqual({ t_b: offline.spotlight });
  });

  it("repairs what would clash in a hosted workshop", () => {
    const offline = normalizeOfflineWorkshop({
      tables: [
        { id: "t_1", name: "One" },
        { id: "t_1", name: "Copy" },
        { id: SCRIPT, name: SCRIPT },
      ],
      entries: [
        { id: "e_1", table: "t_1", text: "first", at: iso(BASE_TIME) },
        { id: "e_1", table: "t_1", text: "repeat", at: iso(BASE_TIME) },
        { id: "e_2", table: "t_gone", text: "orphan", at: iso(BASE_TIME) },
        { id: SCRIPT, table: SCRIPT, text: SCRIPT, at: iso(BASE_TIME) },
      ],
      spotlight: { order: ["W1", "W2"], table: "t_1", readSeconds: "abc", running: true, endsAt: 99 },
    });
    const plan = planImport(offline);
    const [one, copy, bad] = plan.tables;
    expect(one).toMatchObject({ id: "t_1", name: "One", position: 0 });
    expect(copy!.id).not.toBe("t_1");
    expect(copy!.id).toMatch(ID_RE);
    expect(bad!.id).toMatch(ID_RE);
    expect(bad!.name).toBe(SCRIPT); // text is escaped when rendered, never stripped of meaning
    // A repeated note is dropped, a note on an unknown table goes to the first, and a bad id is replaced.
    expect(plan.entries.map((e) => [e.table, e.text])).toEqual([
      ["t_1", "first"],
      ["t_1", "orphan"],
      ["t_1", SCRIPT],
    ]);
    expect(plan.entries.map((e) => e.id).slice(0, 2)).toEqual(["e_1", "e_2"]);
    expect(plan.entries[2]!.id).toMatch(/^e_[0-9a-z]{16}$/);
    expect(plan.spotlights.t_1).toMatchObject({ table: "t_1", readSeconds: 15, running: false, endsAt: 0 });
  });

  it("drops a Spotlight whose table is not in the backup", () => {
    const offline = normalizeOfflineWorkshop({
      tables: [{ id: "t_1" }],
      entries: [],
      spotlight: { order: ["W1"], table: "t_9" },
    });
    expect({ ...planImport(offline).spotlights }).toEqual({});
  });
});

describe("planMerge", () => {
  const offline = () =>
    normalizeOfflineWorkshop({
      tables: [
        { id: "t_b", name: "Renamed offline" },
        { id: "x_1", name: "table a" },
        { id: "x_2", name: "Night shift", players: ["Gus"] },
        { id: "x_3", name: "NIGHT SHIFT" },
      ],
      entries: [
        { id: "e_1", table: "x_1", text: "already here", at: iso(BASE_TIME) },
        { id: "e_3", table: "x_1", text: "already here, in confidence", at: iso(BASE_TIME) },
        { id: "e_10", table: "x_1", text: "to Table A", at: iso(BASE_TIME + 10_000) },
        { id: "e_11", table: "x_3", text: "to Night shift", confidential: true, at: iso(BASE_TIME + 11_000) },
        { id: "e_12", table: "x_9", text: "on no table", at: iso(BASE_TIME + 12_000) },
        { id: "e_10", table: "t_b", text: "repeated in the backup", at: iso(BASE_TIME + 13_000) },
      ],
    });

  it("matches tables by id, then by name, adds the rest after the existing ones, and skips notes it has", () => {
    const plan = planMerge(hosted(), offline());
    expect(plan.tables).toEqual([
      { id: "x_2", name: "Night shift", position: 3, players: ["Gus"], useCase: fitUseCase(undefined) },
    ]);
    expect({ ...plan.tableMap }).toEqual({ t_b: "t_b", x_1: "t_a", x_2: "x_2", x_3: "x_2" });
    expect(plan.entries.map((e) => [e.id, e.table, e.confidential])).toEqual([
      ["e_10", "t_a", false],
      ["e_11", "x_2", true],
      // A note on a table the backup does not have goes where the backup's first table went.
      ["e_12", "t_b", false],
    ]);
    expect(plan.skipped).toBe(3);
  });

  it("writes the merge into the workshop's documents, each note to its home", () => {
    const store = hostedStore();
    const existing = view(store);
    const writes = mergeDocWrites(WID, planMerge(existing, offline()), SERVER);
    expect(new Set(writes.map((x) => x.name)).size).toBe(writes.length);
    for (const write of writes) {
      expect(write.name).toBe(docName(write.ref));
      write.apply(store.raw(write.ref));
    }
    const merged = view(store);
    expect(merged.tables.map((t) => [t.id, t.name, t.position, t.players])).toEqual([
      ["t_a", "Table A", 0, ["Ana", "Ben", "Cy"]],
      ["t_b", "Table B", 1, ["Dee", "Eli"]],
      ["t_c", "Table C", 2, []],
      ["x_2", "Night shift", 3, ["Gus"]],
    ]);
    expect(merged.entries.map((e) => e.id)).toEqual(["e_1", "e_2", "e_3", "e_10", "e_11", "e_12"]);
    for (const e of existing.entries) expect(merged.entries.find((x) => x.id === e.id)).toEqual(e);
    const privateDoc = store.raw({ kind: "private", workshopId: WID, tableId: "x_2" });
    expect(readEntries(privateDoc, { tableId: "x_2", confidential: true }).map((e) => e.id)).toEqual(["e_11"]);
  });
});

describe("importDocWrites", () => {
  it("writes a new workshop that reads back as the one exported, one transaction per document", () => {
    const w = hosted();
    w.spotlights.t_b = drawn("t_b");
    const offline = fromOfflineBackup(JSON.stringify(toOfflineBackup(w, GAME_INFO, BASE_TIME + 5_000)));
    const store = new DocStore(grant("facilitator", [], false, "ws_new"));
    const writes = importDocWrites("ws_new", planImport(offline), SERVER);
    expect(new Set(writes.map((x) => x.name)).size).toBe(writes.length);
    for (const write of writes) {
      expect(write.name).toBe(docName(write.ref));
      const doc = store.raw(write.ref);
      const seen = watch(doc);
      write.apply(doc);
      expect(seen).toEqual([{ origin: SERVER }]);
    }
    const imported = view(store, "ws_new");
    expect(imported).toMatchObject({
      id: "ws_new",
      client: w.client,
      date: w.date,
      session: w.session,
      createdAt: w.createdAt,
    });
    expect(imported.challenge).toEqual(w.challenge);
    expect(imported.tables).toEqual(w.tables);
    expect(imported.entries).toEqual(w.entries);
    expect({ ...imported.spotlights }).toEqual({ t_a: null, t_b: offline.spotlight, t_c: null });
    expect(imported.spotlights.t_b).toMatchObject({ phase: "read", running: false, remaining: 10_000 });
  });
});
