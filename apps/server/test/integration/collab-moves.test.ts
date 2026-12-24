// Moves and deletes that span two documents, over real sockets (docs/architecture.md, "Moves and deletes"): the
// server finishes a move in two stored steps, keeps an edit that reached the old copy late, deletes every copy of a
// deleted note, picks a move up again after a restart, and leaves a refused move's note where it was.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  deleteEntry,
  docName,
  hasEntry,
  isMarkerKey,
  MAP,
  moveSource,
  orphanedEdits,
  parseMarkerKey,
  readEntries,
  readEntry,
  shownEntry,
  updateEntryField,
  writeEntry,
  writeOrphan,
  writeMovedEntry,
  writeMoveOut,
  type DocKind,
  type Entry,
  type EntryDocs,
  type EntryHome,
  type OfflineBackup,
} from "@gt/model";
import type { Db } from "../../src/db/pool.ts";
import type { WorkshopBounds } from "../../src/realtime/bounds.ts";
import { resetDatabase, testPool, type Browser, type WorkshopJson } from "./helpers.ts";
import { FAST_REALTIME, inDays, LiveServer, storedDoc, testEntry, until, type Device } from "./live.ts";

let db: Db;
let server: LiveServer;
let facilitator: Browser;
let workshop: WorkshopJson;
let t0: string;
let t1: string;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await LiveServer.start(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com", "Fran Facilitator");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(async () => {
  workshop = await facilitator.createWorkshop({
    client: "Acme Freight",
    date: inDays(30),
    tables: [{ name: "Ops" }, { name: "Finance" }],
  });
  [t0, t1] = workshop.tables.map((t) => t.id) as [string, string];
});

afterEach(() => {
  server.destroyDevices();
});

const name = (kind: DocKind, tableId: string): string => docName({ kind, workshopId: workshop.id, tableId });
const homeOf = (kind: "table" | "private", tableId: string): EntryHome => ({
  tableId,
  confidential: kind === "private",
});

/** The same signed-in browser on another app instance. */
function sameBrowser(browser: Browser, other: LiveServer): Browser {
  const copy = other.browser();
  for (const [key, value] of browser.cookies) copy.cookies.set(key, value);
  return copy;
}

/** Move a note the way a device does: a leave mark in the old document, the note whole in the new one. */
function move(
  device: Device,
  note: Entry,
  from: ["table" | "private", string],
  to: ["table" | "private", string],
  change: Partial<Entry> = {},
): Entry {
  const moved: Entry = { ...note, ...change, table: to[1], confidential: to[0] === "private" };
  const homes = [t0, t1].flatMap((t) => [homeOf("private", t), homeOf("table", t)]);
  const docs: EntryDocs = {
    homes,
    doc: ({ tableId, confidential }) =>
      device.providers.get(name(confidential ? "private" : "table", tableId))?.document ?? null,
  };
  const source = moveSource(docs, moved, homeOf(...from));
  if (!source) throw new Error("The note is not in the document it is moved out of");
  writeMoveOut(device.doc(name(...from)), note.id, source, homeOf(...to));
  writeMovedEntry(device.doc(name(...to)), moved, source);
  return moved;
}

const liveDoc = (live: LiveServer, doc: string): Y.Doc | undefined => live.realtime.hocuspocus.documents.get(doc);
const liveHas = (doc: string, id: string, live = server): boolean => {
  const loaded = liveDoc(live, doc);
  return loaded !== undefined && hasEntry(loaded, id);
};
const storedHas = async (doc: string, id: string): Promise<boolean> => {
  const stored = await storedDoc(db, doc);
  return stored !== null && hasEntry(stored, id);
};
const markerKeys = (doc: Y.Doc): string[] => [...doc.getMap(MAP.entries).keys()].filter(isMarkerKey).sort();
const markerKinds = (doc: Y.Doc): string[] => markerKeys(doc).map((key) => parseMarkerKey(key)?.kind ?? "unreadable");
const markerText = (doc: Y.Doc): string =>
  JSON.stringify(markerKeys(doc).map((key) => [key, doc.getMap(MAP.entries).get(key)]));

async function twoDevices(docs: readonly string[]): Promise<[Device, Device]> {
  return Promise.all([
    server.connect(facilitator, workshop.id, docs),
    server.connect(facilitator, workshop.id, docs),
  ]) as Promise<[Device, Device]>;
}

describe("a note moved between documents", () => {
  it("ends up in its new document alone, with an edit that reached the old copy meanwhile", async () => {
    const pub = name("table", t0);
    const priv = name("private", t0);
    const [mover, editor] = await twoDevices([pub, priv]);
    const note = testEntry(t0, "Original wording");
    writeEntry(mover.doc(pub), note);
    await mover.applied(pub);
    await until(() => hasEntry(editor.doc(pub), note.id));

    // Before either hears of the other: one marks the note confidential, the other edits it where it was.
    updateEntryField(editor.doc(pub), note.id, "text", "Edited at the last moment");
    move(mover, note, ["table", t0], ["private", t0]);
    await Promise.all([mover.applied(pub), mover.applied(priv), editor.applied(pub)]);

    await until(() => !liveHas(pub, note.id) && liveHas(priv, note.id));
    const expected = { ...note, confidential: true, text: "Edited at the last moment" };
    await until(() => readEntry(liveDoc(server, priv)!, note.id, homeOf("private", t0))?.text === expected.text);
    for (const device of [mover, editor]) {
      await until(() => !hasEntry(device.doc(pub), note.id));
      await until(() => readEntry(device.doc(priv), note.id, homeOf("private", t0))?.text === expected.text);
    }
    // Stored, too: a restart would find the note once.
    await until(async () => {
      const doc = await storedDoc(db, pub);
      return doc !== null && !hasEntry(doc, note.id) && markerKinds(doc).length > 0;
    });
    const stored = (await storedDoc(db, priv))!;
    expect(readEntries(stored, homeOf("private", t0))).toEqual([expected]);
    // What the public document keeps of the note says where it went and nothing of what it said.
    const left = (await storedDoc(db, pub))!;
    expect(markerKinds(left)).toEqual(["moved"]);
    expect(markerText(left)).not.toContain("Original wording");
    expect(markerText(left)).not.toContain("Edited at the last moment");
    expect(readEntries(left, homeOf("table", t0))).toEqual([]);
  });

  it("takes an edit from a device that was away while the note moved", async () => {
    const pub = name("table", t0);
    const other = name("table", t1);
    const [mover, relay] = await twoDevices([pub, other]);
    const note = testEntry(t0, "Original wording");
    writeEntry(mover.doc(pub), note);
    await mover.applied(pub);
    await until(() => hasEntry(relay.doc(pub), note.id));

    // A device that holds the note goes away and edits it there.
    const away = new Y.Doc();
    Y.applyUpdate(away, Y.encodeStateAsUpdate(relay.doc(pub)), "server");
    updateEntryField(away, note.id, "text", "Reworded while away");

    move(mover, note, ["table", t0], ["table", t1]);
    await Promise.all([mover.applied(pub), mover.applied(other)]);
    await until(() => !liveHas(pub, note.id) && liveHas(other, note.id));
    await until(() => !hasEntry(relay.doc(pub), note.id));

    // It comes back: it learns its copy left, and says what it held that nobody saw.
    away.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin !== "server") return;
      for (const orphan of orphanedEdits(away, tr, homeOf("table", t0))) {
        writeOrphan(away, orphan);
      }
    });
    Y.applyUpdate(away, Y.encodeStateAsUpdate(relay.doc(pub)), "server");
    expect(markerKinds(away)).toContain("late");
    Y.applyUpdate(relay.doc(pub), Y.encodeStateAsUpdate(away, Y.encodeStateVector(relay.doc(pub))));
    await relay.applied(pub);

    await until(() => readEntry(liveDoc(server, other)!, note.id, homeOf("table", t1))?.text === "Reworded while away");
    // The late field is cleared once the note holds it, in memory and in the database.
    await until(() => !markerKinds(liveDoc(server, pub)!).includes("late"));
    await until(async () => !markerKinds((await storedDoc(db, pub))!).includes("late"));
    expect(readEntries((await storedDoc(db, other))!, homeOf("table", t1))).toEqual([
      { ...note, table: t1, text: "Reworded while away" },
    ]);
  });

  it("keeps an edit the server held when a device that never saw it moves the note back onto that copy", async () => {
    const pub = name("table", t0);
    const conf = name("private", t0);
    const [writer, relay] = await twoDevices([pub, conf]);
    const note = testEntry(t0, "Original wording");
    writeEntry(writer.doc(pub), note);
    await writer.applied(pub);
    await until(() => hasEntry(relay.doc(pub), note.id));

    // A device that holds the note goes away, and there marks it confidential and public again: the copy it leaves
    // in the public document replaces the one everyone else holds.
    const away = new Map([pub, conf].map((doc) => [doc, new Y.Doc()]));
    for (const [doc, copy] of away) Y.applyUpdate(copy, Y.encodeStateAsUpdate(relay.doc(doc)));
    const gone = {
      doc: (doc: string) => away.get(doc)!,
      providers: new Map([...away].map(([doc, document]) => [doc, { document }])),
    } as unknown as Device;
    const marked = move(gone, note, ["table", t0], ["private", t0]);
    move(gone, marked, ["private", t0], ["table", t0]);

    // Meanwhile someone rewords the note, and the server confirms it. No device says so again later.
    updateEntryField(writer.doc(pub), note.id, "text", "Reworded, then gone home");
    await writer.applied(pub);
    await until(() => readEntry(relay.doc(pub), note.id, homeOf("table", t0))?.text === "Reworded, then gone home");

    for (const [doc, copy] of away) {
      Y.applyUpdate(relay.doc(doc), Y.encodeStateAsUpdate(copy, Y.encodeStateVector(relay.doc(doc))));
    }
    await Promise.all([relay.applied(pub), relay.applied(conf)]);

    await until(
      () => readEntry(liveDoc(server, pub)!, note.id, homeOf("table", t0))?.text === "Reworded, then gone home",
    );
    await until(() => !liveHas(conf, note.id));
    await until(() => !markerKinds(liveDoc(server, pub)!).includes("late"));
    await until(async () => {
      const stored = await storedDoc(db, pub);
      return stored !== null && readEntry(stored, note.id, homeOf("table", t0))?.text === "Reworded, then gone home";
    });
    expect(readEntries(liveDoc(server, pub)!, homeOf("table", t0))).toEqual([
      { ...note, text: "Reworded, then gone home" },
    ]);
  });

  it("is deleted everywhere when someone deleted it where it was meanwhile", async () => {
    const pub = name("table", t0);
    const priv = name("private", t0);
    const [mover, deleter] = await twoDevices([pub, priv]);
    const note = testEntry(t0, "Deleted while it moved");
    writeEntry(mover.doc(pub), note);
    await mover.applied(pub);
    await until(() => hasEntry(deleter.doc(pub), note.id));

    deleteEntry(deleter.doc(pub), note.id);
    move(mover, note, ["table", t0], ["private", t0]);
    await Promise.all([mover.applied(pub), mover.applied(priv), deleter.applied(pub)]);

    await until(() => !liveHas(pub, note.id) && !liveHas(priv, note.id));
    await until(async () => !(await storedHas(pub, note.id)) && !(await storedHas(priv, note.id)));
    for (const device of [mover, deleter]) {
      await until(() => !hasEntry(device.doc(pub), note.id) && !hasEntry(device.doc(priv), note.id));
    }
  });

  it("is deleted in its new document when a device deletes the copy it was moved out of afterwards", async () => {
    const pub = name("table", t0);
    const other = name("table", t1);
    const [mover, relay] = await twoDevices([pub, other]);
    const note = testEntry(t0, "Deleted by a device that was away");
    writeEntry(mover.doc(pub), note);
    await mover.applied(pub);
    await until(() => hasEntry(relay.doc(pub), note.id));
    const away = new Y.Doc();
    Y.applyUpdate(away, Y.encodeStateAsUpdate(relay.doc(pub)));
    deleteEntry(away, note.id);

    move(mover, note, ["table", t0], ["table", t1]);
    await Promise.all([mover.applied(pub), mover.applied(other)]);
    await until(() => !liveHas(pub, note.id) && liveHas(other, note.id));
    await until(() => !hasEntry(relay.doc(pub), note.id));

    Y.applyUpdate(relay.doc(pub), Y.encodeStateAsUpdate(away, Y.encodeStateVector(relay.doc(pub))));
    await relay.applied(pub);
    await until(() => !liveHas(other, note.id));
    await until(async () => !(await storedHas(other, note.id)));
    expect(await storedHas(pub, note.id)).toBe(false);
  });
});

describe("a note two devices move to two places at once", () => {
  it("ends up in one place, with what was changed in the place that loses", async () => {
    const pub = name("table", t0);
    const conf = name("private", t0);
    const other = name("table", t1);
    const [first, second] = await twoDevices([pub, conf, other]);
    const note = testEntry(t0, "Original wording");
    writeEntry(first.doc(pub), note);
    await first.applied(pub);
    await until(() => hasEntry(second.doc(pub), note.id));

    // One marks the note confidential; the other moves it to another table and goes on editing it there.
    move(first, note, ["table", t0], ["private", t0]);
    move(second, note, ["table", t0], ["table", t1]);
    updateEntryField(second.doc(other), note.id, "text", "Reworded where it went");
    updateEntryField(first.doc(conf), note.id, "who", "Named where it stays");
    await Promise.all([first.applied(pub), first.applied(conf), second.applied(pub), second.applied(other)]);

    // Every reader shows the confidential copy; the server removes the other, and keeps what was changed in it.
    await until(() => !liveHas(pub, note.id) && !liveHas(other, note.id));
    const kept = { ...note, confidential: true, text: "Reworded where it went", who: "Named where it stays" };
    expect(readEntries(liveDoc(server, conf)!, homeOf("private", t0))).toEqual([kept]);
    await until(async () => !(await storedHas(other, note.id)) && !(await storedHas(pub, note.id)));
    expect(readEntries((await storedDoc(db, conf))!, homeOf("private", t0))).toEqual([kept]);
    await until(() => hasEntry(first.doc(conf), note.id) && !hasEntry(first.doc(other), note.id));
    expect(readEntry(first.doc(conf), note.id, homeOf("private", t0))).toEqual(kept);
  });

  it("keeps both people's changes when they move it to one place", async () => {
    const pub = name("table", t0);
    const conf = name("private", t0);
    const [first, second] = await twoDevices([pub, conf]);
    const note = testEntry(t0, "Original wording");
    writeEntry(first.doc(pub), note);
    await first.applied(pub);
    await until(() => hasEntry(second.doc(pub), note.id));

    // Yjs keeps one of the two copies they make. What was set on the other after that never reaches the server's
    // copy of the document: the device that set it says so, as the app does.
    for (const device of [first, second]) {
      const doc = device.doc(conf);
      doc.on("afterTransaction", (transaction: Y.Transaction) => {
        if (transaction.local) return;
        for (const orphan of orphanedEdits(doc, transaction, homeOf("private", t0))) writeOrphan(doc, orphan);
      });
    }
    // Both mark the note confidential, and each goes on editing the copy they made.
    move(first, note, ["table", t0], ["private", t0]);
    move(second, note, ["table", t0], ["private", t0]);
    updateEntryField(first.doc(conf), note.id, "who", "Named by the first");
    updateEntryField(second.doc(conf), note.id, "text", "Reworded by the second");
    await Promise.all([first.applied(pub), first.applied(conf), second.applied(pub), second.applied(conf)]);

    const kept = { ...note, confidential: true, who: "Named by the first", text: "Reworded by the second" };
    const at = homeOf("private", t0);
    await until(() => !liveHas(pub, note.id));
    for (const doc of [() => liveDoc(server, conf)!, () => first.doc(conf), () => second.doc(conf)]) {
      await until(() => JSON.stringify(readEntry(doc(), note.id, at)) === JSON.stringify(kept));
    }
    await until(() => !markerKinds(liveDoc(server, conf)!).includes("late"));
    await until(async () => {
      const stored = await storedDoc(db, conf);
      return stored !== null && JSON.stringify(readEntries(stored, at)) === JSON.stringify([kept]);
    });
  });

  it("leaves no copy behind when one of them then deletes it", async () => {
    const pub = name("table", t0);
    const conf = name("private", t0);
    const other = name("table", t1);
    const [first, second] = await twoDevices([pub, conf, other]);
    const note = testEntry(t0, "Moved twice, deleted once");
    writeEntry(first.doc(pub), note);
    await first.applied(pub);
    await until(() => hasEntry(second.doc(pub), note.id));

    move(first, note, ["table", t0], ["private", t0]);
    deleteEntry(first.doc(conf), note.id);
    move(second, note, ["table", t0], ["table", t1]);
    await Promise.all([first.applied(pub), first.applied(conf), second.applied(pub), second.applied(other)]);

    await until(() => [pub, conf, other].every((doc) => !liveHas(doc, note.id)));
    for (const doc of [pub, conf, other]) await until(async () => !(await storedHas(doc, note.id)));
    for (const device of [first, second]) await until(() => !hasEntry(device.doc(other), note.id));
    const res = await facilitator.get(`/api/workshops/${workshop.id}/export.json`);
    expect((res.json() as OfflineBackup).workshop.entries).toEqual([]);
  });

  it("is out of participants' view at once when one of them marks it confidential, before the server does anything", async () => {
    // A server that never gets to its part of a move.
    const slow = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, dedupe: { debounceMs: 600_000, graceMs: 150, settleMs: 3_000 } } },
    });
    try {
      const pub = name("table", t0);
      const conf = name("private", t0);
      const other = name("table", t1);
      const browser = sameBrowser(facilitator, slow);
      const guest = slow.browser();
      const code = await browser.createCode(workshop.id, { kind: "room" });
      await guest.join(code.code, "Pat Participant", t1);
      const [first, second, participant] = await Promise.all([
        slow.connect(browser, workshop.id, [pub, conf, other]),
        slow.connect(browser, workshop.id, [pub, conf, other]),
        slow.connect(guest, workshop.id, [pub, other]),
      ]);
      const note = testEntry(t0, "Said before it was marked");
      writeEntry(first.doc(pub), note);
      await first.applied(pub);
      await until(() => hasEntry(second.doc(pub), note.id) && hasEntry(participant.doc(pub), note.id));

      const homes = [homeOf("table", t0), homeOf("table", t1)];
      const seen: Array<string | null> = [];
      const look = (): void =>
        void seen.push(
          shownEntry(
            { homes, doc: (h) => (h.confidential ? null : participant.doc(name("table", h.tableId))) },
            note.id,
          )?.text ?? null,
        );
      look();
      expect(seen).toEqual([note.text]);

      move(first, note, ["table", t0], ["private", t0]);
      await Promise.all([first.applied(pub), first.applied(conf)]);
      await until(() => markerKinds(participant.doc(pub)).includes("leaving"));
      for (const doc of [pub, other]) participant.doc(doc).on("update", look);
      seen.length = 0;
      look();
      // The other had not seen that, and moves the note as it was to another table, where the participant reads it.
      move(second, note, ["table", t0], ["table", t1]);
      await Promise.all([second.applied(pub), second.applied(other)]);
      await until(() => hasEntry(participant.doc(other), note.id));
      look();
      expect(liveHas(other, note.id, slow)).toBe(true);
      expect(seen.length).toBeGreaterThan(2);
      expect(new Set(seen)).toEqual(new Set([null]));
    } finally {
      await slow.close();
    }
  });
});

describe("a move the server has not finished", () => {
  it("is in an export once, where it was moved to, and is finished after a restart", async () => {
    // A server that never gets to its part of a move.
    const slow = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, dedupe: { debounceMs: 600_000, graceMs: 150, settleMs: 3_000 } } },
    });
    const pub = name("table", t0);
    const priv = name("private", t0);
    const note = testEntry(t0, "Moved just before the deploy");
    let moved: Entry;
    try {
      const browser = sameBrowser(facilitator, slow);
      const device = await slow.connect(browser, workshop.id, [pub, priv]);
      writeEntry(device.doc(pub), note);
      await device.applied(pub);
      moved = move(device, note, ["table", t0], ["private", t0], { text: "Moved, and reworded on the way" });
      await Promise.all([device.applied(pub), device.applied(priv)]);
      expect(liveHas(pub, note.id, slow)).toBe(true);
      expect(liveHas(priv, note.id, slow)).toBe(true);

      const res = await browser.get(`/api/workshops/${workshop.id}/export.json`);
      expect(res.statusCode).toBe(200);
      const exported = (res.json() as OfflineBackup).workshop;
      expect(exported.entries.filter((e) => e.id === note.id)).toEqual([
        expect.objectContaining({ id: note.id, text: moved.text, confidential: true }),
      ]);
      expect(res.body).not.toContain("~m~");
    } finally {
      await slow.close();
    }
    // Both copies were stored. The next server to open the documents finishes the move.
    expect(await storedHas(pub, note.id)).toBe(true);
    expect(await storedHas(priv, note.id)).toBe(true);
    const device = await server.connect(facilitator, workshop.id, [pub, priv]);
    await until(() => !hasEntry(device.doc(pub), note.id));
    expect(readEntries(device.doc(priv), homeOf("private", t0))).toEqual([moved]);
    await until(async () => !(await storedHas(pub, note.id)));
    expect(await storedHas(priv, note.id)).toBe(true);
  });
});

describe("a note moved to a table that is then removed", () => {
  it("goes with the table, and does not come back in the table it was moved from", async () => {
    // A server that has not got to its part of the move when the table goes.
    const slow = await LiveServer.start(db, {
      overrides: {
        realtime: { ...FAST_REALTIME, dedupe: { debounceMs: 600_000, graceMs: 150, settleMs: 3_000, staleMs: 50 } },
      },
    });
    try {
      const browser = sameBrowser(facilitator, slow);
      const pub = name("table", t0);
      const other = name("table", t1);
      const device = await slow.connect(browser, workshop.id, [pub, other]);
      const stays = testEntry(t0, "Stays at its table");
      const note = testEntry(t0, "Moved to the table that goes");
      writeEntry(device.doc(pub), stays);
      writeEntry(device.doc(pub), note);
      await device.applied(pub);
      move(device, note, ["table", t0], ["table", t1]);
      await Promise.all([device.applied(pub), device.applied(other)]);
      expect(liveHas(pub, note.id, slow)).toBe(true);

      expect((await browser.delete(`/api/workshops/${workshop.id}/tables/${t1}`)).statusCode).toBe(204);
      // The copy the note was moved out of went with it, deleted on purpose: no leave mark is left to wait out.
      expect(liveHas(pub, note.id, slow)).toBe(false);
      expect(liveHas(pub, stays.id, slow)).toBe(true);
      await until(() => !hasEntry(device.doc(pub), note.id));
      expect(markerKinds(device.doc(pub))).toContain("deleted");
      const stored = (await storedDoc(db, pub))!;
      expect(readEntries(stored, homeOf("table", t0))).toEqual([stays]);
      const res = await browser.get(`/api/workshops/${workshop.id}/export.json`);
      expect((res.json() as OfflineBackup).workshop.entries.map((e) => e.id)).toEqual([stays.id]);
    } finally {
      await slow.close();
    }
  });

  it("goes with the table when the table's documents were stored and no longer loaded", async () => {
    const slow = await LiveServer.start(db, {
      overrides: { realtime: { ...FAST_REALTIME, dedupe: { debounceMs: 600_000, graceMs: 150, settleMs: 3_000 } } },
    });
    try {
      const browser = sameBrowser(facilitator, slow);
      const pub = name("table", t0);
      const other = name("private", t1);
      const device = await slow.connect(browser, workshop.id, [pub, other]);
      const note = testEntry(t0, "Moved, then the laptop closed");
      writeEntry(device.doc(pub), note);
      await device.applied(pub);
      move(device, note, ["table", t0], ["private", t1]);
      await Promise.all([device.applied(pub), device.applied(other)]);
      slow.destroyDevices();
      await until(() => !liveDoc(slow, pub) && !liveDoc(slow, other), 10_000);
      expect(await storedHas(pub, note.id)).toBe(true);
      expect(await storedHas(other, note.id)).toBe(true);

      expect((await browser.delete(`/api/workshops/${workshop.id}/tables/${t1}`)).statusCode).toBe(204);
      expect(await storedHas(pub, note.id)).toBe(false);
    } finally {
      await slow.close();
    }
  });
});

describe("a move into a full document", () => {
  const bounds: Partial<WorkshopBounds> = { tableNotes: 2 };
  let small: LiveServer;
  let browser: Browser;

  beforeAll(async () => {
    small = await LiveServer.start(db, {
      overrides: {
        bounds,
        realtime: { ...FAST_REALTIME, dedupe: { ...FAST_REALTIME.dedupe, staleMs: 400 } },
        logStream: { write: () => undefined },
      },
    });
    browser = sameBrowser(facilitator, small);
  });

  afterAll(async () => {
    await small.close();
  });

  it("leaves the note where it was, and shows it again to those who cannot open the full document", async () => {
    const pub = name("table", t0);
    const priv = name("private", t0);
    const device = await small.connect(browser, workshop.id, [pub, priv]);
    writeEntry(device.doc(priv), testEntry(t0, "Secret one", { confidential: true }));
    writeEntry(device.doc(priv), testEntry(t0, "Secret two", { confidential: true }));
    const note = testEntry(t0, "Public, and it stays public");
    writeEntry(device.doc(pub), note);
    await Promise.all([device.applied(pub), device.applied(priv)]);

    // A scribe of another table reads this table's notes, but not its confidential ones.
    const code = await browser.createCode(workshop.id, { kind: "scribe", tableId: t1 });
    const guest = small.browser();
    await guest.join(code.code, "Sam Scribe");
    const outsider = await small.connect(guest, workshop.id, [pub]);
    const shown = async (): Promise<Entry[]> => {
      const res = await guest.get(`/api/workshops/${workshop.id}/export.json`);
      if (res.statusCode !== 200) throw new Error(`Export failed: ${res.statusCode}`);
      return (res.json() as OfflineBackup).workshop.entries;
    };
    expect((await shown()).map((e) => e.id)).toEqual([note.id]);

    move(device, note, ["table", t0], ["private", t0]);
    // The confidential notes are full: that write is refused, the leave mark in the public document is taken.
    await until(() => device.closeReasons(priv).length > 0);
    await until(() => markerKinds(outsider.doc(pub)).includes("leaving"));
    // Someone who cannot open the confidential notes cannot tell this from a move that worked: out of their view.
    expect(await shown()).toEqual([]);
    expect(liveHas(pub, note.id, small)).toBe(true);
    expect(liveHas(priv, note.id, small)).toBe(false);
    // Nothing came of the mark: once it has stayed its time the server drops it, and the note shows as before.
    await until(() => markerKeys(outsider.doc(pub)).length === 0, 10_000);
    expect(readEntries(outsider.doc(pub), homeOf("table", t0))).toEqual([note]);
    expect((await shown()).map((e) => [e.id, e.text, e.confidential])).toEqual([[note.id, note.text, false]]);
    await until(async () => {
      const stored = await storedDoc(db, pub);
      return stored !== null && hasEntry(stored, note.id) && markerKeys(stored).length === 0;
    });
  });

  it("does not count markers as notes", async () => {
    const pub = name("table", t1);
    const device = await small.connect(browser, workshop.id, [pub]);
    const first = testEntry(t1, "First");
    const second = testEntry(t1, "Second");
    writeEntry(device.doc(pub), first);
    writeEntry(device.doc(pub), second);
    await device.applied(pub);
    // The table is full. A deleted note leaves a mark, which is no note: there is room for one again.
    deleteEntry(device.doc(pub), first.id);
    await device.applied(pub);
    expect(markerKinds(device.doc(pub))).toEqual(["deleted"]);
    const third = testEntry(t1, "Third");
    writeEntry(device.doc(pub), third);
    await device.applied(pub);
    expect(device.closeReasons(pub)).toEqual([]);
    await until(async () => (await storedHas(pub, third.id)) && !(await storedHas(pub, first.id)));
    expect((await small.realtime.counts.counts(workshop.id)).notes).toBe(2);
  });
});
