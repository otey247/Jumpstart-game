import { describe, expect, it } from "vitest";
import {
  TABLE_DOC_KINDS,
  WORKSHOP_DOC_KINDS,
  allDocRefs,
  docName,
  isId,
  newId,
  parseDocName,
  randomToken,
  tableDocRefs,
  workshopDocRefs,
  type DocRef,
} from "@gt/model";

describe("ids", () => {
  it("makes prefixed base-36 ids that pass ID_RE", () => {
    const seen = new Set<string>();
    for (const prefix of ["ws", "t", "e", "sg", "c"] as const) {
      for (let i = 0; i < 50; i++) {
        const id = newId(prefix);
        expect(id).toMatch(new RegExp(`^${prefix}_[0-9a-z]{16}$`));
        expect(isId(id)).toBe(true);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(250);
    expect(randomToken(40)).toMatch(/^[0-9a-z]{40}$/);
  });

  it("checks ids", () => {
    expect(isId("A-z_0")).toBe(true);
    expect(isId("x".repeat(64))).toBe(true);
    for (const bad of ["", "x".repeat(65), "a b", "a:b", "a/b", "é", null, 5, {}]) expect(isId(bad)).toBe(false);
  });
});

describe("document names", () => {
  const refs: DocRef[] = [
    { kind: "meta", workshopId: "ws_1" },
    { kind: "tables", workshopId: "ws_1" },
    { kind: "live", workshopId: "ws_1" },
    { kind: "table", workshopId: "ws_1", tableId: "t_1" },
    { kind: "private", workshopId: "ws_1", tableId: "t_1" },
    { kind: "spotlight", workshopId: "ws_1", tableId: "t_1" },
  ];

  it("follow the contract's names", () => {
    expect(refs.map(docName)).toEqual([
      "ws:ws_1:meta",
      "ws:ws_1:tables",
      "ws:ws_1:live",
      "ws:ws_1:t:t_1",
      "ws:ws_1:t:t_1:p",
      "ws:ws_1:t:t_1:sp",
    ]);
  });

  it("round-trip through parseDocName", () => {
    for (const ref of refs) expect(parseDocName(docName(ref))).toEqual(ref);
    const long = { kind: "spotlight", workshopId: "w".repeat(64), tableId: "t".repeat(64) } as const;
    expect(parseDocName(docName(long))).toEqual(long);
    // Table ids that look like document kinds stay table ids.
    for (const tableId of ["meta", "tables", "live", "p", "sp", "t"]) {
      for (const kind of TABLE_DOC_KINDS) {
        const ref = { kind, workshopId: "ws_1", tableId };
        expect(parseDocName(docName(ref))).toEqual(ref);
      }
    }
  });

  it("refuse to name a document from a bad id", () => {
    expect(() => docName({ kind: "meta", workshopId: "ws:1" })).toThrow(/workshop id/);
    expect(() => docName({ kind: "meta", workshopId: "" })).toThrow();
    expect(() => docName({ kind: "table", workshopId: "ws_1" })).toThrow(/table id/);
    expect(() => docName({ kind: "table", workshopId: "ws_1", tableId: "t:1" })).toThrow(/table id/);
    expect(() => docName({ kind: "private", workshopId: "ws_1", tableId: "x".repeat(65) })).toThrow();
    expect(() => docName({ kind: "meta", workshopId: "ws_1", tableId: "t_1" })).toThrow(/no table id/);
  });

  it("parse nothing that is not exactly a known shape", () => {
    const bad = [
      "",
      "ws",
      "ws:",
      "ws:ws_1",
      "ws:ws_1:",
      "ws:ws_1:unknown",
      "ws:ws_1:meta:",
      "ws:ws_1:meta:x",
      "ws:ws_1:t",
      "ws:ws_1:t:",
      "ws:ws_1:t:t_1:",
      "ws:ws_1:t:t_1:x",
      "ws:ws_1:t:t_1:p:sp",
      "ws:ws_1:t:t 1",
      "WS:ws_1:meta",
      "xws:ws_1:meta",
      " ws:ws_1:meta",
      "ws:ws_1:meta\n",
      "ws:ws/1:meta",
      `ws:${"x".repeat(65)}:meta`,
      `ws:ws_1:t:${"x".repeat(65)}`,
      `ws:${"w".repeat(64)}:t:${"t".repeat(64)}:sp${"x".repeat(100)}`,
    ];
    for (const name of bad) expect(parseDocName(name), JSON.stringify(name)).toBeNull();
    expect(parseDocName(5 as unknown as string)).toBeNull();
    expect(parseDocName(null as unknown as string)).toBeNull();
  });

  it("list a workshop's documents", () => {
    expect(workshopDocRefs("ws_1").map((r) => r.kind)).toEqual([...WORKSHOP_DOC_KINDS]);
    expect(tableDocRefs("ws_1", "t_1").map(docName)).toEqual(["ws:ws_1:t:t_1", "ws:ws_1:t:t_1:p", "ws:ws_1:t:t_1:sp"]);
    expect(allDocRefs("ws_1", ["t_1", "t_2"])).toHaveLength(9);
  });
});
