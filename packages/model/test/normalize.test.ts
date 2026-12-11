import { describe, expect, it } from "vitest";
import { CHALLENGE, SPOT_SECONDS, spDeckKeys } from "@gt/content";
import {
  ENTRY_DATA_FIELDS,
  ENTRY_FIELDS,
  ID_RE,
  LIMITS,
  MAX_SPOTLIGHT_DECK,
  blanksIn,
  fitLines,
  normalizeBanner,
  normalizeEntry,
  normalizeEntryField,
  normalizeOfflineWorkshop,
  normalizeSpotlight,
  normalizeSuggestion,
  normalizeTable,
  normalizeWorkshop,
  safeId,
  validSpKey,
} from "@gt/model";

const AT = "2026-12-11T09:00:00.000Z";
const SCRIPT = `"><img src=x onerror="window.__pwn=1">`;
const HOSTILE: unknown[] = [
  null,
  undefined,
  0,
  NaN,
  "",
  "text",
  true,
  [],
  [1, 2],
  {},
  Symbol("s"),
  () => 1,
  new Date(0),
];

describe("safeId", () => {
  it("keeps valid ids and replaces anything else with a new id of the right kind", () => {
    expect(safeId("e_abc", "e")).toBe("e_abc");
    expect(safeId(" t_1 ", "t")).toBe("t_1");
    for (const bad of [SCRIPT, "", "a b", "x".repeat(65), null, {}, "é"]) {
      const id = safeId(bad, "e");
      expect(id).toMatch(/^e_[0-9a-z]{16}$/);
      expect(ID_RE.test(id)).toBe(true);
    }
  });
});

describe("fitLines", () => {
  const lines = [{ text: "A ___ and ___." }, { text: "No blanks." }, { text: "One ___" }];

  it("shapes values to the template: one array per line, one string per blank", () => {
    expect(fitLines(lines, [["x", "y", "extra"], ["ignored"], "solo"])).toEqual([["x", "y"], [], ["solo"]]);
    expect(fitLines(lines, undefined)).toEqual([["", ""], [], [""]]);
    expect(fitLines(lines, "not an array")).toEqual([["", ""], [], [""]]);
    expect(fitLines(lines, [[1, { a: 1 }], null, [null]])).toEqual([["", ""], [], [""]]);
  });

  it("cleans and caps each blank", () => {
    expect(fitLines(lines, [["  two  words ", "a\nb"]])[0]).toEqual(["two words", "a b"]);
    expect(fitLines(lines, [["x".repeat(2000)]])[0]![0]).toHaveLength(LIMITS.blank);
  });

  it("matches the Challenge card's blanks", () => {
    const front = fitLines(CHALLENGE.lines, undefined);
    expect(front.map((l) => l.length)).toEqual(CHALLENGE.lines.map((l) => blanksIn(l.text)));
  });
});

describe("normalizeTable", () => {
  it("rebuilds a table field by field", () => {
    const t = normalizeTable(
      { id: "t_1", name: "  Ops  ", position: "2", players: [" Ana ", "", 4, null, "Ben"], useCase: [["  x "]] },
      0,
    );
    expect(t).toEqual({
      id: "t_1",
      name: "Ops",
      position: 2,
      players: ["Ana", "4", "Ben"],
      useCase: fitLines(CHALLENGE.back.lines, [["x"]]),
    });
  });

  it("survives hostile input", () => {
    for (const v of HOSTILE) {
      const t = normalizeTable(v, 3);
      expect(ID_RE.test(t.id)).toBe(true);
      expect(t.name).toBe("Table 4");
      expect(t.position).toBe(3);
      expect(t.players).toEqual([]);
    }
    const t = normalizeTable({ id: SCRIPT, name: SCRIPT, players: Array(1000).fill("p"), position: Infinity }, 0);
    expect(t.id).not.toBe(SCRIPT);
    expect(t.name).toBe(SCRIPT.slice(0, LIMITS.name)); // text is kept: rendering escapes it
    expect(t.players).toHaveLength(LIMITS.players);
    expect(t.position).toBe(0);
  });
});

describe("normalizeEntry", () => {
  it("fills every field with the companion's defaults", () => {
    const e = normalizeEntry({ id: "e_1", at: AT }, {})!;
    expect(e).toEqual({
      id: "e_1",
      at: AT,
      session: "current-state",
      table: "",
      card: null,
      action: null,
      lens: null,
      type: "answer",
      fromType: null,
      outcome: "answered",
      text: "",
      who: "",
      tag: null,
      confidential: false,
      starred: false,
      link: null,
      askWho: "",
      owner: "",
      due: "",
      group: "",
      how: "",
      result: "",
      source: "log",
    });
    expect(Object.keys(e).sort()).toEqual(["id", ...ENTRY_FIELDS].sort());
  });

  it("derives the lens from the card for lens notes only", () => {
    expect(normalizeEntry({ card: "w4", type: "answer" })!.lens).toBe("workflow");
    expect(normalizeEntry({ card: "W4", type: "cause" })!.lens).toBe("workflow");
    expect(normalizeEntry({ card: "W4", type: "find-out" })!.lens).toBeNull();
    expect(normalizeEntry({ card: "W4", lens: "data" })!.lens).toBe("data");
    expect(normalizeEntry({ card: "W4" })!.card).toBe("W4");
  });

  it("keeps valid enumerations and drops invalid ones", () => {
    const e = normalizeEntry({
      session: "full",
      action: "park-it",
      type: "parked",
      fromType: "answer",
      outcome: "find-out",
      tag: "measured",
      group: "before-commit",
      source: "spotlight",
      link: "e_2",
      table: "t_1",
    })!;
    expect([e.session, e.action, e.type, e.fromType, e.outcome, e.tag, e.group, e.source, e.link, e.table]).toEqual([
      "full",
      "park-it",
      "parked",
      "answer",
      "find-out",
      "measured",
      "before-commit",
      "spotlight",
      "e_2",
      "t_1",
    ]);
    const bad = normalizeEntry({
      session: "constructor",
      action: "__proto__",
      type: "toString",
      fromType: 1,
      outcome: "won",
      tag: {},
      group: "later",
      source: "api",
      link: SCRIPT,
      table: SCRIPT,
      card: "W11",
      lens: "hasOwnProperty",
    })!;
    expect([
      bad.session,
      bad.action,
      bad.type,
      bad.fromType,
      bad.outcome,
      bad.tag,
      bad.group,
      bad.source,
      bad.link,
      bad.table,
      bad.card,
      bad.lens,
    ]).toEqual(["current-state", null, "answer", null, "answered", null, "", "log", null, "", null, null]);
  });

  it("caps and cleans free text", () => {
    const e = normalizeEntry({
      text: `  ${"x".repeat(5000)}  `,
      who: "y".repeat(500),
      how: "a\u0000b\r\nc",
      result: ["array"],
      askWho: { name: "obj" },
      owner: "  Ana   Lee ",
      due: "Friday\nnoon",
    })!;
    expect(e.text).toHaveLength(LIMITS.text);
    expect(e.who).toHaveLength(LIMITS.name);
    expect(e.how).toBe("ab\nc");
    expect(e.result).toBe("");
    expect(e.askWho).toBe("");
    expect(e.owner).toBe("Ana Lee");
    expect(e.due).toBe("Friday noon");
  });

  it("canonicalizes the time and falls back for a missing one", () => {
    expect(normalizeEntry({ at: "2026-12-11T10:00:00+01:00" })!.at).toBe(AT);
    expect(normalizeEntry({ at: "yesterday" }, { fallbackAt: AT })!.at).toBe(AT);
  });

  it("reads truthy flags as the companion does", () => {
    expect(normalizeEntry({ confidential: "yes", starred: 1 })).toMatchObject({ confidential: true, starred: true });
    expect(normalizeEntry({ confidential: 0, starred: "" })).toMatchObject({ confidential: false, starred: false });
  });

  it("returns null for non-objects, and for a missing id when one is required", () => {
    for (const v of [null, undefined, "x", 3, [], [{}]]) expect(normalizeEntry(v)).toBeNull();
    expect(normalizeEntry({ text: "x" }, { requireId: true })).toBeNull();
    expect(normalizeEntry({ id: SCRIPT }, { requireId: true })).toBeNull();
    expect(normalizeEntry({ id: SCRIPT })!.id).toMatch(/^e_/);
  });

  it("ignores inherited and extra properties", () => {
    const proto = { text: "from the prototype", confidential: true };
    const e = normalizeEntry(Object.assign(Object.create(proto) as object, { id: "e_1", extra: "x" }))!;
    expect(e).not.toHaveProperty("extra");
    // Inherited values are read like own ones, as in the companion, but only through the same normalizers.
    expect(e.text).toBe("from the prototype");
  });
});

describe("normalizeEntryField", () => {
  it("accepts values a field can hold, normalized", () => {
    expect(normalizeEntryField("text", "  hi  ")).toBe("hi");
    expect(normalizeEntryField("card", "w4")).toBe("W4");
    expect(normalizeEntryField("card", null)).toBeNull();
    expect(normalizeEntryField("starred", true)).toBe(true);
    expect(normalizeEntryField("group", "")).toBe("");
    expect(normalizeEntryField("at", "2026-12-11T09:00:00Z")).toBe(AT);
  });

  it("refuses values a field cannot hold", () => {
    expect(normalizeEntryField("type", "bogus")).toBeUndefined();
    expect(normalizeEntryField("starred", "true")).toBeUndefined();
    expect(normalizeEntryField("text", 5)).toBeUndefined();
    expect(normalizeEntryField("link", SCRIPT)).toBeUndefined();
    expect(normalizeEntryField("at", "now")).toBeUndefined();
    expect(normalizeEntryField("session", null)).toBeUndefined();
    expect(normalizeEntryField("table" as never, "t_1")).toBeUndefined();
    expect(normalizeEntryField("__proto__" as never, "x")).toBeUndefined();
  });

  it("covers every data field", () => {
    expect([...ENTRY_DATA_FIELDS].sort()).toEqual(
      ENTRY_FIELDS.filter((f) => f !== "table" && f !== "confidential").sort(),
    );
  });
});

describe("normalizeSpotlight", () => {
  const order = spDeckKeys("current-state");
  const base = { session: "current-state", table: "t_1", seed: 42, order, pos: 3, turn: 2, dir: -1 };

  it("validates every deck key", () => {
    expect(validSpKey("W1")).toBe(true);
    expect(validSpKey("park-it#2")).toBe(true);
    expect(validSpKey("w1")).toBe(false);
    expect(validSpKey("W01")).toBe(false);
    expect(validSpKey("dance#1")).toBe(false);
    expect(validSpKey("park-it")).toBe(false);
    expect(validSpKey(SCRIPT)).toBe(false);
    expect(normalizeSpotlight({ ...base, order: [...order, SCRIPT] })).toBeNull();
    expect(normalizeSpotlight({ ...base, order: "W1" })).toBeNull();
    expect(normalizeSpotlight({ ...base, order: Array(MAX_SPOTLIGHT_DECK + 1).fill("W1") })).toBeNull();
    for (const v of HOSTILE) expect(normalizeSpotlight(v)).toBeNull();
  });

  it("rebuilds the state with the companion's clamps", () => {
    const sp = normalizeSpotlight({
      ...base,
      game: -2,
      pos: 999,
      readSeconds: `15"><img src=x>`,
      answerSeconds: 9999,
      nextLens: "constructor",
      drawn: -5,
      buildOn: "yes",
      seed: -1,
    })!;
    expect(sp.game).toBe(0);
    expect(sp.pos).toBe(order.length);
    expect(sp.readSeconds).toBe(SPOT_SECONDS.read);
    expect(sp.answerSeconds).toBe(600);
    expect(sp.nextLens).toBeNull();
    expect(sp.drawn).toBe(0);
    expect(sp.buildOn).toBe(true);
    expect(sp.seed).toBe(4294967295);
    expect(sp.dir).toBe(-1);
    expect(sp.order).not.toBe(order);
  });

  it("needs a card on the stage for any phase but idle", () => {
    expect(normalizeSpotlight({ ...base, phase: "answer" })!.phase).toBe("idle");
    const cur = { key: "W1", turn: "1.7", at: "2026-12-11T09:00:00Z" };
    const sp = normalizeSpotlight({ ...base, phase: "answer", current: cur })!;
    expect(sp.phase).toBe("answer");
    expect(sp.current).toEqual({ key: "W1", turn: 1, at: AT });
    expect(normalizeSpotlight({ ...base, phase: "dance", current: cur })!.phase).toBe("idle");
    expect(normalizeSpotlight({ ...base, current: { key: SCRIPT } })!.current).toBeNull();
  });

  it("stops the timer offline and keeps it running when live", () => {
    const running = {
      ...base,
      current: { key: "W1", turn: 0, at: AT },
      phase: "read",
      running: true,
      endsAt: 1000,
      remaining: 500,
      total: 15000,
    };
    expect(normalizeSpotlight(running)).toMatchObject({ running: false, endsAt: 0, remaining: 500, total: 15000 });
    expect(normalizeSpotlight(running, { live: true })).toMatchObject({
      running: true,
      endsAt: 1000,
      remaining: 500,
      total: 15000,
    });
    // A live timer needs a timed phase and an end time.
    expect(normalizeSpotlight({ ...running, endsAt: 0 }, { live: true })!.running).toBe(false);
    expect(normalizeSpotlight({ ...running, phase: "time" }, { live: true })!.running).toBe(false);
    expect(normalizeSpotlight({ ...running, running: "true" }, { live: true })!.running).toBe(false);
  });

  it("takes the table from the document when given", () => {
    expect(normalizeSpotlight({ ...base, table: SCRIPT })!.table).toBeNull();
    expect(normalizeSpotlight({ ...base, table: "t_other" }, { table: "t_1" })!.table).toBe("t_1");
  });
});

describe("normalizeWorkshop (hosted)", () => {
  it("keeps tables with real ids, in position order, without duplicates", () => {
    const w = normalizeWorkshop({
      id: "ws_1",
      tables: [
        { id: "t_b", name: "B", position: 2 },
        { id: SCRIPT, name: "bad" },
        { id: "t_a", name: "A", position: 1 },
        { id: "t_b", name: "B again", position: 0 },
        "junk",
      ],
    });
    expect(w.tables.map((t) => [t.id, t.name])).toEqual([
      ["t_a", "A"],
      ["t_b", "B"],
    ]);
  });

  it("keeps entries with real ids on known tables, ordered by time then id", () => {
    const w = normalizeWorkshop({
      tables: [{ id: "t_a" }],
      entries: [
        { id: "e_2", at: "2026-12-11T09:00:02Z", table: "t_a" },
        { id: "e_1", at: "2026-12-11T09:00:02Z", table: "t_a" },
        { id: "e_0", at: "2026-12-11T09:00:01Z", table: "t_a" },
        { id: "e_3", table: "t_gone" },
        { id: SCRIPT, table: "t_a" },
        { id: "e_0", at: "2026-12-11T09:00:09Z", table: "t_a", text: "duplicate" },
      ],
    });
    expect(w.entries.map((e) => e.id)).toEqual(["e_0", "e_1", "e_2"]);
    expect(w.entries[0]!.text).toBe("");
  });

  it("gives every table a Spotlight key without trusting inherited names", () => {
    const order = spDeckKeys("current-state");
    const w = normalizeWorkshop({
      tables: [{ id: "constructor" }, { id: "__proto__" }, { id: "t_a" }],
      spotlights: JSON.parse(
        `{"__proto__": {"order": ${JSON.stringify(order)}}, "t_a": {"order": ["W1"], "running": true}}`,
      ),
    });
    expect(Object.keys(w.spotlights).sort()).toEqual(["__proto__", "constructor", "t_a"]);
    expect(w.spotlights.constructor).toBeNull();
    expect(w.spotlights.__proto__!.order).toEqual(order);
    expect(w.spotlights.__proto__!.table).toBe("__proto__");
    expect(w.spotlights.t_a!.order).toEqual(["W1"]);
    expect(Object.getPrototypeOf(w.spotlights)).toBeNull();
  });

  it("falls back for every top-level field", () => {
    for (const v of HOSTILE) {
      const w = normalizeWorkshop(v, { fallbackAt: AT });
      expect(ID_RE.test(w.id)).toBe(true);
      expect(w.tables).toEqual([]);
      expect(w.entries).toEqual([]);
      expect(w.session).toBe("current-state");
      expect(w.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(w.createdAt).toBe(AT);
      expect(w.challenge.front).toEqual(fitLines(CHALLENGE.lines, undefined));
    }
  });
});

describe("normalizeOfflineWorkshop", () => {
  it("always has a table and puts every entry on a real one", () => {
    const w = normalizeOfflineWorkshop({ entries: [{ id: "e_1" }, { id: "e_2", table: SCRIPT }] });
    expect(w.tables).toHaveLength(1);
    expect(w.tables[0]!.name).toBe("Table 1");
    expect(w.entries.every((e) => e.table === w.tables[0]!.id)).toBe(true);
    expect(w.spotlight).toBeNull();
    expect(w.ui).toEqual({});
  });

  it("replaces hostile ids and keeps only plain preferences", () => {
    const w = normalizeOfflineWorkshop({
      id: SCRIPT,
      tables: [{ id: SCRIPT, name: "Table 1" }],
      entries: [{ id: SCRIPT, table: SCRIPT, link: SCRIPT }],
      ui: { logTable: "t_1", big: "x".repeat(500), nested: { a: 1 }, [SCRIPT]: 1, n: 2, f: Infinity },
    });
    for (const id of [w.id, w.tables[0]!.id, w.entries[0]!.id]) expect(ID_RE.test(id)).toBe(true);
    expect(w.entries[0]!.link).toBeNull();
    expect(w.entries[0]!.table).toBe(w.tables[0]!.id);
    expect(w.ui).toEqual({ logTable: "t_1", big: "x".repeat(200), n: 2 });
  });

  it("keeps preferences named like Object.prototype keys as plain data", () => {
    const w = normalizeOfflineWorkshop(JSON.parse('{"ui":{"__proto__":null,"constructor":"x","toString":true}}'));
    expect(Object.getPrototypeOf(w.ui)).toBe(Object.prototype);
    expect(Object.keys(w.ui).sort()).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.prototype.hasOwnProperty.call(w.ui, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(w.ui))).toEqual(
      JSON.parse('{"__proto__":null,"constructor":"x","toString":true}'),
    );
  });

  it("keeps the offline Spotlight stopped", () => {
    const w = normalizeOfflineWorkshop({
      tables: [{ id: "t_1" }],
      entries: [],
      spotlight: { order: ["W1"], running: true, endsAt: 5, current: { key: "W1" }, phase: "read" },
    });
    expect(w.spotlight).toMatchObject({ running: false, endsAt: 0, phase: "read" });
  });
});

describe("suggestions and banner", () => {
  it("normalizes a suggestion and drops one without text", () => {
    expect(normalizeSuggestion({ id: "sg_1", text: "  Who owns it? ", name: "Ana", at: AT })).toEqual({
      id: "sg_1",
      kind: "find-out",
      text: "Who owns it?",
      name: "Ana",
      at: AT,
      status: "new",
      entryId: null,
      decidedBy: "",
      decidedAt: "",
    });
    expect(
      normalizeSuggestion({ id: "sg_1", kind: "parked", text: "x", status: "logged", entryId: "e_1", decidedAt: AT }),
    ).toMatchObject({
      kind: "parked",
      status: "logged",
      entryId: "e_1",
      decidedAt: AT,
    });
    expect(
      normalizeSuggestion({ id: "sg_1", kind: "weird", status: "weird", entryId: SCRIPT, text: "x" }),
    ).toMatchObject({
      kind: "find-out",
      status: "new",
      entryId: null,
    });
    expect(normalizeSuggestion({ id: "sg_1", text: "   " })).toBeNull();
    for (const v of HOSTILE) expect(normalizeSuggestion(v)).toBeNull();
  });

  it("normalizes the banner and drops an empty one", () => {
    expect(normalizeBanner({ text: " Back at 2:30\n please ", by: "Host", at: AT })).toEqual({
      text: "Back at 2:30 please",
      by: "Host",
      at: AT,
    });
    expect(normalizeBanner({ text: "x".repeat(400) })!.text).toHaveLength(LIMITS.banner);
    expect(normalizeBanner({ text: "" })).toBeNull();
    for (const v of HOSTILE) expect(normalizeBanner(v)).toBeNull();
  });
});
