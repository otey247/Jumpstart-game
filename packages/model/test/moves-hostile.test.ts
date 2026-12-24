// What someone who can write one table's documents, and nothing else, can do to notes in other tables by writing
// markers and links there by hand: nothing that anyone sees, and nothing that takes long to read. A whole copy of the
// note under its id is another matter (docs/security.md, residual risk 16).

import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import {
  MAP,
  deleteMarkKey,
  entryItem,
  leaveMarkKey,
  noteReader,
  readMoveLink,
  tombstoneKey,
  writeEntry,
  type Entry,
} from "@gt/model";
import { docName } from "@gt/model";
import { entry, entryDocsOf, grant, view } from "./helpers.ts";
import { Room, homes, ref, type Device } from "./room.ts";

const FUTURE = 9e15;
const TABLE_B = docName(ref.table("t_b"));

/** A note in table B, and a scribe of table A whose documents hold whatever they like. */
function setup(): { room: Room; fac: Device; other: Device; participant: Device; own: Y.Map<unknown>; doc: Y.Doc } {
  const room = new Room([entry({ id: "e_1", table: "t_b", text: "Original text." })]);
  const fac = room.join(grant("facilitator"), "facilitator");
  const other = room.join(grant("facilitator"), "second facilitator");
  const participant = room.join(grant("participant"), "participant");
  const doc = room.join(grant("scribe", ["t_a"]), "hostile scribe").store.raw(ref.table("t_a"));
  return { room, fac, other, participant, doc, own: doc.getMap<unknown>(MAP.entries) };
}
const everyoneHears = (room: Room): void => {
  for (let i = 0; i < 2; i++) for (const d of room.devices) room.sync(d);
};
const flood = (own: Y.Map<unknown>): void => {
  for (let i = 0; i < 300; i++) own.set(tombstoneKey("e_1", [7, i]), { i: [7, i], s: [], a: FUTURE });
};

describe("someone who can write only another table", () => {
  it("does not delete a note with a link to a copy of it that was deleted before", () => {
    const { room, fac, own } = setup();
    const item = entryItem(room.server.raw(ref.table("t_b")), "e_1")!;
    let seen!: Entry;
    fac.edit((w) => {
      seen = { ...w.entries[0]! };
      w.entries.splice(0, 1);
    });
    room.flush();
    fac.edit((w) => void w.entries.push(seen));
    room.flush();
    const p = { t: "t_b", c: false, i: [...item], m: [7, 1], n: 1 };
    own.set(deleteMarkKey("e_1", [7, 7]), { i: [7, 7], p, a: 1, l: 2 ** 31 });
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([TABLE_B]);
    for (const d of room.devices) expect(d.note("e_1"), d.name).toBeDefined();
  });

  it("does not hide a note that was confidential once with a delete mark participants cannot check", () => {
    const { room, fac, participant, own } = setup();
    for (const confidential of [true, false]) {
      fac.edit((w) => void (w.entries[0]!.confidential = confidential));
      room.flush();
    }
    const link = readMoveLink(room.server.raw(ref.table("t_b")), "e_1")!;
    const p = { t: "t_b", c: true, i: [1, 1], m: [7, 1], n: 1, u: [link.path[0]] };
    own.set(deleteMarkKey("e_1", [7, 7]), { i: [7, 7], p, a: 1, l: 2 ** 31 });
    room.flush();
    expect(fac.note("e_1")).toBeDefined();
    expect(participant.note("e_1")).toBeDefined();
  });

  it("does not bring a deleted note back by crowding out the mark that says so", () => {
    const { room, fac, other, own } = setup();
    flood(own);
    everyoneHears(room);
    other.online = false;
    other.edit((w) => void (w.entries[0]!.table = "t_c"));
    fac.edit((w) => void w.entries.splice(0, 1));
    room.flush();
    other.online = true;
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([]);
  });

  it("does not show participants a confidential note by crowding out the mark that says so", () => {
    const { room, fac, other, participant, own } = setup();
    flood(own);
    everyoneHears(room);
    other.edit((w) => void (w.entries[0]!.table = "t_c"));
    fac.edit((w) => void (w.entries[0]!.confidential = true));
    for (const d of [fac, other]) {
      room.sync(d);
      room.sync(participant);
      if (d === fac) expect(participant.note("e_1")).toBeUndefined();
    }
    expect(participant.note("e_1")).toBeUndefined();
    room.flush();
    expect(participant.note("e_1")).toBeUndefined();
  });

  it("does not use up the numbers that say which value is the later one", () => {
    const { room, fac, other, own } = setup();
    own.set(tombstoneKey("e_1", [7, 7]), { i: [7, 7], s: [], a: FUTURE, n: 2 ** 31 });
    everyoneHears(room);
    fac.edit((w) => void (w.entries[0]!.text = "First."));
    room.flush();
    fac.edit((w) => void (w.entries[0]!.table = "t_c"));
    other.edit((w) => void (w.entries[0]!.text = "Second."));
    room.flush();
    expect(fac.mustNote("e_1")).toMatchObject({ table: "t_c", text: "Second." });
  });

  it("does not make a note slow to read, with every marker a document may hold", { timeout: 30_000 }, () => {
    const { room, own, doc } = setup();
    const P = 2 ** 31;
    const n = 250;
    doc.transact(() => {
      for (const id of ["e_1", "q_2", "q_3", "q_4"]) {
        if (id !== "e_1") writeEntry(doc, entry({ id, table: "t_a" }), "x");
        for (let i = 0; i < n; i++) {
          // Each says it came out of a copy nobody has, through moves the next one says it left by.
          const u = [((i + 1) % n) * 4, i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 3].map((clock) => [P, clock]);
          own.set(tombstoneKey(id, [7, i]), {
            i: [7, i],
            s: [],
            a: 1,
            p: { t: "t_b", c: false, i: [9, i], m: [i, 1], n: 1, u },
            d: [0, 1, 2, 3].map((k) => ["t_b", true, P, i * 4 + k]),
          });
        }
      }
      for (let i = 0; i < 500; i++) {
        own.set(leaveMarkKey("e_1", [7, 1], { tableId: "t_b", confidential: true }, [i, 3]), { i: [7, 1], a: 1 });
      }
    }, "x");
    everyoneHears(room);
    for (const d of room.devices) {
      const { docs, ids } = entryDocsOf(d.store);
      const from = performance.now();
      const reader = noteReader(docs);
      for (const id of ids) reader.shown(id);
      // A few milliseconds; it was seconds when every copy was compared with every other one.
      expect(performance.now() - from, d.name).toBeLessThan(500);
      expect(view(d.store).entries.find((e) => e.id === "e_1")?.text).toBe("Original text.");
    }
  });
});
