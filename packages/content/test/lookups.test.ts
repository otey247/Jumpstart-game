import { describe, expect, it } from "vitest";
import {
  ACTION,
  ACTION_IDS,
  ACTIONS,
  CHALLENGE,
  DEFAULT_SESSION,
  ENTRY_TYPE_IDS,
  FIND_GROUP_IDS,
  FIND_GROUPS,
  GAME,
  LABELS,
  LENS,
  LENS_BY_CODE,
  LENS_IDS,
  LENS_TYPES,
  LENSES,
  MAPPING,
  OUTCOME,
  OUTCOME_IDS,
  OUTCOMES,
  SESSION,
  SESSION_IDS,
  SESSIONS,
  SPOT,
  SPOT_SECONDS,
  SPOT_TARGET,
  TAG,
  TAG_IDS,
  TAGS,
  TYPE,
  TYPES,
  ZONES,
  deckSize,
  hostSignal,
  isActionId,
  isEntryTypeId,
  isFindGroupId,
  isLensId,
  isOutcomeId,
  isSessionId,
  isTagId,
  sessionCodes,
  signalAdvice,
  spDeckKeys,
  spGames,
  spLenses,
  str,
  typeset,
} from "@gt/content";

describe("game content", () => {
  it("is frozen, so no caller can change the shared content", () => {
    expect(Object.isFrozen(GAME)).toBe(true);
    expect(Object.isFrozen(GAME.lenses[0]!.cards[0])).toBe(true);
    expect(() => {
      (GAME.lenses as unknown as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it("names the id unions exactly as the JSON does", () => {
    expect(SESSIONS.map((s) => s.id)).toEqual([...SESSION_IDS]);
    expect(LENSES.map((l) => l.id)).toEqual([...LENS_IDS]);
    expect(ACTIONS.map((a) => a.id)).toEqual([...ACTION_IDS]);
    expect(TYPES.map((t) => t.id)).toEqual([...ENTRY_TYPE_IDS]);
    expect(OUTCOMES.map((o) => o.id)).toEqual([...OUTCOME_IDS]);
    expect(TAGS.map((t) => t.id)).toEqual([...TAG_IDS]);
    expect(FIND_GROUPS.map((g) => g.id)).toEqual([...FIND_GROUP_IDS]);
  });
});

describe("lookups", () => {
  it("index lenses by id and by code", () => {
    expect(LENSES).toHaveLength(6);
    for (const lens of LENSES) {
      expect(LENS[lens.id]).toBe(lens);
      expect(LENS_BY_CODE[lens.code]).toBe(lens);
      expect(lens.cards.map((c) => c.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
    expect(LENS_BY_CODE.W!.id).toBe("workflow");
    expect(LENS_BY_CODE.O!.id).toBe("opportunity");
  });

  it("index actions, sessions, entry types, outcomes, and tags by id", () => {
    for (const a of ACTIONS) expect(ACTION[a.id]).toBe(a);
    for (const s of SESSIONS) expect(SESSION[s.id]).toBe(s);
    for (const t of TYPES) expect(TYPE[t.id]).toBe(t);
    for (const o of OUTCOMES) expect(OUTCOME[o.id]).toBe(o);
    for (const t of TAGS) expect(TAG[t.id]).toBe(t);
  });

  it("answer nothing for inherited property names", () => {
    for (const hostile of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      expect(LENS[hostile]).toBeUndefined();
      expect(ACTION[hostile]).toBeUndefined();
      expect(SESSION[hostile]).toBeUndefined();
      expect(TYPE[hostile]).toBeUndefined();
      expect(isLensId(hostile)).toBe(false);
      expect(isSessionId(hostile)).toBe(false);
      expect(isActionId(hostile)).toBe(false);
      expect(isEntryTypeId(hostile)).toBe(false);
      expect(isOutcomeId(hostile)).toBe(false);
      expect(isTagId(hostile)).toBe(false);
      expect(isFindGroupId(hostile)).toBe(false);
    }
  });

  it("guard ids", () => {
    expect(isSessionId("full")).toBe(true);
    expect(isSessionId("FULL")).toBe(false);
    expect(isSessionId(4)).toBe(false);
    expect(isLensId("data")).toBe(true);
    expect(isLensId(" data")).toBe(false);
    expect(isActionId("park-it")).toBe(true);
    expect(isActionId("park-it#1")).toBe(false);
    expect(isEntryTypeId("ground-truth")).toBe(true);
    expect(isOutcomeId("name-it")).toBe(true);
    expect(isTagId("guessed")).toBe(true);
    expect(isFindGroupId("before-commit")).toBe(true);
    expect(isFindGroupId(null)).toBe(false);
  });

  it("map every lens and harvest zone", () => {
    for (const id of [...LENS_IDS, "findOut", "groundTruths", "parkingLot", "theirSide", "newAngle"]) {
      expect(MAPPING[id], id).toBeDefined();
      expect(MAPPING[id]!.lens).toBe(id);
    }
  });

  it("build the companion's zones with their glyphs and mat questions", () => {
    expect(Object.keys(ZONES)).toEqual(["findOut", "parkingLot", "groundTruths"]);
    for (const zone of Object.values(ZONES)) {
      expect(zone.name).toBe(GAME.harvest[zone.id].name);
      expect(zone.question).toBe(GAME.mat.zones[zone.id].question);
      expect(zone.glyph).toBe(GAME.harvest[zone.id].glyph || zone.glyph);
      expect(zone.glyph.length).toBeGreaterThan(0);
      expect(zone.h).toBe(GAME.harvest[zone.id]);
    }
  });

  it("read Spotlight settings from the content", () => {
    expect(SPOT.changes.length).toBeGreaterThan(0);
    expect(SPOT_SECONDS).toEqual({
      read: GAME.companion.spotlight.readSeconds,
      answer: GAME.companion.spotlight.answerSeconds,
    });
    expect(SPOT_SECONDS).toEqual({ read: 15, answer: 30 });
    expect(SPOT_TARGET).toBe(3);
  });

  it("expose the labels, the Challenge card, and the lens entry types", () => {
    expect(LABELS).toBe(GAME.companion.labels);
    expect(CHALLENGE).toBe(GAME.specialCards.challenge);
    expect(CHALLENGE.lines.length).toBeGreaterThan(0);
    expect([...LENS_TYPES].sort()).toEqual(["answer", "cause", "new-angle", "their-side"]);
    expect(DEFAULT_SESSION).toBe("current-state");
  });
});

describe("session helpers", () => {
  it("list a session's card codes in lens order", () => {
    const codes = sessionCodes("current-state");
    expect(codes).toHaveLength(30);
    expect(codes.slice(0, 2)).toEqual(["W1", "W2"]);
    expect(codes.at(-1)).toBe("D10");
    expect(sessionCodes("full")).toHaveLength(60);
    expect(sessionCodes("nope")).toEqual([]);
    expect(sessionCodes("constructor")).toEqual([]);
  });

  it("count a session deck with its action cards", () => {
    for (const s of SESSIONS) {
      const actions = s.includeActions ? Object.values(s.actionCounts).reduce((a, b) => a + b, 0) : 0;
      expect(deckSize(s)).toBe(s.lenses.length * 10 + actions);
    }
    expect(deckSize({ lenses: ["workflow"], includeActions: false, actionCounts: { "park-it": 3 } })).toBe(10);
    expect(deckSize({ lenses: ["workflow"], includeActions: true, actionCounts: { "park-it": 3 } })).toBe(13);
  });

  it("split the Full game into its two games", () => {
    expect(spGames("current-state")).toBeNull();
    expect(spGames("unknown")).toBeNull();
    const games = spGames("full");
    expect(games).toHaveLength(2);
    expect(spLenses("full", 0)).toEqual(games![0]!.lenses);
    expect(spLenses("full", 1)).toEqual(games![1]!.lenses);
    // Out-of-range games clamp, as the companion's Math.min does.
    expect(spLenses("full", 7)).toEqual(games![1]!.lenses);
    expect(spLenses("full", -3)).toEqual(games![0]!.lenses);
    expect(spLenses("use-cases")).toEqual(["people", "value", "opportunity"]);
    expect(spLenses("nope")).toEqual([]);
  });

  it("build the unshuffled Spotlight deck with numbered action copies", () => {
    const s = SESSION["current-state"]!;
    const keys = spDeckKeys("current-state");
    expect(keys).toHaveLength(deckSize(s));
    expect(keys.slice(0, 10)).toEqual(sessionCodes("current-state").slice(0, 10));
    if (s.includeActions) {
      for (const [id, n] of Object.entries(s.actionCounts)) {
        for (let i = 1; i <= n; i++) expect(keys).toContain(`${id}#${i}`);
      }
    }
    expect(new Set(keys).size).toBe(keys.length);
    expect(spDeckKeys("full", 1).filter((k) => /^[A-Z]\d+$/.test(k))).toHaveLength(30);
    expect(spDeckKeys("nope")).toEqual([]);
  });
});

describe("text helpers", () => {
  it("coerce like the companion's str without inventing object text", () => {
    expect(str("  a b  ")).toBe("a b");
    expect(str(4)).toBe("4");
    expect(str(false)).toBe("false");
    expect(str(null)).toBe("");
    expect(str(undefined)).toBe("");
    expect(str({ toString: () => "x" })).toBe("");
    expect(str(["a"])).toBe("");
  });

  it("find host signals and turn them into advice", () => {
    const signal = hostSignal(/fewer than two answers/i);
    expect(signal).toMatch(/fewer than two answers/i);
    expect(signalAdvice(signal)).not.toMatch(/^[a-z]/);
    expect(signalAdvice(signal)).not.toContain(":");
    expect(hostSignal(/no such signal anywhere/)).toBe("");
    expect(signalAdvice("Rounds running long: call time early.")).toBe("Call time early.");
    expect(signalAdvice(null)).toBe("");
  });

  it("typeset quotes, apostrophes, and ellipses without escaping", () => {
    expect(typeset(`He said "it's fine"...`)).toBe("He said “it’s fine”…");
    expect(typeset('("quoted")')).toBe("(“quoted”)");
    expect(typeset("<b>")).toBe("<b>");
    expect(typeset(null)).toBe("");
  });
});
