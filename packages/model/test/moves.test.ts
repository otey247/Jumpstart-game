// A note moved between documents, or deleted, while someone else edits it: two replicas of every document (a
// device's and the server's), the server's passes in between, and devices that are offline for part of it.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  ID_RE,
  MAP,
  MARKER_LIMITS,
  deleteMarkKey,
  docName,
  duplicateEdits,
  entryIdOfKey,
  entryItem,
  isMarkerKey,
  lateKey,
  leaveMarkKey,
  markersToDrop,
  normalizeDeleteMark,
  normalizeLeaveMark,
  normalizeMoveLink,
  normalizeTombstone,
  parseMarkerKey,
  planCopySteps,
  planSourceSteps,
  readEntries,
  readEntry,
  readMoveLink,
  removeEntry,
  staleLeaveMarks,
  tombstoneJson,
  tombstoneKey,
  writeDuplicateEdits,
  writeEntry,
  type DocRef,
  type Entry,
  type EntryHome,
} from "@gt/model";
import { DocStore, REMOTE, SERVER, canon, entry, entryDocsOf, grant, rng, settle, sync, view } from "./helpers.ts";
import { Device, Room, homeOfDoc, homes, markers, ref, start, unfinished } from "./room.ts";

describe("a note moved while another device edits it", () => {
  it("keeps a field edit made offline when the note is marked confidential meanwhile", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline by the scribe.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    // The server finished the move: the public document holds no copy, and a tombstone that says nothing of the note.
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(fac.mustNote("e_1")).toMatchObject({ confidential: true, text: "Original text." });

    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({ confidential: true, text: "Edited offline by the scribe." });
      expect(canon(d.live)).toEqual(canon(view(d.store)));
      expect(d.recovered).toEqual([]);
    }
    expect(scribe.late).toBe(1);
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    // The late field is gone from the public document again.
    expect(markers(room.server).filter((m) => m.includes("~f~"))).toEqual([]);
  });

  it("keeps a field edit made offline when the note is moved to another table meanwhile", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { text: "Edited offline by the scribe.", starred: true },
      );
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_b";
    });
    room.flush();
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        table: "t_b",
        confidential: false,
        text: "Edited offline by the scribe.",
        starred: true,
      });
    }
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_b"))]);
    expect(scribe.recovered).toEqual([]);
  });

  it("keeps an edit the server already had when a device that never saw it moves the note", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Fixed by the facilitator.";
    });
    room.flush();
    scribe.online = true;
    // The moved note reaches the server before its pass: every reader already shows the edit on it.
    sync(scribe.store, room.server);
    expect(view(room.server).entries.filter((e) => e.id === "e_1")).toEqual([
      expect.objectContaining({ confidential: true, text: "Fixed by the facilitator." }),
    ]);
    room.flush();
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({ confidential: true, text: "Fixed by the facilitator." });
    }
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(readEntry(room.server.raw(ref.private("t_a")), "e_1", { tableId: "t_a", confidential: true })).toMatchObject(
      { text: "Fixed by the facilitator." },
    );
  });

  it("keeps what the mover changed over what the old copy held", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { confidential: true, text: "Reworded as it was hidden." },
      );
    });
    fac.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { text: "Fixed by the facilitator.", who: "Ana" },
      );
    });
    room.flush();
    scribe.online = true;
    room.flush();
    // Two edits to one field at once: one of them wins, as it would without the move. The other field is kept.
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        confidential: true,
        text: "Reworded as it was hidden.",
        who: "Ana",
      });
    }
  });

  it("keeps an edit made to a note after it moved over one that reaches its old copy late", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline, before the move was known.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited on the moved note.";
    });
    room.flush();
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) expect(d.mustNote("e_1").text, d.name).toBe("Edited on the moved note.");
    expect(markers(room.server).filter((m) => m.includes("~f~"))).toEqual([]);
  });

  it("follows a note through several moves, and through a move back to where it was", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline by the scribe.";
    });
    // Offline too, so none of the old copies is gone when the next move is made.
    fac.online = false;
    for (const change of [{ confidential: true }, { table: "t_b" }, { confidential: false }, { table: "t_a" }]) {
      fac.edit((w) => {
        Object.assign(
          w.entries.find((e) => e.id === "e_1")!,
          change,
        );
      });
      expect(fac.mustNote("e_1")).toMatchObject(change);
    }
    expect(view(fac.store).entries.filter((e) => e.id === "e_1")).toHaveLength(1);
    fac.online = true;
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        table: "t_a",
        confidential: false,
        text: "Edited offline by the scribe.",
      });
      expect(d.recovered).toEqual([]);
    }
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
  });

  it("carries a later edit to the old copy down too, and never an older value over a newer one", () => {
    const { room, fac, scribe } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    // The mover is offline through two moves; the old copies stay on the server meanwhile.
    fac.online = false;
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_b", who: "Set by the mover" },
      );
    });
    scribe.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { text: "First edit.", who: "Set on the old copy" },
      );
    });
    room.flush();
    fac.online = true;
    sync(fac.store, room.server);
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Second edit.";
    });
    sync(scribe.store, room.server);
    room.flush();
    for (const d of [fac, scribe, other]) {
      if (d === scribe) continue;
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        table: "t_b",
        confidential: true,
        text: "Second edit.",
        who: "Set by the mover",
      });
    }
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_b"))]);
  });

  it("says nothing more of an edit the server held when it took the old copy away", () => {
    const { room, fac, scribe } = start();
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited before the move.";
    });
    room.sync(scribe);
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    expect(scribe.late + fac.late).toBe(0);
    for (const d of [fac, scribe]) expect(d.mustNote("e_1").text, d.name).toBe("Edited before the move.");
  });

  it("leaves it to the server to say what someone else set on a copy that a device replaced", () => {
    const { room, fac, scribe } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    // Marked confidential and back, offline: the copy this leaves replaces the one the others hold.
    fac.online = false;
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = false;
    });
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Set by the scribe.";
    });
    room.sync(scribe);
    room.sync(other);
    fac.online = true;
    room.sync(fac);
    room.sync(other);
    room.sync(scribe);
    // The scribe speaks for the value it set, the server for the value it held; a device that only received it does not.
    expect(other.late).toBe(0);
    expect(scribe.late).toBe(1);
    room.flush();
    expect(other.late).toBe(0);
    for (const d of [fac, scribe, other]) expect(d.mustNote("e_1").text, d.name).toBe("Set by the scribe.");
  });

  it("keeps an edit made to a later copy over one made to an earlier copy that comes back after it", () => {
    const { room, fac, scribe } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Set on the first copy.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    other.online = false;
    other.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Set on the second copy.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = false;
    });
    room.flush();
    other.online = true;
    room.flush();
    expect(fac.mustNote("e_1").text).toBe("Set on the second copy.");
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe, other]) expect(d.mustNote("e_1").text, d.name).toBe("Set on the second copy.");
    expect(markers(room.server).filter((k) => k.includes(" ~f~"))).toEqual([]);
  });
});

describe("a note moved many times by a device that is offline", () => {
  it("is one note in its last home, though it passed through one document three times", () => {
    const { room, fac, scribe } = start([
      entry({ id: "e_1", table: "t_a", confidential: true, text: "Original text." }),
    ]);
    const other = room.join(grant("facilitator"), "second facilitator");
    fac.online = false;
    const route: Array<[string, boolean]> = [
      ["t_b", true],
      ["t_b", false],
      ["t_a", false],
      ["t_b", false],
      ["t_c", false],
      ["t_c", true],
      ["t_c", false],
      ["t_a", false],
      ["t_b", false],
    ];
    for (const [table, confidential] of route) {
      fac.edit((w) => {
        Object.assign(
          w.entries.find((e) => e.id === "e_1")!,
          { table, confidential },
        );
      });
      // The device shows the note where it put it, and nowhere else.
      expect(canon(fac.live)).toEqual(canon(view(fac.store)));
    }
    // Meanwhile someone edits the note where it was at the start.
    other.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.who = "Dee";
    });
    room.flush();
    fac.online = true;
    room.flush();
    room.flush();
    for (const d of [fac, other]) {
      expect(d.live.entries.filter((e) => e.id === "e_1")).toEqual([
        expect.objectContaining({ table: "t_b", confidential: false, who: "Dee", text: "Original text." }),
      ]);
      expect(d.recovered).toEqual([]);
    }
    expect(scribe.mustNote("e_1")).toMatchObject({ table: "t_b", confidential: false, who: "Dee" });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_b"))]);
  });
});

describe("a note deleted while another device moves it", () => {
  it("stays deleted when a device that was offline had marked it confidential", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      w.entries.splice(
        w.entries.findIndex((e) => e.id === "e_1"),
        1,
      );
    });
    room.flush();
    scribe.online = true;
    // Before the server has done anything about it, no reader shows the copy the scribe brings.
    sync(scribe.store, room.server);
    expect(view(room.server).entries.map((e) => e.id)).not.toContain("e_1");
    expect(scribe.note("e_1")).toBeUndefined();
    room.flush();
    for (const d of [fac, scribe]) expect(d.note("e_1"), d.name).toBeUndefined();
    expect(homes(room.server, "e_1")).toEqual([]);
    expect(scribe.recovered).toEqual([]);
  });

  it("is deleted when a device that was offline deleted it and it was marked confidential meanwhile", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.splice(
        w.entries.findIndex((e) => e.id === "e_1"),
        1,
      );
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    expect(fac.mustNote("e_1").confidential).toBe(true);
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) expect(d.note("e_1"), d.name).toBeUndefined();
    expect(homes(room.server, "e_1")).toEqual([]);
  });

  it("is deleted when it was moved to another table meanwhile, before or after the server finished the move", () => {
    for (const finished of [true, false]) {
      const { room, fac, scribe } = start();
      scribe.online = false;
      scribe.edit((w) => {
        w.entries.length = 0;
      });
      fac.online = finished;
      fac.edit((w) => {
        w.entries.find((e) => e.id === "e_1")!.table = "t_c";
      });
      room.flush();
      fac.online = true;
      scribe.online = true;
      room.flush();
      for (const d of [fac, scribe]) expect(d.note("e_1"), `${d.name} ${finished}`).toBeUndefined();
      expect(homes(room.server, "e_1")).toEqual([]);
    }
  });

  it("comes back with an undo of the delete, though the copy the delete took with it is still in the document", () => {
    const { room, fac, scribe } = start();
    // The scribe marks the note confidential and takes that back before the server's pass: a new copy where it was.
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = false;
    });
    room.sync(scribe);
    room.pass();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
    // The facilitator, who saw none of it, deletes the note it still sees: the copy the scribe's moves began with.
    const kept = { ...fac.mustNote("e_1") };
    fac.edit((w) => {
      w.entries.splice(0, 1);
    });
    room.sync(fac);
    room.sync(scribe);
    // The delete wins, before the server has taken the note's last copy away.
    expect(homes(fac.store, "e_1")).toEqual([docName(ref.table("t_a"))]);
    expect(fac.note("e_1")).toBeUndefined();
    expect(scribe.note("e_1")).toBeUndefined();

    // Undo: the note is written again, as a note of its own, not into the copy that is on its way out.
    fac.edit((w) => {
      w.entries.push(kept);
    });
    expect(view(fac.store).entries.map((e) => e.id)).toEqual(["e_1"]);
    room.flush();
    for (const d of [fac, scribe]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({ table: "t_a", confidential: false, text: "Original text." });
      expect(canon(d.live)).toEqual(canon(view(d.store)));
    }
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
  });

  it("is deleted in every place two moves at once took it to, by someone who saw only one of them", () => {
    for (const finished of [true, false]) {
      const { room, fac, scribe } = start();
      const other = room.join(grant("facilitator"), "second facilitator");
      // One facilitator marks the note confidential while the other moves it to another table.
      fac.edit((w) => {
        w.entries.find((e) => e.id === "e_1")!.confidential = true;
      });
      other.online = false;
      other.edit((w) => {
        w.entries.find((e) => e.id === "e_1")!.table = "t_b";
      });
      room.sync(fac);
      if (finished) room.pass();
      // The scribe of the first table sees the note where the first move took it, and deletes it.
      room.sync(scribe);
      expect(scribe.mustNote("e_1")).toMatchObject({ table: "t_a", confidential: true });
      scribe.edit((w) => {
        w.entries.length = 0;
      });
      room.sync(scribe);
      other.online = true;
      room.sync(other);
      // Nobody who can read the delete mark shows the copy the second move left, even before the server's pass.
      for (const d of [fac, scribe, other]) {
        room.sync(d);
        expect(d.note("e_1"), `${d.name} ${finished}`).toBeUndefined();
      }
      const guest = room.join(grant("participant"), "participant");
      room.flush();
      for (const d of [fac, scribe, other, guest]) expect(d.note("e_1"), `${d.name} ${finished}`).toBeUndefined();
      expect(homes(room.server, "e_1")).toEqual([]);
    }
  });

  it("leaves a note written again under the same id alone", () => {
    const { room, fac, scribe } = start();
    fac.edit((w) => {
      w.entries.length = 0;
    });
    room.flush();
    // Brought back, as an undo or a merge does.
    fac.edit((w) => {
      w.entries.push(entry({ id: "e_1", table: "t_a", text: "Written again." }));
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    for (const d of [fac, scribe]) expect(d.mustNote("e_1"), d.name).toMatchObject({ text: "Written again." });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
  });

  it("drops an edit made offline to a note someone deleted, as before", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline.";
    });
    fac.edit((w) => {
      w.entries.length = 0;
    });
    room.flush();
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) expect(d.note("e_1"), d.name).toBeUndefined();
    expect(scribe.recovered).toEqual([]);
    expect(scribe.late).toBe(0);
  });
});

describe("a note two moves at once took to two places", () => {
  /** One facilitator marks the note confidential; the other, offline, moves it to another table and edits it there. */
  function split(): { room: Room; fac: Device; scribe: Device; other: Device } {
    const { room, fac, scribe } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    other.online = false;
    other.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_b";
    });
    other.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited where it went.";
    });
    return { room, fac, scribe, other };
  }

  it("is one note at the server's next pass, with what someone changed in the place that loses", () => {
    const { room, fac, scribe, other } = split();
    room.flush();
    other.online = true;
    room.sync(other);
    room.pass();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    room.flush();
    for (const d of [fac, scribe, other]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        table: "t_a",
        confidential: true,
        text: "Edited where it went.",
      });
      expect(d.recovered, d.name).toEqual([]);
    }
  });

  it("is still found when the leave mark of one move is missing, and keeps its edit", () => {
    const { room, fac, scribe, other } = split();
    // Nothing links the copy at table B: the document that says it left table A for there does not say so.
    const item = entryItem(other.store.raw(ref.table("t_a")), "e_1")!;
    const { move } = readMoveLink(other.store.raw(ref.table("t_b")), "e_1")!;
    const leaving = leaveMarkKey("e_1", item, { tableId: "t_b", confidential: false }, move);
    const publicA = other.store.raw(ref.table("t_a")).getMap(MAP.entries);
    expect(publicA.has(leaving)).toBe(true);
    publicA.delete(leaving);
    room.flush();
    other.online = true;
    room.flush();
    const both = [docName(ref.private("t_a")), docName(ref.table("t_b"))].sort();
    expect(homes(room.server, "e_1")).toEqual(both);
    expect(duplicateEdits(entryDocsOf(room.server).docs, "e_1")).toMatchObject({
      home: { tableId: "t_a", confidential: true },
      fields: [["text", "Edited where it went.", 1]],
      from: [{ tableId: "t_b", confidential: false }],
    });

    // A device that shows the confidential copy moves it on: the duplicate stays, for the server to take the edit
    // from. (Without an edit in it, the move would take the duplicate away.)
    expect(fac.mustNote("e_1")).toMatchObject({ confidential: true, text: "Original text." });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_c";
    });
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_c")), docName(ref.table("t_b"))].sort());

    // The server's part: the edit goes into the note, then the duplicate goes.
    const { docs } = entryDocsOf(room.server);
    const edits = duplicateEdits(docs, "e_1")!;
    expect(edits).toMatchObject({
      home: { tableId: "t_c", confidential: true },
      fields: [["text", "Edited where it went.", 1]],
    });
    const target = docs.doc(edits.home)!;
    target.transact(() => expect(writeDuplicateEdits(target, "e_1", edits)).toBe(true), SERVER);
    expect(duplicateEdits(docs, "e_1")).toBeNull();
    removeEntry(room.server.raw(ref.table("t_b")), "e_1", SERVER);
    room.flush();
    for (const d of [fac, other]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        table: "t_c",
        confidential: true,
        text: "Edited where it went.",
      });
    }
    expect(scribe.note("e_1")).toBeUndefined();
  });

  it("keeps what was set on the copy that stays over what was set on the other at the same time", () => {
    const { room, fac } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Set on the copy that stays.";
    });
    other.online = false;
    other.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_b", text: "Set on the way out." },
      );
    });
    room.flush();
    other.online = true;
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(other.mustNote("e_1")).toMatchObject({ table: "t_a", text: "Set on the copy that stays." });
  });
});

describe("a note two people move to one place at once", () => {
  const find = (w: { entries: Entry[] }, id = "e_1"): Entry => w.entries.find((e) => e.id === id)!;

  /** Both mark the note confidential, neither having seen the other do it. */
  function both(): { room: Room; fac: Device; scribe: Device } {
    const { room, fac, scribe } = start();
    fac.edit((w) => void (find(w).confidential = true));
    scribe.edit((w) => void (find(w).confidential = true));
    return { room, fac, scribe };
  }

  // Yjs keeps one of the two copies: the client ids, which are random, say which. Each order is tried.
  for (const first of ["fac", "scribe"] as const) {
    it(`keeps what each set on the copy they made, whichever Yjs keeps (${first} first)`, () => {
      const { room, fac, scribe } = both();
      fac.edit((w) => void (find(w).text = "Reworded by the facilitator."));
      scribe.edit((w) => void (find(w).who = "Named by the scribe"));
      room.sync(first === "fac" ? fac : scribe);
      room.flush();
      expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
      for (const d of [fac, scribe]) {
        expect(d.mustNote("e_1"), d.name).toMatchObject({
          confidential: true,
          text: "Reworded by the facilitator.",
          who: "Named by the scribe",
        });
        expect(d.recovered, d.name).toEqual([]);
      }
      expect(unfinished(room.server)).toEqual([]);
    });

    it(`is deleted when one of them deletes the copy they made (${first} deletes)`, () => {
      const { room, fac, scribe } = both();
      (first === "fac" ? fac : scribe).edit((w) => void (w.entries = w.entries.filter((e) => e.id !== "e_1")));
      room.flush();
      expect(homes(room.server, "e_1")).toEqual([]);
      for (const d of [fac, scribe]) expect(d.note("e_1"), d.name).toBeUndefined();
    });
  }

  it("is one note where it went last, when each goes on moving it while away", () => {
    const { room, fac } = both();
    fac.online = false;
    const other = room.join(grant("facilitator"), "second facilitator");
    other.online = false;
    fac.edit((w) => void (find(w).table = "t_b"));
    fac.edit((w) => void (find(w).table = "t_c"));
    fac.edit((w) => void (find(w).text = "Reworded at the third table."));
    other.edit((w) => void (find(w).table = "t_b"));
    other.edit((w) => void (find(w).who = "Named at the second"));
    for (const d of [fac, other]) {
      d.online = true;
      room.flush();
    }
    expect(homes(room.server, "e_1")).toHaveLength(1);
    for (const d of [fac, other]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({
        text: "Reworded at the third table.",
        who: "Named at the second",
      });
    }
  });
});

describe("a copy that two people replace at once", () => {
  it("still says where it left for, as far as either of them knew", () => {
    // Each of them moved the note out of table A and back, having heard of another move out of it than the other had.
    for (let t = 0; t < 6; t++) {
      const { room, fac } = start();
      const names = ["to B", "to C", "back one", "back two"];
      const [toB, toC, one, two] = names.map((n) => room.join(grant("facilitator"), n)) as Device[];
      toB!.edit((w) => void (w.entries[0]!.table = "t_b"));
      toC!.edit((w) => void (w.entries[0]!.table = "t_c"));
      const hears = (d: Device, from: Device): void =>
        Y.applyUpdate(d.store.raw(ref.table("t_a")), Y.encodeStateAsUpdate(from.store.raw(ref.table("t_a"))), REMOTE);
      hears(one!, toB!);
      hears(two!, toC!);
      for (const d of [one!, two!]) {
        d.edit((w) => void (w.entries[0]!.confidential = true));
        d.edit((w) => void (w.entries[0]!.confidential = false));
      }
      for (const d of t % 2 ? [one!, two!] : [two!, one!]) room.sync(d);
      room.sync(toB!);
      room.sync(toC!);
      room.flush();
      room.flush({ stale: () => true });
      expect(homes(room.server, "e_1")).toHaveLength(1);
      expect(fac.note("e_1")).toBeDefined();
    }
  });
});

describe("a note that is in two places when someone moves it on", () => {
  /** Marked confidential by one, moved to table B by another; a third holds both copies, which the server has not settled. */
  function split(): { room: Room; third: Device } {
    const { room, fac } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    const third = room.join(grant("facilitator"), "third facilitator");
    fac.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.confidential = true));
    other.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.table = "t_b"));
    for (const d of [fac, other, third]) room.sync(d);
    expect(homes(third.store, "e_1")).toHaveLength(3);
    return { room, third };
  }
  const send = (room: Room, d: Device, r: DocRef): void =>
    Y.applyUpdate(room.server.raw(r), Y.encodeStateAsUpdate(d.store.raw(r)), REMOTE);

  // The move writes to four documents, which reach the server one by one, with its passes in between.
  const refs = [ref.table("t_a"), ref.private("t_a"), ref.table("t_b"), ref.table("t_c")];
  const orders = refs.flatMap((a) => refs.flatMap((b) => refs.flatMap((c) => refs.map((d) => [a, b, c, d]))));
  it("is one note after that, in whatever order the move's documents reach the server", () => {
    for (const order of orders.filter((o) => new Set(o).size === 4)) {
      const { room, third } = split();
      third.edit((w) => {
        Object.assign(
          w.entries.find((e) => e.id === "e_1")!,
          { table: "t_c", confidential: false, text: "Moved on." },
        );
      });
      const said = order.map((r) => docName(r)).join(", ");
      for (const r of order) {
        send(room, third, r);
        room.pass();
        expect(homes(room.server, "e_1").length, said).toBeGreaterThan(0);
      }
      room.flush();
      expect(homes(room.server, "e_1"), said).toHaveLength(1);
      for (const d of room.devices) if (d.name !== "scribe") expect(d.mustNote("e_1").text, said).toBe("Moved on.");
    }
  });

  it("is where it was moved to when the server hears all of the move at once", () => {
    const { room, third } = split();
    third.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_c", confidential: false },
      );
    });
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_c"))]);
    expect(unfinished(room.server)).toEqual([]);
  });
});

describe("a note whose documents or tables come and go", () => {
  for (const confidential of [false, true]) {
    it(`stays in view when a table it had also left for is removed (${confidential ? "confidential" : "public"})`, () => {
      const room = new Room([entry({ id: "e_1", table: "t_a", confidential, text: "Original text." })]);
      const [one, two] = ["one", "two"].map((name) => room.join(grant("facilitator"), name)) as [Device, Device];
      const participant = room.join(grant("participant"), "participant");
      one.edit((w) => void (w.entries[0]!.table = "t_b"));
      two.edit((w) => void (w.entries[0]!.table = "t_c"));
      room.flush();
      expect(one.mustNote("e_1").table).toBe("t_b");
      room.removeTable("t_c");
      room.flush({ stale: () => true });
      for (const d of [one, two])
        expect(
          view(d.store).entries.map((e) => e.table),
          d.name,
        ).toEqual(["t_b"]);
      expect(view(room.server).entries).toHaveLength(1);
      expect(view(participant.store).entries).toHaveLength(confidential ? 0 : 1);
    });
  }

  /** Marked confidential, settled, and made public again, of which only the public document has arrived. */
  function halfPublic(): { room: Room; fac: Device; away: Device; participant: Device } {
    const { room, fac } = start();
    const away = room.join(grant("facilitator"), "away");
    const participant = room.join(grant("participant"), "participant");
    away.online = false;
    fac.edit((w) => void (w.entries[0]!.confidential = true));
    room.flush();
    fac.edit((w) => void (w.entries[0]!.confidential = false));
    Y.applyUpdate(room.server.raw(ref.table("t_a")), Y.encodeStateAsUpdate(fac.store.raw(ref.table("t_a"))), REMOTE);
    room.pass();
    return { room, fac, away, participant };
  }

  it("is public once someone makes it so, when the server hears of it in two parts with a pass in between", () => {
    const { room, fac, participant } = halfPublic();
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
    expect(fac.mustNote("e_1").confidential).toBe(false);
    expect(participant.note("e_1")).toBeDefined();
  });

  it("stays confidential when the word that it is public again never comes", () => {
    const { room, participant } = halfPublic();
    room.devices[0]!.online = false;
    expect(staleLeaveMarks(entryDocsOf(room.server).docs, "e_1")).toHaveLength(1);
    room.pass({ stale: () => true });
    room.pass({ stale: () => true });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(staleLeaveMarks(entryDocsOf(room.server).docs, "e_1")).toEqual([]);
    room.sync(participant);
    expect(participant.note("e_1")).toBeUndefined();
  });

  it("is where it was moved on to, when the server has not heard of the first of those moves", () => {
    const { room, fac } = start();
    fac.edit((w) => void (w.entries[0]!.confidential = true));
    room.flush();
    // Out of table A's confidential notes into table B's, on into table B's public ones, and edited there. The server
    // hears of all of it but that the note left table A.
    fac.edit((w) => void (w.entries[0]!.table = "t_b"));
    fac.edit((w) => void Object.assign(w.entries[0]!, { confidential: false, text: "Moved on." }));
    for (const r of [ref.private("t_b"), ref.table("t_b")]) {
      Y.applyUpdate(room.server.raw(r), Y.encodeStateAsUpdate(fac.store.raw(r)), REMOTE);
    }
    room.pass();
    expect(homes(room.server, "e_1")).toContain(docName(ref.table("t_b")));
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_b"))]);
    expect(fac.mustNote("e_1").text).toBe("Moved on.");
  });

  it("stays in view of a scribe who makes it public while someone else moves it to another table's notes", () => {
    const room = new Room([entry({ id: "e_1", table: "t_a", confidential: true, text: "Original text." })]);
    const [fac, scribe] = [room.join(grant("facilitator"), "fac"), room.join(grant("scribe", ["t_a"]), "scribe")];
    fac.edit((w) => void (w.entries[0]!.table = "t_b"));
    // Of that move, the scribe's device has only heard that the note is leaving.
    const from = ref.private("t_a");
    Y.applyUpdate(scribe.store.raw(from), Y.encodeStateAsUpdate(fac.store.raw(from)), REMOTE);
    scribe.edit((w) => void (w.entries[0]!.confidential = false));
    expect(scribe.mustNote("e_1").confidential).toBe(false);
    expect(view(scribe.store).entries).toHaveLength(1);
  });

  it("is kept from participants when someone who missed that it is confidential takes it away and back", () => {
    const { room, fac, away, participant } = halfPublic();
    room.flush();
    fac.edit((w) => void (w.entries[0]!.confidential = true));
    room.flush();
    expect(participant.note("e_1")).toBeUndefined();
    away.edit((w) => void (w.entries[0]!.table = "t_c"));
    away.edit((w) => void (w.entries[0]!.table = "t_a"));
    room.sync(away);
    room.sync(participant);
    expect(participant.note("e_1")).toBeUndefined();
  });

  it("is where it was taken to last, though the copy it was taken from lost its place in the document", () => {
    for (let t = 0; t < 8; t++) {
      // The one or the other's copy wins the place in table A's confidential notes, by its client id.
      const { room, fac } = start();
      const other = room.join(grant("facilitator"), "second facilitator");
      const participant = room.join(grant("participant"), "participant");
      fac.edit((w) => void (w.entries[0]!.confidential = true));
      fac.edit((w) => void w.entries.splice(0, 1));
      let seen!: Entry;
      other.edit((w) => {
        seen = { ...w.entries[0]! };
        w.entries.splice(0, 1);
      });
      other.edit((w) => void w.entries.push(seen));
      other.edit((w) => void (w.entries[0]!.confidential = true));
      other.edit((w) => void (w.entries[0]!.confidential = false));
      for (const d of t % 2 ? [fac, other] : [other, fac]) room.sync(d);
      room.flush();
      room.flush({ stale: () => true });
      expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
      expect(participant.note("e_1")).toBeDefined();
    }
  });
});

describe("the value of a field", () => {
  const set = (d: Device, text: string): void =>
    void d.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.text = text));

  it("is the one set by someone who had seen the other, whichever copy each was set on", () => {
    const { room, fac, scribe } = start();
    // Set on the copy the note is about to leave, and seen by the one who moves it and sets it again.
    set(scribe, "Seen by the facilitator.");
    room.sync(scribe);
    room.sync(fac);
    fac.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.table = "t_b"));
    set(fac, "Set after that.");
    room.flush();
    for (const d of [fac, scribe]) expect(d.mustNote("e_1"), d.name).toMatchObject({ text: "Set after that." });
    // Set on the copy it left by someone who had not seen either: the note keeps the one that was set after another.
    const late = room.join(grant("scribe", ["t_a"]), "scribe back from a break");
    expect(late.mustNote("e_1")).toMatchObject({ table: "t_b", text: "Set after that." });
  });

  it("does not make a document grow with each edit to the same field", () => {
    const { room, fac } = start();
    const size = (): number => Y.encodeStateAsUpdate(room.server.raw(ref.table("t_a"))).length;
    set(fac, "Once.");
    room.sync(fac);
    const before = size();
    for (let i = 0; i < 200; i++) set(fac, `Again ${100 + i}.`);
    room.sync(fac);
    expect(size() - before).toBeLessThan(100);
  });
});

describe("a note written again where another copy of it stands", () => {
  it("holds what its writer wrote: nothing is taken into it from the other copy, or from it", () => {
    const { room, fac } = start();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_b";
    });
    room.flush();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Set where it was moved to.";
    });
    room.flush();
    const { docs } = entryDocsOf(room.server);
    // Written again under its id, without a link, in a document that is shown first ...
    const again = entry({ id: "e_1", table: "t_a", confidential: true, text: "Written again." });
    writeEntry(room.server.raw(ref.private("t_a")), again, SERVER);
    expect(view(room.server).entries.find((e) => e.id === "e_1")).toMatchObject({ text: "Written again." });
    expect(duplicateEdits(docs, "e_1")).toBeNull();
    // ... or in one that is shown second, and then edited there.
    removeEntry(room.server.raw(ref.private("t_a")), "e_1", SERVER);
    const later = room.server.raw(ref.table("t_c"));
    writeEntry(later, entry({ id: "e_1", table: "t_c", text: "Written again." }), SERVER);
    later.transact(() => (later.getMap(MAP.entries).get("e_1") as Y.Map<unknown>).set("who", "And named."), SERVER);
    expect(view(room.server).entries.find((e) => e.id === "e_1")).toMatchObject({ table: "t_b" });
    expect(duplicateEdits(docs, "e_1")).toBeNull();
  });
});

describe("a move the server refuses", () => {
  it("leaves the note where it was, whole, for everyone", () => {
    const { room, fac, scribe } = start();
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    // The confidential document is full: its update is refused, the other document's is taken.
    const publicName = docName(ref.table("t_a"));
    const mine = scribe.store.open(publicName);
    const theirs = room.server.open(publicName);
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine, Y.encodeStateVector(theirs)), REMOTE);
    room.pass();
    expect(homes(room.server, "e_1")).toEqual([publicName]);
    sync(fac.store, room.server);
    expect(fac.mustNote("e_1")).toMatchObject({ confidential: false, text: "Original text." });
    // The store drops the refused document and reads the server's again.
    const fresh = new DocStore(scribe.store.grant);
    for (const [name, doc] of scribe.store.docs) if (name !== docName(ref.private("t_a"))) fresh.docs.set(name, doc);
    sync(fresh, room.server);
    expect(view(fresh).entries.filter((e) => e.id === "e_1")).toEqual([
      expect.objectContaining({ confidential: false, text: "Original text." }),
    ]);
    // Trying again later works: the leave mark from the first try does no harm.
    const again = new Device(fresh, "scribe again");
    room.devices.push(again);
    again.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    for (const d of [fac, again]) expect(d.mustNote("e_1").confidential, d.name).toBe(true);
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
  });

  it("shows the note again to someone who cannot open the document it never reached", () => {
    const { room, fac } = start();
    const participant = room.join(grant("participant"), "participant");
    expect(participant.mustNote("e_1").text).toBe("Original text.");
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    // Only the public document's update is taken: the leave mark arrives, the note's new copy does not.
    const publicName = docName(ref.table("t_a"));
    const theirs = room.server.open(publicName);
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(fac.store.open(publicName), Y.encodeStateVector(theirs)), REMOTE);
    room.sync(participant);
    // The participant cannot tell a refused move from one that worked: the note is out of their view.
    expect(participant.note("e_1")).toBeUndefined();
    expect(staleLeaveMarks(entryDocsOf(room.server).docs, "e_1")).toHaveLength(1);
    // A pass that does not count the mark as stale yet leaves it.
    room.pass();
    room.sync(participant);
    expect(participant.note("e_1")).toBeUndefined();
    expect(view(room.server).entries.map((e) => [e.id, e.confidential])).toEqual([["e_1", false]]);
    // Once it has stayed long enough the server drops it, and the note is where it was for everyone.
    room.pass({ stale: () => true });
    expect(markers(room.server)).toEqual([]);
    room.sync(participant);
    expect(participant.mustNote("e_1")).toMatchObject({ confidential: false, text: "Original text." });
  });

  it("never counts a leave mark as stale once the note arrived, or while the note has moved on", () => {
    const { room, fac } = start();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.sync(fac);
    const docs = (): ReturnType<typeof entryDocsOf>["docs"] => entryDocsOf(room.server).docs;
    // Both copies are there: the move is under way.
    expect(staleLeaveMarks(docs(), "e_1")).toEqual([]);
    room.pass({ stale: () => true });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(staleLeaveMarks(docs(), "e_1")).toEqual([]);
    room.flush({ stale: () => true });
    expect(fac.mustNote("e_1").confidential).toBe(true);
  });
});

describe("a note marked confidential", () => {
  it("is out of a participant's view as soon as the mark arrives, before the server takes the public copy away", () => {
    const { room, fac, scribe } = start();
    const participant = room.join(grant("participant"), "participant");
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.sync(fac);
    room.sync(participant);
    room.sync(scribe);
    // The server has not done its part: the public document still holds the copy.
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a")), docName(ref.table("t_a"))].sort());
    expect(participant.note("e_1")).toBeUndefined();
    expect(scribe.mustNote("e_1").confidential).toBe(true);
    room.flush();
    expect(participant.note("e_1")).toBeUndefined();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
  });

  it("is out of view where it was first, too, when it was moved to another table and then marked before the server's pass", () => {
    const { room, fac, scribe } = start();
    const participant = room.join(grant("participant"), "participant");
    // Both changes while the facilitator was away: they reach the server together.
    fac.online = false;
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_b";
    });
    fac.edit((w) => {
      const e = w.entries.find((x) => x.id === "e_1")!;
      e.confidential = true;
      e.text = "Said in confidence.";
    });
    room.sync(fac);
    room.sync(participant);
    room.sync(scribe);
    // Three copies until the server's pass: where it was, where it went, and the confidential one.
    expect(homes(room.server, "e_1")).toEqual(
      [docName(ref.private("t_b")), docName(ref.table("t_a")), docName(ref.table("t_b"))].sort(),
    );
    // The scribe of the first table cannot open the other table's confidential notes either.
    expect(participant.note("e_1")).toBeUndefined();
    expect(scribe.note("e_1")).toBeUndefined();
    expect(fac.mustNote("e_1")).toMatchObject({ table: "t_b", confidential: true });
    room.flush();
    expect(participant.note("e_1")).toBeUndefined();
    expect(scribe.note("e_1")).toBeUndefined();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_b"))]);
  });

  // Whoever sees which change first: the mark and the move cross on their way.
  for (const markFirst of [true, false]) {
    it(`is never in a participant's view once marked, while someone else moves it to another table (${markFirst ? "mark" : "move"} first)`, () => {
      const { room, fac } = start();
      const other = room.join(grant("facilitator"), "second facilitator");
      const participant = room.join(grant("participant"), "participant");
      fac.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.confidential = true));
      other.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.table = "t_b"));
      const [first, second] = markFirst ? [fac, other] : [other, fac];
      room.sync(first);
      room.sync(participant);
      // Nobody has marked it yet, when the move is first: it is a public note at another table.
      if (markFirst) expect(participant.note("e_1")).toBeUndefined();
      else expect(participant.mustNote("e_1").table).toBe("t_b");
      room.sync(second);
      room.sync(participant);
      // The server has done nothing yet, and the public copy at table B is in the participant's documents.
      expect(homes(participant.store, "e_1")).toContain(docName(ref.table("t_b")));
      expect(participant.note("e_1")).toBeUndefined();
      for (let i = 0; i < 4; i++) {
        room.pass();
        room.sync(participant);
        expect(participant.note("e_1")).toBeUndefined();
      }
      room.flush();
      expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    });
  }

  it("is back in a participant's view when someone who saw it marked makes it public again", () => {
    const { room, fac } = start();
    const other = room.join(grant("facilitator"), "second facilitator");
    const participant = room.join(grant("participant"), "participant");
    fac.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.confidential = true));
    other.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.table = "t_b"));
    room.flush();
    expect(participant.note("e_1")).toBeUndefined();
    expect(other.mustNote("e_1")).toMatchObject({ table: "t_a", confidential: true });
    other.edit((w) => void (w.entries.find((e) => e.id === "e_1")!.confidential = false));
    room.flush();
    expect(participant.mustNote("e_1")).toMatchObject({ table: "t_a", confidential: false });
  });

  it("is out of view for a scribe of the table it left for another table's confidential notes, and back when it returns", () => {
    const { room, fac, scribe } = start();
    fac.edit((w) => {
      const e = w.entries.find((x) => x.id === "e_1")!;
      e.table = "t_b";
      e.confidential = true;
    });
    room.sync(fac);
    room.sync(scribe);
    expect(scribe.note("e_1")).toBeUndefined();
    fac.edit((w) => {
      const e = w.entries.find((x) => x.id === "e_1")!;
      e.table = "t_a";
      e.confidential = false;
      e.text = "Back again.";
    });
    room.sync(fac);
    room.sync(scribe);
    expect(scribe.mustNote("e_1")).toMatchObject({ table: "t_a", text: "Back again." });
    room.flush();
    expect(scribe.mustNote("e_1")).toMatchObject({ table: "t_a", text: "Back again." });
  });

  it("shows what it holds when it comes back out of a document the reader cannot open, not what it held before", () => {
    const { room, fac, scribe } = start();
    const guest = room.join(grant("participant"), "participant");
    fac.online = false;
    fac.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_b", confidential: true },
      );
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Rewritten in confidence.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = false;
    });
    // Before the server's pass, the copy the note first left is still in its document.
    sync(fac.store, room.server);
    for (const d of [scribe, guest]) {
      room.sync(d);
      expect(d.mustNote("e_1"), d.name).toMatchObject({ table: "t_b", text: "Rewritten in confidence." });
    }
    room.flush();
    for (const d of [scribe, guest]) {
      expect(d.mustNote("e_1"), d.name).toMatchObject({ table: "t_b", text: "Rewritten in confidence." });
    }
  });
});

describe("markers", () => {
  /** How a build from before markers reads a document's notes: any record under a key that is an id. */
  function oldReader(doc: Y.Doc): string[] {
    const out: string[] = [];
    doc.getMap(MAP.entries).forEach((value, key) => {
      if (ID_RE.test(key) && (value instanceof Y.Map || (typeof value === "object" && value !== null))) out.push(key);
    });
    return out.sort();
  }

  /** A room after a move, a delete, a move back and a late edit: every kind of marker is somewhere. */
  function marked(): { room: Room; fac: Device; scribe: Device } {
    const made = start([
      entry({ id: "e_1", table: "t_a", text: "Secret wording one." }),
      entry({ id: "e_2", table: "t_a", text: "Secret wording two." }),
      entry({ id: "e_3", table: "t_a", text: "Secret wording three." }),
    ]);
    const { room, fac, scribe } = made;
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Secret late wording.";
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
      w.entries.splice(
        w.entries.findIndex((e) => e.id === "e_2"),
        1,
      );
    });
    room.flush();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_3")!.confidential = true;
    });
    return made;
  }

  it("are never notes: not to this build's readers, nor to a build from before them", () => {
    const { room, fac, scribe } = marked();
    // Mid-move: the leave mark and both copies are there.
    sync(fac.store, room.server);
    scribe.online = true;
    sync(scribe.store, room.server);
    sync(scribe.store, room.server);
    const kinds = new Set<string>();
    for (const [name, doc] of room.server.docs) {
      const home = homeOfDoc(name);
      if (!home) continue;
      const keys = [...doc.getMap(MAP.entries).keys()];
      for (const key of keys.filter(isMarkerKey)) kinds.add(parseMarkerKey(key)!.kind);
      const ids = keys.filter((key) => ID_RE.test(key)).sort();
      expect(oldReader(doc), name).toEqual(ids);
      expect(
        readEntries(doc, home)
          .map((e) => e.id)
          .sort(),
        name,
      ).toEqual(ids);
      // A moved note's link is not one of its fields.
      for (const e of readEntries(doc, home)) expect(Object.keys(e).filter((k) => k.startsWith("~"))).toEqual([]);
    }
    expect([...kinds].sort()).toEqual(["deleted", "late", "leaving", "moved"]);
    expect(view(room.server).entries.map((e) => e.id)).toEqual(["e_1", "e_3"]);
  });

  it("hold none of a note's content in a public document, and a late field only until the server's next pass", () => {
    const { room, fac, scribe } = marked();
    scribe.online = true;
    sync(scribe.store, room.server);
    sync(scribe.store, room.server);
    const publicDoc = room.server.raw(ref.table("t_a"));
    const lates = (): string[] => [...publicDoc.getMap(MAP.entries).keys()].filter((k) => k.startsWith("~f~"));
    // The edit was made to the note while it was public, and that is the only content beside a marker.
    expect(lates()).toHaveLength(1);
    expect(parseMarkerKey(lates()[0]!)).toMatchObject({ kind: "late", id: "e_1", field: "text" });
    expect(publicDoc.getMap(MAP.entries).get(lates()[0]!)).toEqual({
      i: expect.any(Array),
      v: "Secret late wording.",
      n: 1,
    });
    // No reader shows it: not the server's view, not a participant's.
    const participant = room.join(grant("participant"), "participant");
    expect(JSON.stringify(participant.live)).not.toContain("Secret late");
    expect(participant.note("e_1")).toBeUndefined();
    room.pass();
    expect(lates()).toEqual([]);
    room.flush();
    expect(fac.mustNote("e_1").text).toBe("Secret late wording.");
    expect(homes(room.server, "e_3")).toEqual([docName(ref.private("t_a"))]);
    const left = JSON.stringify(publicDoc.getMap(MAP.entries).toJSON());
    expect(left).not.toContain("Secret");
    expect(JSON.stringify(view(participant.store))).not.toContain("Secret");
    // A new replica of the public document, as a participant joining now gets it, holds none of it either.
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(publicDoc));
    expect(JSON.stringify(fresh.getMap(MAP.entries).toJSON())).not.toContain("Secret");
  });

  it("read as nothing when they hold anything but what a marker holds", () => {
    for (const junk of [
      null,
      1,
      "x",
      [],
      {},
      { i: "no" },
      { i: [1] },
      { i: [-1, 0] },
      { i: [1.5, 0] },
      { i: [1, 2, 3] },
    ]) {
      expect(normalizeDeleteMark(junk)).toBeNull();
      expect(normalizeTombstone(junk)).toBeNull();
      expect(normalizeLeaveMark(junk)).toBeNull();
      expect(normalizeMoveLink(junk)).toBeNull();
    }
    const others = [{ t: "t_b", c: true, i: [7, 8] }, { t: "t_c", c: true }, "x", { t: "t_c", c: false, i: [9, 9] }];
    expect(
      normalizeMoveLink({ t: "__proto__", c: false, i: [1, 2], m: [3, 4], u: [[5, 6], [5], "x"], o: others }),
    ).toEqual({
      tableId: "__proto__",
      confidential: false,
      item: [1, 2],
      move: [3, 4],
      count: 0,
      path: [[5, 6]],
      also: [{ tableId: "t_b", confidential: true, item: [7, 8] }],
    });
    expect(normalizeMoveLink({ t: "t_a", c: false, i: [1, 2] })).toBeNull();
    // A life or a version is a count nobody can push past what an honest device can add one to.
    expect(normalizeDeleteMark({ i: [1, 2], l: Number.MAX_SAFE_INTEGER })?.life).toBe(2 ** 31);
    for (const l of [-1, 1.5, "2", Infinity, null]) expect(normalizeDeleteMark({ i: [1, 2], l })?.life).toBe(0);
    expect(normalizeLeaveMark({ i: [1, 2], a: 5, o: true })).toEqual({ item: [1, 2], at: 5, over: false });
    expect(normalizeLeaveMark({ i: [1, 2], a: 5, o: 1 })).toEqual({ item: [1, 2], at: 5, over: true });
    expect(
      normalizeTombstone({
        i: [1, 2],
        s: [1, 5, "x", 2, 3],
        d: [
          ["t_b", true, 7, 8],
          ["t_c", true, 8, 9, 1],
          ["no id!", true, 7, 8],
          ["t_d", true, 7],
        ],
        l: 3,
        n: 12,
      }),
    ).toEqual({
      item: [1, 2],
      from: null,
      seen: [1, 5],
      to: [
        { tableId: "t_b", confidential: true, move: [7, 8], over: false },
        { tableId: "t_c", confidential: true, move: [8, 9], over: true },
      ],
      at: 0,
      life: 3,
      version: 12,
      unsettled: false,
    });
    for (const key of [
      "~",
      "~d~",
      "~d~no id!",
      "~d~e_1",
      "~d~e_1~1~02",
      "~x~",
      "~x~e_1",
      "~x~e_1~1",
      "~x~e_1~1~x",
      "~x~e_1~01~2",
      "~x~e_1~1~2~3",
      "~x~e_1~-1~2",
      "~m~e_1",
      "~m~e_1~t_a",
      "~m~e_1~t_a~2",
      "~m~e_1~t_a~1",
      "~m~e_1~t_a~1~x~1",
      "~m~e_1~t_a~1~1~2",
      "~m~e_1~t_a~1~1~2~3~04",
      "~m~e_1~t_a~1~1~2~3~4~5",
      "~f~e_1",
      "~f~e_1~table",
      "~f~e_1~__proto__",
      "~q~e_1",
    ]) {
      expect(parseMarkerKey(key), key).toBeNull();
      expect(entryIdOfKey(key), key).toBeNull();
    }
    expect(entryIdOfKey("e_1")).toBe("e_1");
    expect(entryIdOfKey(deleteMarkKey("e_1", [3, 4]))).toBe("e_1");
    expect(parseMarkerKey(tombstoneKey("__proto__", [7, 9]))).toEqual({ kind: "moved", id: "__proto__", item: [7, 9] });
    expect(entryIdOfKey(tombstoneKey("__proto__", [7, 9]))).toBe("__proto__");
    expect(entryIdOfKey(lateKey("e_1", "text", [5, 6]))).toBe("e_1");
    expect(parseMarkerKey(lateKey("e_1", "text", [5, 6]))).toEqual({
      kind: "late",
      id: "e_1",
      field: "text",
      seen: [5, 6],
    });
    for (const key of ["~f~e_1~text", "~f~e_1~text~5", "~f~e_1~text~05~6", "~f~e_1~nofield~5~6", "~f~e_1~text~5~6~7"]) {
      expect(parseMarkerKey(key), key).toBeNull();
    }
    expect(parseMarkerKey(tombstoneKey("e_1", [7, 9], true))).toEqual({
      kind: "moved",
      id: "e_1",
      item: [7, 9],
      unsettled: true,
    });
    expect(parseMarkerKey(leaveMarkKey("e_1", [7, 9], { tableId: "t_b", confidential: true }, [3, 4]))).toEqual({
      kind: "leaving",
      id: "e_1",
      item: [7, 9],
      to: { tableId: "t_b", confidential: true },
      move: [3, 4],
    });
  });

  it("never outgrow their bound, however much an honest device or the server has to say", () => {
    const tableId = "t".repeat(64);
    const item = [2 ** 32 - 1, 10_000_000] as const;
    const origin = { tableId, confidential: false, item };
    const many = <T>(n: number, v: T): T[] => Array.from({ length: n }, () => v);
    const from = { ...origin, move: item, count: 2 ** 31, path: many(9, item), also: many(9, origin) };
    const to = many(9, { tableId, confidential: false, move: item, over: true });
    const seen = many(40, item).flat();
    const tomb = { item, from, seen, to, at: 1e13, life: 2 ** 31, version: 2 ** 31, unsettled: false };
    expect(JSON.stringify(tombstoneJson(tomb)).length).toBeLessThan(MARKER_LIMITS.bytes);
  });

  it("are kept to a number in each document, the oldest going first, with anything else under such a key", () => {
    const doc = new Y.Doc();
    const entries = doc.getMap<unknown>(MAP.entries);
    for (let i = 0; i < 8; i++) entries.set(deleteMarkKey(`e_${i}`, [1, i]), { i: [1, i], a: 1000 + i });
    entries.set(tombstoneKey("e_old", [1, 90]), { i: [1, 90], s: [], a: 10 });
    entries.set(tombstoneKey("e_future", [1, 91]), { i: [1, 91], s: [], a: 9e15 });
    entries.set("~junk", { any: "thing" });
    entries.set(deleteMarkKey("e_bad", [1, 80]), "not a mark");
    entries.set(tombstoneKey("e_big", [1, 92]), { i: [1, 92], s: [], a: 5000, pad: "x".repeat(MARKER_LIMITS.bytes) });
    entries.set(lateKey("e_1", "text", [1, 4]), { i: [1, 3], v: "a late field goes with its tombstone" });
    writeEntry(doc, entry({ id: "e_1", table: "t_a" }), SERVER);
    const drop = markersToDrop(doc, 4, 2000).sort();
    expect(drop).toEqual(
      [
        "~junk",
        // Nothing says any more which copy it was set on.
        lateKey("e_1", "text", [1, 4]),
        deleteMarkKey("e_bad", [1, 80]),
        tombstoneKey("e_big", [1, 92]),
        tombstoneKey("e_old", [1, 90]),
        ...[0, 1, 2, 3, 4].map((i) => deleteMarkKey(`e_${i}`, [1, i])),
      ].sort(),
    );
    // A time from the future counts as now: it is the newest, not kept for ever over newer ones.
    expect(markersToDrop(doc, 1, 2000)).not.toContain(tombstoneKey("e_future", [1, 91]));
    expect(markersToDrop(doc, 1, 2000)).toContain(deleteMarkKey("e_7", [1, 7]));
  });

  it("give a device back its edit as a recovery copy when the tombstone it needed is gone", () => {
    const notes = [0, 1, 2, 3].map((i) => entry({ id: `e_${i}`, table: "t_a", text: `Note ${i}.` }));
    const { room, fac, scribe } = start(notes);
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_0")!.text = "Edited before a long night offline.";
    });
    // Each document keeps two markers here: the move of e_0 is the oldest of four.
    for (const e of notes) {
      fac.edit((w) => {
        w.entries.find((x) => x.id === e.id)!.confidential = true;
      });
      room.flush({ markers: 2 });
    }
    const kept = (id: string): string[] => markers(room.server).filter((m) => m.includes(`~x~${id}~`));
    expect(kept("e_0")).toEqual([]);
    expect(kept("e_3")).toHaveLength(1);
    scribe.online = true;
    room.flush({ markers: 2 });
    // Not lost without a word: the device holds the note as it had it.
    expect(scribe.recovered).toEqual([
      { kind: "unknown", id: "e_0", entry: expect.objectContaining({ text: "Edited before a long night offline." }) },
    ]);
    expect(fac.mustNote("e_0").text).toBe("Note 0.");
  });

  it("reach a device that comes back the next morning, well within the number kept", () => {
    const notes = Array.from({ length: 40 }, (_, i) => entry({ id: `e_${i}`, table: "t_a", text: `Note ${i}.` }));
    const { room, fac, scribe } = start(notes);
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_0")!.text = "Edited before a long night offline.";
    });
    for (const e of notes) {
      fac.edit((w) => {
        Object.assign(
          w.entries.find((x) => x.id === e.id)!,
          { table: "t_b", confidential: true },
        );
      });
      room.flush();
    }
    scribe.online = true;
    room.flush();
    expect(scribe.recovered).toEqual([]);
    expect(fac.mustNote("e_0")).toMatchObject({ table: "t_b", text: "Edited before a long night offline." });
  });
});

describe("devices on a build from before markers", () => {
  /** A move as that build makes it: the old copy deleted, the note written new, nothing said. */
  function oldMove(store: DocStore, e: Entry, from: DocRef, to: DocRef): void {
    removeEntry(store.raw(from), e.id);
    writeEntry(store.raw(to), e);
  }

  it("move a note as they always did: a device holding an edit to it keeps a recovery copy", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline by the scribe.";
    });
    const old = new DocStore(grant("facilitator"));
    sync(old, room.server);
    oldMove(old, { ...view(old).entries[0]!, confidential: true }, ref.table("t_a"), ref.private("t_a"));
    sync(old, room.server);
    room.flush();
    expect(fac.mustNote("e_1")).toMatchObject({ confidential: true, text: "Original text." });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    scribe.online = true;
    room.flush();
    expect(scribe.recovered).toEqual([
      { kind: "unknown", id: "e_1", entry: expect.objectContaining({ text: "Edited offline by the scribe." }) },
    ]);
    expect(scribe.late).toBe(0);
    expect(scribe.mustNote("e_1")).toMatchObject({ confidential: true, text: "Original text." });
  });

  it("delete a note as they always did, and a moved note they delete does not come back", () => {
    const { room, fac } = start();
    fac.online = false;
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.online = true;
    sync(fac.store, room.server);
    // An old device that can write both documents deletes the note before the server's pass: both copies go.
    const old = new DocStore(grant("facilitator"));
    sync(old, room.server);
    expect(view(old).entries.map((e) => e.id)).toEqual(["e_1"]);
    for (const r of [ref.table("t_a"), ref.private("t_a")]) removeEntry(old.raw(r), "e_1");
    sync(old, room.server);
    room.flush();
    expect(view(room.server).entries).toEqual([]);
    expect(fac.note("e_1")).toBeUndefined();
  });

  it("see one note through a move, and their edit to the old copy in that moment is kept", () => {
    const { room, fac } = start();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.table = "t_b";
    });
    sync(fac.store, room.server);
    const old = new DocStore(grant("facilitator"));
    sync(old, room.server);
    // Both copies are there for a moment. A build from before shows the one at the lowest table id: the old copy.
    const copies = [ref.table("t_a"), ref.table("t_b")].filter((r) => old.raw(r).getMap(MAP.entries).has("e_1"));
    expect(copies).toHaveLength(2);
    old.raw(ref.table("t_a")).getMap<Y.Map<unknown>>(MAP.entries).get("e_1")!.set("text", "Edited on an old device.");
    sync(old, room.server);
    room.flush();
    expect(fac.mustNote("e_1")).toMatchObject({ table: "t_b", text: "Edited on an old device." });
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_b"))]);
    sync(old, room.server);
    expect(homes(old, "e_1")).toEqual([docName(ref.table("t_b"))]);
  });
});

describe("the server's passes", () => {
  it("show an export taken at any moment of a move the note exactly once, with every edit", () => {
    const { room, fac, scribe } = start();
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited as it moved.";
    });
    fac.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_b", confidential: true },
      );
    });
    const seen: unknown[] = [];
    const look = (): void => {
      const notes = view(room.server).entries.filter((e) => e.id === "e_1");
      expect(notes).toHaveLength(1);
      seen.push(notes[0]);
    };
    look();
    sync(scribe.store, room.server);
    look();
    sync(fac.store, room.server);
    look();
    const { docs } = entryDocsOf(room.server);
    const first = planCopySteps(docs, ["e_1"], room.now);
    for (const step of first.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    look();
    const second = planSourceSteps(docs, ["e_1"], first.late, { now: room.now });
    for (const step of second.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    look();
    expect(seen.slice(2)).toEqual(
      [0, 1, 2].map(() => expect.objectContaining({ table: "t_b", confidential: true, text: "Edited as it moved." })),
    );
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_b"))]);
  });

  it("never take the old copy away before the new one holds everything, and pick up after a restart in between", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Fixed by the facilitator.";
    });
    sync(fac.store, room.server);
    scribe.online = true;
    sync(scribe.store, room.server);
    let { docs } = entryDocsOf(room.server);
    // Asked for the second pass first: nothing goes, and it says the first has work to do.
    const early = planSourceSteps(docs, ["e_1"], [], { now: room.now });
    expect(early.more).toBe(true);
    expect(early.steps).toEqual([]);
    const first = planCopySteps(docs, ["e_1"], room.now);
    expect(first.targets).toEqual([{ tableId: "t_a", confidential: true }]);
    for (const step of first.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    // The server stops here and starts again from what it stored.
    const restarted = new DocStore(grant("facilitator"));
    for (const [name, doc] of room.server.docs) Y.applyUpdate(restarted.open(name), Y.encodeStateAsUpdate(doc));
    expect(view(restarted).entries.filter((e) => e.id === "e_1")).toEqual([
      expect.objectContaining({ confidential: true, text: "Fixed by the facilitator." }),
    ]);
    settle(restarted);
    expect(homes(restarted, "e_1")).toEqual([docName(ref.private("t_a"))]);
    expect(view(restarted).entries.find((e) => e.id === "e_1")).toMatchObject({ text: "Fixed by the facilitator." });
    // And after a restart between the second pass's own writes: the same again, nothing twice.
    ({ docs } = entryDocsOf(room.server));
    settle(room.server);
    expect(canon(view(room.server))).toEqual(canon(view(restarted)));
  });

  it("keep the old copy while the copy below it is not stored, and take it once it is", () => {
    const { room, fac } = start();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    sync(fac.store, room.server);
    const { docs } = entryDocsOf(room.server);
    const first = planCopySteps(docs, ["e_1"], room.now);
    for (const step of first.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    const asked: EntryHome[] = [];
    const waiting = planSourceSteps(docs, ["e_1"], first.late, {
      now: room.now,
      stored: (home) => {
        asked.push(home);
        return false;
      },
    });
    expect(waiting.steps).toEqual([]);
    expect(waiting.more).toBe(true);
    expect(asked).toEqual([{ tableId: "t_a", confidential: true }]);
    expect(homes(room.server, "e_1")).toHaveLength(2);
    const second = planSourceSteps(docs, ["e_1"], first.late, { now: room.now, stored: () => true });
    for (const step of second.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
  });

  it("leave the old copy when it was edited between the plan and the write, for the first pass to see", () => {
    const { room, fac, scribe } = start();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    sync(fac.store, room.server);
    const { docs } = entryDocsOf(room.server);
    const first = planCopySteps(docs, ["e_1"], room.now);
    for (const step of first.steps) docs.doc(step.home)!.transact(() => void step.run(docs.doc(step.home)!), SERVER);
    const second = planSourceSteps(docs, ["e_1"], first.late, { now: room.now });
    expect(second.steps).toHaveLength(1);
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited in between.";
    });
    sync(scribe.store, room.server);
    const done = second.steps.map((step) => {
      let ok = true;
      docs.doc(step.home)!.transact(() => void (ok = step.run(docs.doc(step.home)!)), SERVER);
      return ok;
    });
    expect(done).toEqual([false]);
    expect(homes(room.server, "e_1")).toHaveLength(2);
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.private("t_a"))]);
    for (const d of [fac, scribe]) expect(d.mustNote("e_1").text, d.name).toBe("Edited in between.");
  });

  it("carry a late edit into the note when its tombstone is gone and the note is back in the document", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Written while away.";
    });
    const pub = room.server.raw(ref.table("t_a"));
    const first = entryItem(pub, "e_1")!;
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = true;
    });
    room.flush();
    fac.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.confidential = false;
    });
    room.flush();
    expect(homes(room.server, "e_1")).toEqual([docName(ref.table("t_a"))]);
    // The scribe comes back and leaves its edit beside the tombstone of the copy it was made to ...
    sync(scribe.store, room.server);
    sync(scribe.store, room.server);
    const entries = pub.getMap<unknown>(MAP.entries);
    expect([...entries.keys()].filter((k) => k.startsWith("~f~"))).toHaveLength(1);
    // ... and that tombstone goes at its bound before the server's next pass.
    expect(entries.has(tombstoneKey("e_1", first))).toBe(true);
    pub.transact(() => entries.delete(tombstoneKey("e_1", first)), SERVER);
    scribe.online = true;
    room.flush();
    for (const d of [fac, scribe]) expect(d.mustNote("e_1").text, d.name).toBe("Written while away.");
    expect(markers(room.server).filter((k) => k.includes(" ~f~"))).toEqual([]);
  });

  it("write nothing when there is nothing left to do", () => {
    const { room, fac, scribe } = start();
    scribe.online = false;
    scribe.edit((w) => {
      w.entries.find((e) => e.id === "e_1")!.text = "Edited offline by the scribe.";
    });
    fac.edit((w) => {
      Object.assign(
        w.entries.find((e) => e.id === "e_1")!,
        { table: "t_b", confidential: true },
      );
    });
    room.flush();
    scribe.online = true;
    room.flush();
    let updates = 0;
    for (const doc of room.server.docs.values()) doc.on("update", () => (updates += 1));
    for (const d of room.devices) for (const doc of d.store.docs.values()) doc.on("update", () => (updates += 1));
    room.flush();
    room.flush();
    expect(updates).toBe(0);
    const { docs, ids } = entryDocsOf(room.server);
    expect(planCopySteps(docs, ids).steps).toEqual([]);
    expect(planSourceSteps(docs, ids)).toEqual({ steps: [], more: false });
  });

  it("do nothing on the word of someone who cannot write the document a note is in", () => {
    const room = new Room([
      entry({ id: "e_1", table: "t_a", text: "Table A's note." }),
      entry({ id: "e_2", table: "t_b", text: "Table B's note." }),
    ]);
    const fac = room.join(grant("facilitator"), "facilitator");
    // Table A's scribe, with a client of their own making: a copy of table B's note that says it was moved to
    // table A, and a delete mark that says the deleted note came from table B's.
    const hostile = new DocStore(grant("scribe", ["t_a"]));
    sync(hostile, room.server);
    const theirs = entryItem(hostile.open(docName(ref.table("t_b"))), "e_2")!;
    const mine = hostile.raw(ref.table("t_a")).getMap<unknown>(MAP.entries);
    const from = { t: "t_b", c: false, i: [...theirs] };
    mine.set(
      "e_2",
      new Y.Map<unknown>([...Object.entries(entry({ id: "e_2", table: "t_a", text: "Taken." })), ["~from", from]]),
    );
    mine.set(deleteMarkKey("e_9", [1, 1]), { i: [1, 1], p: from, a: room.now });
    mine.set(lateKey("e_2", "text", [9, 9]), { i: [...theirs], v: "Overwritten." });
    mine.set(tombstoneKey("e_2", theirs), { i: [...theirs], s: [], d: [["t_b", false]], a: room.now });
    sync(hostile, room.server);
    room.flush();
    // Table B's note is where it was, as it was. The scribe's copy at table A is a duplicate of their own making.
    expect(readEntry(room.server.raw(ref.table("t_b")), "e_2", { tableId: "t_b", confidential: false })).toMatchObject({
      text: "Table B's note.",
    });
    expect(fac.live.entries.filter((e) => e.id === "e_2")).toEqual([
      expect.objectContaining({ table: "t_a", text: "Taken." }),
    ]);
    // Deleting their own copy deletes nothing of table B's.
    const copy = entryItem(hostile.raw(ref.table("t_a")), "e_2")!;
    mine.delete("e_2");
    mine.set(deleteMarkKey("e_2", copy), { i: [...copy], p: from, a: room.now });
    sync(hostile, room.server);
    room.flush();
    expect(fac.live.entries.filter((e) => e.id === "e_2")).toEqual([
      expect.objectContaining({ table: "t_b", text: "Table B's note." }),
    ]);
  });

  it("end on links that lead in a circle, and still show the note once", () => {
    const { room, fac } = start();
    const a = room.server.raw(ref.table("t_a")).getMap<unknown>(MAP.entries);
    const b = room.server.raw(ref.table("t_b")).getMap<unknown>(MAP.entries);
    writeEntry(room.server.raw(ref.table("t_b")), entry({ id: "e_1", table: "t_b", text: "Other copy." }), SERVER);
    const itemA = entryItem(room.server.raw(ref.table("t_a")), "e_1")!;
    const itemB = entryItem(room.server.raw(ref.table("t_b")), "e_1")!;
    (a.get("e_1") as Y.Map<unknown>).set("~from", { t: "t_b", c: false, i: [...itemB], m: [1, 1] });
    (b.get("e_1") as Y.Map<unknown>).set("~from", { t: "t_a", c: false, i: [...itemA], m: [1, 2] });
    a.set(leaveMarkKey("e_1", itemA, { tableId: "t_b", confidential: false }, [1, 2]), { i: [...itemA], a: 1 });
    b.set(leaveMarkKey("e_1", itemB, { tableId: "t_a", confidential: false }, [1, 1]), { i: [...itemB], a: 1 });
    room.flush();
    expect(view(room.server).entries.filter((e) => e.id === "e_1")).toHaveLength(1);
    expect(fac.live.entries.filter((e) => e.id === "e_1")).toHaveLength(1);
  });
});

// Three devices and the server, in a seeded random order: notes added, edited, moved and deleted, devices offline
// for part of it. Each device edits fields of its own, so every edit has one right outcome: at the end every note
// that nobody deleted holds each device's last edit, wherever it was moved meanwhile, and every deleted note is
// gone. One device moves any given note: two devices moving one note at once leave a duplicate, which the server
// removes by its own rule (reconcile.test.ts).
const FIELDS = ["text", "who", "owner"] as const;

function runStorm(seed: number, steps: number): void {
  const r = rng(seed);
  const room = new Room([
    entry({ id: "e_1", table: "t_a", text: "one" }),
    entry({ id: "e_2", table: "t_b", text: "two" }),
    entry({ id: "e_3", table: "t_a", confidential: true, text: "three" }),
  ]);
  const devices = [
    room.join(grant("facilitator"), "first facilitator"),
    room.join(grant("facilitator"), "second facilitator"),
    room.join(grant("scribe", ["t_a", "t_b"]), "scribe"),
  ];
  /** Which device moves a note: the first facilitator moves the seeded ones. */
  const mover = new Map<string, number>([
    ["e_1", 0],
    ["e_2", 0],
    ["e_3", 0],
  ]);
  /** Per device, per note: the last value it set in its field. */
  const last = devices.map(() => new Map<string, string>());
  const deleted = new Set<string>();
  let made = 0;
  const writable = (d: Device, e: Entry): boolean =>
    d.store.grant.role === "facilitator" || d.store.grant.tableIds.includes(e.table);
  for (let step = 0; step < steps; step++) {
    const index = r.int(devices.length);
    const d = devices[index]!;
    const mine = d.live.entries.filter((e) => writable(d, e));
    const some = mine.length ? r.pick(mine) : null;
    const roll = r.next();
    if (roll < 0.12) {
      const id = `n_${seed}_${made++}`;
      mover.set(id, index);
      const table = r.pick(index === 2 ? ["t_a", "t_b"] : ["t_a", "t_b", "t_c"]);
      d.edit((w) => {
        w.entries.push(entry({ id, table, confidential: r.chance(0.3), text: `new ${id}` }));
      });
    } else if (roll < 0.5 && some) {
      const value = `${FIELDS[index]} ${step}`;
      const result = d.edit((w) => {
        w.entries.find((e) => e.id === some.id)![FIELDS[index]!] = value;
      });
      if (!result.result.rejected.length) last[index]!.set(some.id, value);
    } else if (roll < 0.8 && some && mover.get(some.id) === index) {
      const tables = index === 2 ? ["t_a", "t_b"] : ["t_a", "t_b", "t_c"];
      const change = r.chance(0.5) ? { confidential: !some.confidential } : { table: r.pick(tables) };
      d.edit((w) => {
        Object.assign(
          w.entries.find((e) => e.id === some.id)!,
          change,
        );
      });
    } else if (roll < 0.87 && some) {
      const result = d.edit((w) => {
        w.entries.splice(
          w.entries.findIndex((e) => e.id === some.id),
          1,
        );
      });
      if (!result.result.rejected.length) deleted.add(some.id);
    } else if (roll < 0.95) {
      d.online = !d.online;
    }
    // Whatever just happened, the device shows exactly its documents.
    expect(canon(d.live)).toEqual(canon(view(d.store)));
    if (r.chance(0.35)) {
      for (const x of devices) if (x.online && r.chance(0.7)) room.sync(x);
      if (r.chance(0.7)) room.pass();
    }
  }
  for (const d of devices) d.online = true;
  room.flush();
  room.flush();

  const truth = view(room.server);
  for (const d of devices) {
    expect(canon(d.live), d.name).toEqual(canon(view(d.store)));
    // Every device shows what its viewer may read of one and the same workshop.
    expect(canon(d.live), d.name).toEqual(canon(view(room.server.as(d.store.grant))));
    // Nobody was left with an edit to recover by hand.
    expect(d.recovered, d.name).toEqual([]);
  }
  for (const id of deleted) {
    expect(truth.entries.map((e) => e.id)).not.toContain(id);
    expect(homes(room.server, id), id).toEqual([]);
  }
  for (const e of truth.entries) {
    // One copy, in one document.
    expect(homes(room.server, e.id), e.id).toHaveLength(1);
    devices.forEach((d, index) => {
      const value = last[index]!.get(e.id);
      if (value !== undefined) expect(e[FIELDS[index]!], `${e.id} ${FIELDS[index]} by ${d.name}`).toBe(value);
    });
  }
  // Every note that was added and never deleted is there.
  for (const id of mover.keys()) if (!deleted.has(id)) expect(truth.entries.map((e) => e.id)).toContain(id);
  expect(unfinished(room.server)).toEqual([]);
  // And nothing is left to do.
  let updates = 0;
  for (const doc of room.server.docs.values()) doc.on("update", () => (updates += 1));
  room.flush();
  expect(updates).toBe(0);
}

describe("seeded random moves, edits and deletes on three devices, some of them offline", () => {
  // The last six each found a defect once: a carried value lost on a move back, a stale device speaking for someone
  // else's value, two tombstones for one copy, two writers of one late field, and a scribe's view through a
  // document it cannot open.
  const seeds = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2399, 5190, 6623, 6793, 6945, 7499];
  for (const seed of seeds) {
    it(`converge on one copy of each note, with every edit kept and every delete honored (seed ${seed})`, () =>
      runStorm(seed, 120));
  }
});
