import { describe, expect, it } from "vitest";
import {
  canRead,
  canWrite,
  canWriteTable,
  docAccess,
  readableDocs,
  type Access,
  type DocKind,
  type DocRef,
  type Grant,
  type Role,
} from "@gt/model";

const ROLES: Role[] = ["facilitator", "scribe", "participant"];
const KINDS: DocKind[] = ["meta", "tables", "live", "table", "private", "spotlight"];
type Where = "own table" | "other table" | "other workshop";
const WHERE: Where[] = ["own table", "other table", "other workshop"];

/**
 * The contract's table (docs/architecture.md, "Realtime documents"), written out independently of docAccess.
 * "Own table" means a table the grant lists; it only matters for scribes.
 */
function expected(role: Role, kind: DocKind, where: Where, archived: boolean): Access {
  if (where === "other workshop") return "none";
  const owns = role === "scribe" && where === "own table";
  const cap = (a: Access): Access => (archived && a === "write" ? "read" : a);
  switch (kind) {
    case "meta":
    case "live":
      return cap(role === "facilitator" ? "write" : "read");
    case "tables":
      return "read";
    case "table":
    case "spotlight":
      return cap(role === "facilitator" || owns ? "write" : "read");
    case "private":
      return role === "facilitator" || owns ? cap("write") : "none";
  }
}

function refFor(kind: DocKind, where: Where): DocRef {
  const workshopId = where === "other workshop" ? "ws_other" : "ws_1";
  const tableId = where === "own table" ? "t_mine" : "t_theirs";
  return kind === "meta" || kind === "tables" || kind === "live" ? { kind, workshopId } : { kind, workshopId, tableId };
}

describe("docAccess", () => {
  it("matches the contract for every role, document kind, table, and archived state", () => {
    let cases = 0;
    for (const role of ROLES) {
      for (const archived of [false, true]) {
        const g: Grant = { workshopId: "ws_1", role, tableIds: ["t_mine"], archived };
        for (const kind of KINDS) {
          for (const where of WHERE) {
            const label = `${role} ${archived ? "archived" : "active"} ${kind} ${where}`;
            expect(docAccess(g, refFor(kind, where)), label).toBe(expected(role, kind, where, archived));
            cases++;
          }
        }
      }
    }
    expect(cases).toBe(3 * 2 * 6 * 3);
  });

  it("never gives write on an archived workshop or on the tables registry", () => {
    for (const role of ROLES) {
      const g: Grant = { workshopId: "ws_1", role, tableIds: ["t_mine"], archived: true };
      for (const kind of KINDS) expect(docAccess(g, refFor(kind, "own table"))).not.toBe("write");
      expect(docAccess({ ...g, archived: false }, refFor("tables", "own table"))).toBe("read");
    }
  });

  it("gives participants no private documents, even for a table they are listed on", () => {
    const g: Grant = { workshopId: "ws_1", role: "participant", tableIds: ["t_mine"], archived: false };
    expect(docAccess(g, refFor("private", "own table"))).toBe("none");
    expect(docAccess(g, refFor("table", "own table"))).toBe("read");
  });

  it("treats a facilitator's table list as irrelevant", () => {
    const g: Grant = { workshopId: "ws_1", role: "facilitator", tableIds: [], archived: false };
    expect(docAccess(g, refFor("private", "other table"))).toBe("write");
  });

  it("reads access levels", () => {
    expect([canRead("none"), canRead("read"), canRead("write")]).toEqual([false, true, true]);
    expect([canWrite("none"), canWrite("read"), canWrite("write")]).toEqual([false, false, true]);
  });
});

describe("readableDocs and canWriteTable", () => {
  it("list what a scribe can open, with names and access", () => {
    const g: Grant = { workshopId: "ws_1", role: "scribe", tableIds: ["t_mine"], archived: false };
    const docs = readableDocs(g, ["t_mine", "t_theirs"]);
    expect(docs.map((d) => [d.name, d.access])).toEqual([
      ["ws:ws_1:meta", "read"],
      ["ws:ws_1:tables", "read"],
      ["ws:ws_1:live", "read"],
      ["ws:ws_1:t:t_mine", "write"],
      ["ws:ws_1:t:t_mine:p", "write"],
      ["ws:ws_1:t:t_mine:sp", "write"],
      ["ws:ws_1:t:t_theirs", "read"],
      ["ws:ws_1:t:t_theirs:sp", "read"],
    ]);
    expect(canWriteTable(g, "t_mine")).toBe(true);
    expect(canWriteTable(g, "t_theirs")).toBe(false);
    expect(canWriteTable({ ...g, archived: true }, "t_mine")).toBe(false);
  });

  it("never list private documents for participants", () => {
    const g: Grant = { workshopId: "ws_1", role: "participant", tableIds: ["t_mine"], archived: false };
    const docs = readableDocs(g, ["t_mine", "t_theirs"]);
    expect(docs.some((d) => d.ref.kind === "private")).toBe(false);
    expect(docs.every((d) => d.access === "read")).toBe(true);
  });
});
