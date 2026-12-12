import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CHALLENGE, DEFAULT_SESSION } from "@gt/content";
import {
  CLOCK_FIELDS,
  CUSTOM_PRESET,
  DOC_MAPS,
  EPOCH_ISO,
  LIMITS,
  LOCAL_ORIGIN,
  MAP,
  SPOTLIGHT_FIELDS,
  SPOTLIGHT_PLAY_FIELDS,
  addClockMinute,
  blanksIn,
  challengeKey,
  decideSuggestion,
  entryDocRef,
  fitChallenge,
  hasEntry,
  idleClock,
  initMetaDoc,
  initTableDoc,
  newSpotlight,
  readBanner,
  readClock,
  readEntries,
  readEntry,
  readMeta,
  readSpotlight,
  readSuggestions,
  readTableDoc,
  readTablesRegistry,
  removeEntry,
  removeRegistryTable,
  removeSuggestion,
  resetClock,
  setCustomClock,
  setTimeSource,
  spotlightAdvance,
  spotlightDraw,
  startClock,
  todayIso,
  updateEntryField,
  upsertRegistryTable,
  useCaseKey,
  writeBanner,
  writeChallengeBlank,
  writeClock,
  writeEntry,
  writeMetaField,
  writePlayers,
  writeSpotlight,
  writeSpotlightPlay,
  writeSpotlightSetting,
  writeSuggestion,
  writeTablesRegistry,
  writeUseCaseBlank,
  type Spotlight,
  type SpotlightPlay,
  type Suggestion,
} from "@gt/model";
import { BASE_TIME, REMOTE, entry, iso, watch } from "./helpers.ts";

const FRONT_LINE = CHALLENGE.lines.findIndex((l) => blanksIn(l.text) > 0);
const BACK_LINE = CHALLENGE.back.lines.findIndex((l) => blanksIn(l.text) > 0);
const HOME = { tableId: "t_a", confidential: false };

/** Two replicas of one document that exchange every update, as the server relay does. */
function pair(): [Y.Doc, Y.Doc] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on("update", (u: Uint8Array, origin: unknown) => origin !== REMOTE && Y.applyUpdate(b, u, REMOTE));
  b.on("update", (u: Uint8Array, origin: unknown) => origin !== REMOTE && Y.applyUpdate(a, u, REMOTE));
  return [a, b];
}

/** Two replicas that start equal and then change concurrently, until merge() exchanges their updates. */
function forked(setup: (doc: Y.Doc) => void): { a: Y.Doc; b: Y.Doc; merge(): void } {
  const a = new Y.Doc();
  setup(a);
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
  return {
    a,
    b,
    merge() {
      const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
      const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
      Y.applyUpdate(b, toB, REMOTE);
      Y.applyUpdate(a, toA, REMOTE);
    },
  };
}

afterEach(() => setTimeSource(null));

describe("document layout", () => {
  it("names the maps each kind of document holds", () => {
    expect(DOC_MAPS).toEqual({
      meta: ["workshop", "challenge"],
      tables: ["tables"],
      live: ["clock", "banner"],
      table: ["table", "entries"],
      private: ["entries", "suggestions"],
      spotlight: ["spotlight"],
    });
    expect(challengeKey(2, 1)).toBe("front.2.1");
    expect(useCaseKey(0, 3)).toBe("useCase.0.3");
  });
});

describe("meta document", () => {
  it("round-trips the workshop fields and the Challenge card", () => {
    const doc = new Y.Doc();
    const front = fitChallenge(undefined);
    front[FRONT_LINE]![0] = "field technicians";
    initMetaDoc(doc, {
      client: " Northwind ",
      date: "2026-12-11",
      session: "use-cases",
      createdAt: "2026-12-11T08:00:00Z",
      challenge: front,
    });
    expect(readMeta(doc)).toEqual({
      client: "Northwind",
      date: "2026-12-11",
      session: "use-cases",
      createdAt: "2026-12-11T08:00:00.000Z",
      challenge: { front },
    });
    expect(doc.getMap(MAP.challenge).get(challengeKey(FRONT_LINE, 0))).toBe("field technicians");
  });

  it("starts a workshop from defaults when the input is unusable", () => {
    setTimeSource(() => BASE_TIME);
    const doc = new Y.Doc();
    initMetaDoc(doc, {
      client: { x: 1 } as unknown as string,
      date: "2026-02-30",
      session: "bogus",
      createdAt: "soon",
    });
    expect(readMeta(doc)).toMatchObject({
      client: "",
      date: todayIso(BASE_TIME),
      session: DEFAULT_SESSION,
      createdAt: "2026-12-11T09:00:00.000Z",
    });
  });

  it("reads damaged values as defaults", () => {
    const doc = new Y.Doc();
    const w = doc.getMap(MAP.workshop);
    w.set("client", { text: "<b>" });
    w.set("date", "2026-13-01");
    w.set("session", "__proto__");
    w.set("createdAt", "2026-12-11T08:00:00Z");
    doc.getMap(MAP.challenge).set(challengeKey(FRONT_LINE, 0), 42);
    const meta = readMeta(doc);
    expect(meta).toMatchObject({ client: "", date: "2026-12-11", session: DEFAULT_SESSION });
    expect(meta.challenge.front[FRONT_LINE]![0]).toBe("");
    w.delete("createdAt");
    expect(readMeta(doc)).toMatchObject({ createdAt: EPOCH_ISO, date: "1970-01-01" });
  });

  it("writes a field only when it changes, as this device's own change", () => {
    const doc = new Y.Doc();
    initMetaDoc(doc, { client: "Northwind", date: "2026-12-11" });
    const seen = watch(doc);
    writeMetaField(doc, "client", "Northwind");
    writeChallengeBlank(doc, FRONT_LINE, 0, "");
    expect(seen).toEqual([]);
    writeMetaField(doc, "client", "Contoso");
    writeChallengeBlank(doc, FRONT_LINE, 0, "dispatchers");
    expect(seen).toEqual([{ origin: LOCAL_ORIGIN }, { origin: LOCAL_ORIGIN }]);
    expect(readMeta(doc).client).toBe("Contoso");
    expect(readMeta(doc).challenge.front[FRONT_LINE]![0]).toBe("dispatchers");
  });
});

describe("tables registry", () => {
  const tables = [
    { id: "t_a", name: "Ops", position: 0 },
    { id: "t_b", name: "Sales", position: 1 },
    { id: "t_c", name: "", position: 2 },
  ];

  it("holds exactly the list the server writes, in position order", () => {
    const doc = new Y.Doc();
    writeTablesRegistry(doc, tables);
    expect(readTablesRegistry(doc)).toEqual([
      { id: "t_a", name: "Ops", position: 0 },
      { id: "t_b", name: "Sales", position: 1 },
      { id: "t_c", name: "Table 3", position: 2 },
    ]);
    writeTablesRegistry(doc, [
      { id: "t_c", name: "Field", position: 0 },
      { id: "t_a", name: "Ops", position: 5 },
    ]);
    expect(readTablesRegistry(doc)).toEqual([
      { id: "t_c", name: "Field", position: 0 },
      { id: "t_a", name: "Ops", position: 5 },
    ]);
  });

  it("throws on an invalid id without writing anything", () => {
    const doc = new Y.Doc();
    const seen = watch(doc);
    expect(() => writeTablesRegistry(doc, [...tables, { id: "t d", name: "x", position: 3 }])).toThrow(
      /Invalid table id/,
    );
    expect(() => upsertRegistryTable(doc, { id: "", name: "x" })).toThrow(/Invalid table id/);
    expect(seen).toEqual([]);
  });

  it("skips damaged entries and orders ties by id", () => {
    const doc = new Y.Doc();
    const map = doc.getMap(MAP.tables);
    map.set("t_b", { name: "Plain object", position: "1" });
    map.set(
      "t_a",
      new Y.Map<unknown>([
        ["name", "Mapped"],
        ["position", 1],
      ]),
    );
    map.set("bad id", { name: "Bad", position: 0 });
    map.set("t_x", "not a table");
    map.set(
      "t_y",
      new Y.Map<unknown>([
        ["name", 7],
        ["position", "first"],
      ]),
    );
    expect(readTablesRegistry(doc)).toEqual([
      { id: "t_y", name: "Table 1", position: 0 },
      { id: "t_a", name: "Mapped", position: 1 },
      { id: "t_b", name: "Plain object", position: 1 },
    ]);
  });

  it("changes one field of a table, and turns a plain stored table into a map", () => {
    const doc = new Y.Doc();
    writeTablesRegistry(doc, tables);
    upsertRegistryTable(doc, { id: "t_b", name: " Revenue " });
    expect(readTablesRegistry(doc)[1]).toEqual({ id: "t_b", name: "Revenue", position: 1 });
    doc.getMap(MAP.tables).set("t_z", { name: "Legacy", position: 9 });
    upsertRegistryTable(doc, { id: "t_z", position: 3 });
    expect(doc.getMap(MAP.tables).get("t_z")).toBeInstanceOf(Y.Map);
    expect(readTablesRegistry(doc).at(-1)).toEqual({ id: "t_z", name: "Legacy", position: 3 });
    removeRegistryTable(doc, "t_z");
    expect(readTablesRegistry(doc).map((t) => t.id)).toEqual(["t_a", "t_b", "t_c"]);
  });

  it("merges a concurrent rename and move of the same table field by field", () => {
    const { a, b, merge } = forked((d) => writeTablesRegistry(d, tables, null));
    upsertRegistryTable(a, { id: "t_a", name: "Operations" });
    upsertRegistryTable(b, { id: "t_a", position: 4 });
    merge();
    expect(readTablesRegistry(a)).toEqual(readTablesRegistry(b));
    expect(readTablesRegistry(a).find((t) => t.id === "t_a")).toEqual({ id: "t_a", name: "Operations", position: 4 });
  });
});

describe("table document", () => {
  it("round-trips players and the use case, sharing nothing with the caller", () => {
    const doc = new Y.Doc();
    const players = ["Ana", " Ben "];
    writePlayers(doc, players);
    players.push("Cy");
    writeUseCaseBlank(doc, BACK_LINE, 0, "work orders");
    const state = readTableDoc(doc);
    expect(state.players).toEqual(["Ana", "Ben"]);
    expect(state.useCase[BACK_LINE]![0]).toBe("work orders");
    state.players.push("Dee");
    expect(readTableDoc(doc).players).toEqual(["Ana", "Ben"]);
  });

  it("reads players stored as JSON text or as garbage", () => {
    const doc = new Y.Doc();
    const t = doc.getMap(MAP.table);
    t.set("players", JSON.stringify(["Ana", 5, "", null, "Ben"]));
    expect(readTableDoc(doc).players).toEqual(["Ana", "5", "Ben"]);
    t.set("players", "not json [");
    expect(readTableDoc(doc).players).toEqual([]);
    t.set("players", { 0: "Ana" });
    expect(readTableDoc(doc).players).toEqual([]);
    t.set(
      "players",
      Array.from({ length: 100 }, (_, i) => `P${i}`),
    );
    expect(readTableDoc(doc).players).toHaveLength(LIMITS.players);
  });

  it("sets up a table without writing empty blanks", () => {
    const doc = new Y.Doc();
    initTableDoc(doc, { players: ["Ana"] });
    expect([...doc.getMap(MAP.table).keys()]).toEqual(["players"]);
    const seen = watch(doc);
    writePlayers(doc, ["Ana"]);
    writeUseCaseBlank(doc, BACK_LINE, 0, "");
    expect(seen).toEqual([]);
  });
});

describe("entries", () => {
  it("round-trips an entry; its document decides its table and confidentiality", () => {
    const doc = new Y.Doc();
    const e = entry({ id: "e_1", table: "t_a", card: "W1", type: "cause", text: "Dispatch waits on paper" });
    writeEntry(doc, e);
    expect(readEntries(doc, HOME)).toEqual([e]);
    expect(readEntry(doc, "e_1", { tableId: "t_b", confidential: true })).toEqual({
      ...e,
      table: "t_b",
      confidential: true,
    });
    expect(hasEntry(doc, "e_1")).toBe(true);
    expect(readEntry(doc, "e_2", HOME)).toBeNull();
  });

  it("routes confidential entries to the table's private document", () => {
    expect(entryDocRef("ws_1", { table: "t_a", confidential: false })).toEqual({
      kind: "table",
      workshopId: "ws_1",
      tableId: "t_a",
    });
    expect(entryDocRef("ws_1", { table: "t_a", confidential: true })).toEqual({
      kind: "private",
      workshopId: "ws_1",
      tableId: "t_a",
    });
  });

  it("orders entries by time, then id, and skips damaged ones", () => {
    const doc = new Y.Doc();
    writeEntry(doc, entry({ id: "e_b", table: "t_a" }));
    writeEntry(doc, entry({ id: "e_a", table: "t_a" }));
    writeEntry(doc, entry({ id: "e_0", table: "t_a", at: "2026-12-11T10:00:00.000Z" }));
    const map = doc.getMap(MAP.entries);
    map.set("bad id", { text: "x" });
    map.set("e_n", 42);
    map.set("e_p", { text: "  stored as JSON\u0007 ", type: "bogus", at: "never" });
    const list = readEntries(doc, HOME);
    expect(list.map((e) => e.id)).toEqual(["e_p", "e_a", "e_b", "e_0"]);
    expect(list[0]).toMatchObject({ text: "stored as JSON", type: "answer", at: EPOCH_ISO, table: "t_a" });
  });

  it("writes only the fields that changed", () => {
    const doc = new Y.Doc();
    const e = entry({ id: "e_1", table: "t_a" });
    writeEntry(doc, e);
    const seen = watch(doc);
    writeEntry(doc, { ...e });
    expect(seen).toEqual([]);
    writeEntry(doc, { ...e, starred: true });
    expect(seen).toHaveLength(1);
    expect(readEntry(doc, "e_1", HOME)!.starred).toBe(true);
  });

  it("keeps concurrent edits to different fields of one entry", () => {
    const e = entry({ id: "e_1", table: "t_a" });
    const { a, b, merge } = forked((d) => writeEntry(d, e, null));
    updateEntryField(a, "e_1", "text", "Edited on A");
    updateEntryField(b, "e_1", "starred", true);
    merge();
    expect(readEntry(a, "e_1", HOME)).toEqual({ ...e, text: "Edited on A", starred: true });
    expect(readEntries(b, HOME)).toEqual(readEntries(a, HOME));
  });

  it("never brings a deleted note back with an edit", () => {
    const [a, b] = pair();
    writeEntry(a, entry({ id: "e_1", table: "t_a" }));
    expect(removeEntry(b, "e_1")).toBe(true);
    const seen = watch(a);
    expect(updateEntryField(a, "e_1", "text", "too late")).toBe(false);
    expect(seen).toEqual([]);
    expect(readEntries(a, HOME)).toEqual([]);
    expect(removeEntry(a, "e_1")).toBe(false);
  });

  it("turns a plain stored entry into a map on its first edit", () => {
    const doc = new Y.Doc();
    doc.getMap(MAP.entries).set("e_1", { text: "plain", at: "2026-12-11T09:00:00.000Z", who: "Ana" });
    expect(updateEntryField(doc, "e_1", "starred", true)).toBe(true);
    expect(doc.getMap(MAP.entries).get("e_1")).toBeInstanceOf(Y.Map);
    expect(readEntry(doc, "e_1", HOME)).toMatchObject({ text: "plain", who: "Ana", starred: true });
  });

  it("refuses an invalid id", () => {
    expect(() => writeEntry(new Y.Doc(), { ...entry({ id: "e_1", table: "t_a" }), id: "../x" })).toThrow(
      /Invalid entry id/,
    );
  });

  it("reads text, arrays, and binary stored under an entry id as no entry, and never edits them", () => {
    const doc = new Y.Doc();
    const map = doc.getMap(MAP.entries);
    map.set("e_text", new Y.Text("hello"));
    map.set("e_array", Y.Array.from(["a"]));
    map.set("e_bin", new Uint8Array([1, 2, 3]));
    writeEntry(doc, entry({ id: "e_ok", table: "t_a" }));
    expect(readEntries(doc, HOME).map((e) => e.id)).toEqual(["e_ok"]);
    const seen = watch(doc);
    for (const id of ["e_text", "e_array", "e_bin"]) {
      expect(hasEntry(doc, id)).toBe(false);
      expect(readEntry(doc, id, HOME)).toBeNull();
      expect(updateEntryField(doc, id, "text", "typed")).toBe(false);
    }
    expect(seen).toEqual([]);
  });

  it("turns a plain stored entry with odd nested values into a map without throwing", () => {
    const writer = new Y.Doc();
    // Stored as one JSON value; on the reading device "__proto__": null leaves the nested object without a prototype.
    writer.getMap(MAP.entries).set("e_1", JSON.parse('{"text":"plain","who":"Ana","link":{"__proto__":null,"x":1}}'));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(writer), REMOTE);
    expect(updateEntryField(doc, "e_1", "starred", true)).toBe(true);
    expect(doc.getMap(MAP.entries).get("e_1")).toBeInstanceOf(Y.Map);
    expect(readEntry(doc, "e_1", HOME)).toMatchObject({ text: "plain", who: "Ana", link: null, starred: true });
  });

  it("reads an object stored with a __proto__ key the same on every device, from its own fields", () => {
    const writer = new Y.Doc();
    writer.getMap(MAP.entries).set("e_1", JSON.parse('{"__proto__":{"text":"inherited"},"who":"Ana"}'));
    // The first receiver decodes it with another prototype; one that gets it from there decodes a plain object.
    const first = new Y.Doc();
    Y.applyUpdate(first, Y.encodeStateAsUpdate(writer), REMOTE);
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first), REMOTE);
    expect(Object.getPrototypeOf(first.getMap(MAP.entries).get("e_1"))).not.toBe(Object.prototype);
    const read = [writer, first, second].map((doc) => readEntries(doc, HOME));
    expect(read[0]).toMatchObject([{ id: "e_1", who: "Ana", text: "" }]);
    expect(read[1]).toEqual(read[0]);
    expect(read[2]).toEqual(read[0]);
    expect(hasEntry(first, "e_1")).toBe(true);
  });
});

describe("hostile nesting", () => {
  /** A document from another device that nests maps `depth` deep under one key, after `setup` wrote the rest. */
  function nested(mapName: string, key: string, setup?: (writer: Y.Doc) => void, depth = 5000): Y.Doc {
    const writer = new Y.Doc();
    setup?.(writer);
    writer.transact(() => {
      let cur = new Y.Map<unknown>();
      writer.getMap(mapName).set(key, cur);
      for (let i = 0; i < depth; i++) {
        const next = new Y.Map<unknown>();
        cur.set("text", next);
        cur = next;
      }
    });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(writer), REMOTE);
    return doc;
  }

  const staged = (w: Y.Doc): void =>
    writeSpotlight(w, newSpotlight({ session: "current-state", table: "t_a", seed: 3 }));
  it.each([
    ["an entry", () => expect(readEntries(nested(MAP.entries, "e_1"), HOME)).toMatchObject([{ id: "e_1", text: "" }])],
    [
      "a table",
      () => expect(readTablesRegistry(nested(MAP.tables, "t_a"))).toMatchObject([{ id: "t_a", position: 0 }]),
    ],
    ["a suggestion", () => expect(readSuggestions(nested(MAP.suggestions, "sg_1"))).toEqual([])],
    ["the clock", () => expect(readClock(nested(MAP.clock, "status"))).toEqual(idleClock())],
    ["the banner", () => expect(readBanner(nested(MAP.banner, "text"))).toBeNull()],
    ["a Spotlight deck", () => expect(readSpotlight(nested(MAP.spotlight, "order"), "t_a")).toBeNull()],
    [
      "the card on the stage",
      () => expect(readSpotlight(nested(MAP.spotlight, "current", staged), "t_a")).toMatchObject({ current: null }),
    ],
  ])("cannot exhaust the stack through %s", (_where, check) => check());
});

describe("Spotlight", () => {
  const drawn = (): Spotlight => {
    const r = spotlightDraw(newSpotlight({ session: "current-state", table: "t_a", seed: 9 }), {
      players: 3,
      now: BASE_TIME,
    });
    if (!r.ok) throw new Error(r.reason);
    return r.spotlight;
  };

  it("round-trips a running Spotlight, and the document decides its table", () => {
    const doc = new Y.Doc();
    const sp = drawn();
    writeSpotlight(doc, sp);
    expect(readSpotlight(doc, "t_a")).toEqual(sp);
    expect(readSpotlight(doc, "t_b")!.table).toBe("t_b");
    expect([...doc.getMap(MAP.spotlight).keys()].sort()).toEqual([...SPOTLIGHT_FIELDS].sort());
  });

  it("stores copies, so a caller's later change cannot reach the document", () => {
    const doc = new Y.Doc();
    const sp = drawn();
    writeSpotlight(doc, sp);
    sp.order.reverse();
    sp.current!.turn = 99;
    expect(readSpotlight(doc, "t_a")).toEqual(drawn());
  });

  it("reads none, a cleared one, and a damaged one as null", () => {
    const doc = new Y.Doc();
    expect(readSpotlight(doc, "t_a")).toBeNull();
    writeSpotlight(doc, drawn());
    writeSpotlight(doc, null);
    expect(doc.getMap(MAP.spotlight).size).toBe(0);
    expect(readSpotlight(doc, "t_a")).toBeNull();
    doc.getMap(MAP.spotlight).set("order", ["W1", "<script>"]);
    expect(readSpotlight(doc, "t_a")).toBeNull();
  });

  it("writes the play group whole every time, and a setting only when it changes", () => {
    const doc = new Y.Doc();
    const sp = drawn();
    writeSpotlight(doc, sp);
    const seen = watch(doc);
    const play = Object.fromEntries(SPOTLIGHT_PLAY_FIELDS.map((f) => [f, sp[f]])) as unknown as SpotlightPlay;
    writeSpotlightPlay(doc, play);
    expect(seen).toHaveLength(1);
    writeSpotlightSetting(doc, "answerSeconds", sp.answerSeconds);
    expect(seen).toHaveLength(1);
    writeSpotlightSetting(doc, "answerSeconds", 45);
    expect(readSpotlight(doc, "t_a")).toEqual({ ...sp, answerSeconds: 45 });
  });

  it("converges on one writer's whole play state, never a mix of two", () => {
    const base = drawn();
    const { a, b, merge } = forked((d) => writeSpotlight(d, base, null));
    const fromA = { ...spotlightAdvance(base, 3), running: false, remaining: 4_000 };
    const fromB = spotlightAdvance(base, 3, 2);
    const play = (sp: Spotlight) =>
      Object.fromEntries(SPOTLIGHT_PLAY_FIELDS.map((f) => [f, sp[f]])) as unknown as SpotlightPlay;
    writeSpotlightPlay(a, play(fromA));
    writeSpotlightPlay(b, play(fromB));
    merge();
    const merged = readSpotlight(a, "t_a");
    expect(readSpotlight(b, "t_a")).toEqual(merged);
    expect([fromA, fromB]).toContainEqual(merged);
  });
});

describe("room clock and banner", () => {
  it("reads an idle standard round when no clock was set", () => {
    expect(readClock(new Y.Doc())).toEqual(idleClock());
  });

  it("round-trips the clock, writing every field together", () => {
    const doc = new Y.Doc();
    const clock = startClock(idleClock(), BASE_TIME);
    writeClock(doc, clock);
    expect(readClock(doc)).toEqual(clock);
    expect([...doc.getMap(MAP.clock).keys()].sort()).toEqual([...CLOCK_FIELDS].sort());
  });

  it("round-trips a custom round set before the start", () => {
    const doc = new Y.Doc();
    const clock = setCustomClock(idleClock(), { durationMs: 7 * 60_000, callAtMs: 5 * 60_000 });
    writeClock(doc, clock);
    expect(readClock(doc)).toEqual(clock);
    expect(doc.getMap(MAP.clock).get("preset")).toBe(CUSTOM_PRESET);
  });

  it("keeps a custom round's own timings in the document, beside the minutes added to it", () => {
    const doc = new Y.Doc();
    const custom = setCustomClock(idleClock(), { durationMs: 7 * 60_000, callAtMs: 5 * 60_000 });
    const longer = addClockMinute(startClock(custom, BASE_TIME), BASE_TIME + 1_000);
    expect([longer.durationMs, longer.baseDurationMs]).toEqual([8 * 60_000, 7 * 60_000]);
    writeClock(doc, longer);
    // Another device reads the round's own timings, not the longer ones, and its Reset goes back to them.
    expect(readClock(doc)).toEqual(longer);
    expect(resetClock(readClock(doc))).toMatchObject({ durationMs: 7 * 60_000, callAtMs: 5 * 60_000 });
  });

  it("normalizes a damaged clock", () => {
    const doc = new Y.Doc();
    doc.getMap(MAP.clock).set("status", "exploded");
    doc.getMap(MAP.clock).set("durationMs", "a lot");
    expect(readClock(doc)).toEqual(idleClock());
  });

  it("shows, replaces, and takes down the banner", () => {
    const doc = new Y.Doc();
    expect(readBanner(doc)).toBeNull();
    writeBanner(doc, { text: " Back in 5 minutes ", by: "Fran", at: "2026-12-11T09:00:00Z" });
    expect(readBanner(doc)).toEqual({ text: "Back in 5 minutes", by: "Fran", at: "2026-12-11T09:00:00.000Z" });
    writeBanner(doc, { text: "   ", by: "Fran", at: "" });
    expect(readBanner(doc)).toBeNull();
    doc.getMap(MAP.banner).set("text", { html: "<b>" });
    expect(readBanner(doc)).toBeNull();
  });
});

describe("suggestions", () => {
  const sg = (id: string, at: string, text = "Who owns the schedule?"): Suggestion => ({
    id,
    kind: "find-out",
    text,
    name: "Guest",
    at,
    status: "new",
    entryId: null,
    decidedBy: "",
    decidedAt: "",
  });

  it("lists suggestions oldest first and skips damaged ones", () => {
    const doc = new Y.Doc();
    writeSuggestion(doc, sg("sg_b", "2026-12-11T09:05:00.000Z"));
    writeSuggestion(doc, sg("sg_a", "2026-12-11T09:01:00.000Z"));
    doc.getMap(MAP.suggestions).set("sg_c", { text: "" });
    doc.getMap(MAP.suggestions).set("no way", { text: "bad key" });
    expect(readSuggestions(doc).map((s) => s.id)).toEqual(["sg_a", "sg_b"]);
  });

  it("refuses a suggestion without an id or text", () => {
    const doc = new Y.Doc();
    expect(() => writeSuggestion(doc, sg("sg_1", "2026-12-11T09:00:00.000Z", "  "))).toThrow();
    expect(() => writeSuggestion(doc, sg("not an id", "2026-12-11T09:00:00.000Z"))).toThrow();
    expect(readSuggestions(doc)).toEqual([]);
  });

  it("logs, dismisses, and reopens a suggestion", () => {
    const doc = new Y.Doc();
    writeSuggestion(doc, sg("sg_1", "2026-12-11T09:00:00.000Z"));
    const decided = { decidedBy: "Sam", decidedAt: "2026-12-11T09:10:00.000Z" };
    expect(decideSuggestion(doc, "sg_1", { status: "logged", entryId: "e_9", ...decided })).toBe(true);
    expect(readSuggestions(doc)[0]).toMatchObject({ status: "logged", entryId: "e_9", decidedBy: "Sam" });
    decideSuggestion(doc, "sg_1", { status: "dismissed", entryId: "e_9", ...decided });
    expect(readSuggestions(doc)[0]).toMatchObject({ status: "dismissed", entryId: null });
    decideSuggestion(doc, "sg_1", { status: "new", ...decided });
    expect(readSuggestions(doc)[0]).toMatchObject({ status: "new", entryId: null, decidedBy: "", decidedAt: "" });
    expect(decideSuggestion(doc, "sg_2", { status: "logged", ...decided })).toBe(false);
    expect(removeSuggestion(doc, "sg_1")).toBe(true);
    expect(removeSuggestion(doc, "sg_1")).toBe(false);
  });

  it("keeps the time a suggestion shows when it is decided, even one stored without a valid time", () => {
    const doc = new Y.Doc();
    doc.getMap(MAP.suggestions).set("sg_1", { text: "Who signs off?", at: "yesterday" });
    expect(readSuggestions(doc)[0]!.at).toBe(EPOCH_ISO);
    setTimeSource(() => BASE_TIME);
    decideSuggestion(doc, "sg_1", { status: "dismissed", decidedBy: "Sam", decidedAt: iso(BASE_TIME) });
    expect(readSuggestions(doc)[0]).toMatchObject({ at: EPOCH_ISO, status: "dismissed" });
  });
});
