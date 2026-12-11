import { describe, expect, it } from "vitest";
import { ACTIONS, LENS, LENSES, actionIdOf, cardOf, isActionKey } from "@gt/content";

describe("cardOf", () => {
  it("finds every numbered card by its canonical code", () => {
    for (const lens of LENSES) {
      for (const card of lens.cards) {
        const ref = cardOf(`${lens.code}${card.n}`);
        expect(ref).not.toBeNull();
        expect(ref!.lens).toBe(lens);
        expect(ref!.card).toBe(card);
        expect(ref!.code).toBe(`${lens.code}${card.n}`);
      }
    }
  });

  it("accepts lower case, padding, and a leading zero, and returns the canonical code", () => {
    expect(cardOf("w4")!.code).toBe("W4");
    expect(cardOf(" W04 ")!.code).toBe("W4");
    expect(cardOf("o10")!.code).toBe("O10");
    expect(cardOf("d1")!.lens).toBe(LENS.data);
  });

  it("returns null for anything that is not a numbered card", () => {
    const rejects: unknown[] = [
      "",
      "W",
      "W0",
      "W00",
      "W11",
      "W100",
      "W-1",
      "W1.5",
      "1W",
      "X1",
      "Z9",
      "WW1",
      "W 1",
      "park-it",
      "lens-key",
      "back",
      "__proto__",
      "constructor",
      "C1", // no lens has code C
      null,
      undefined,
      4,
      NaN,
      {},
      [],
      ["W1"],
      { code: "W1" },
      Symbol("W1"),
    ];
    for (const value of rejects) expect(cardOf(value), String(typeof value === "symbol" ? "symbol" : value)).toBeNull();
  });
});

describe("action keys", () => {
  it("strips the copy number from a deck key", () => {
    expect(actionIdOf("park-it#2")).toBe("park-it");
    expect(actionIdOf(" ask-why ")).toBe("ask-why");
    expect(actionIdOf("W4")).toBe("W4");
    expect(actionIdOf(null)).toBe("");
    expect(actionIdOf("#3")).toBe("");
  });

  it("recognizes every action, with or without a copy number", () => {
    for (const a of ACTIONS) {
      expect(isActionKey(a.id)).toBe(true);
      expect(isActionKey(`${a.id}#1`)).toBe(true);
      expect(isActionKey(`${a.id}#12`)).toBe(true);
    }
  });

  it("rejects numbered cards, unknown ids, and inherited names", () => {
    for (const value of ["W4", "park", "PARK-IT", "", "#1", "constructor", "__proto__#1", "toString", null, 3, {}]) {
      expect(isActionKey(value), String(value)).toBe(false);
    }
  });
});
