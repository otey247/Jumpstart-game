// A note moved between documents, or deleted, while another device changes it (docs/architecture.md, "Moves and
// deletes"): two stores against the real server, one of them offline for part of it. Nobody's edit is lost to a
// move, a deleted note stays deleted, and a move the workshop refuses leaves the note where it was.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAP, docName, hasEntry, isMarkerKey, type DocRef, type Entry } from "@gt/model";
import { FAST_REALTIME, storedDoc } from "../../../server/test/integration/live.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { Stack, addNote, fixture, hasNote, pause, until, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";

let stack: Stack;
let f: Fixture;
let wid: string;

const nameOf = (kind: "table" | "private", tableId: string): string =>
  docName({ kind, workshopId: wid, tableId } as DocRef);

async function facilitatorDevice(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().signIn(FRAN, "Fran Facilitator");
  return [device, await device.open(wid)];
}

async function guestDevice(code: string, name: string): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().join(code, name, null);
  return [device, await device.open(wid)];
}

const noteIn = (store: RemoteStore, id: string): Entry | undefined => store.workshop.entries.find((e) => e.id === id);

/** Whether the stored document holds the note, and the marker keys it holds. */
async function stored(name: string, id: string): Promise<{ has: boolean; markers: string[] }> {
  const doc = await storedDoc(stack.db, name);
  if (!doc) return { has: false, markers: [] };
  return { has: hasEntry(doc, id), markers: [...doc.getMap(MAP.entries).keys()].filter(isMarkerKey) };
}

async function goOffline(device: WebDevice, store: RemoteStore): Promise<void> {
  device.net.down();
  await until(() => store.status === "offline");
}

async function comeBack(device: WebDevice, store: RemoteStore): Promise<void> {
  device.net.up();
  await until(() => store.status === "live" && !store.hasUnsyncedChanges());
}

describe("a note moved while another device edits it", () => {
  beforeAll(async () => {
    stack = await Stack.start();
  });

  afterAll(async () => {
    await stack.close();
  });

  beforeEach(async () => {
    f = await fixture(stack, FRAN);
    wid = f.workshop.id;
  });

  afterEach(() => {
    stack.destroyDevices();
  });

  it("keeps an edit made offline when a facilitator marks the note confidential meanwhile", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const note = addNote(scribe, f.t1, "Original text.");
    await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    noteIn(scribe, note.id)!.text = "Edited offline by the scribe.";
    scribe.touch();
    expect(scribe.hasUnsyncedChanges()).toBe(true);

    noteIn(fac, note.id)!.confidential = true;
    fac.touch();
    // The server finished the move before the scribe is back: the public document holds a tombstone, no note.
    await until(async () => (await stored(nameOf("private", f.t1), note.id)).has);
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);

    await comeBack(scribeDevice, scribe);
    for (const store of [fac, scribe]) {
      await until(() => noteIn(store, note.id)?.text === "Edited offline by the scribe.");
      expect(noteIn(store, note.id)).toMatchObject({ confidential: true, table: f.t1 });
    }
    // The edit went to the note itself: nothing was left for a recovery copy, and no late field stays behind.
    expect(scribe.recoveryCopy()).toBeNull();
    await until(async () => (await stored(nameOf("table", f.t1), note.id)).markers.every((k) => !k.startsWith("~f~")));
    expect(fac.workshop.entries.filter((e) => e.id === note.id)).toHaveLength(1);
  });

  it("keeps edits made offline when a facilitator moves the note to another table meanwhile", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const note = addNote(scribe, f.t1, "Original text.");
    await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    const mine = noteIn(scribe, note.id)!;
    mine.text = "Edited offline by the scribe.";
    mine.starred = true;
    scribe.touch();

    noteIn(fac, note.id)!.table = f.t2;
    fac.touch();
    await until(async () => (await stored(nameOf("table", f.t2), note.id)).has);
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);

    await comeBack(scribeDevice, scribe);
    for (const store of [fac, scribe]) {
      await until(() => noteIn(store, note.id)?.text === "Edited offline by the scribe.");
      expect(noteIn(store, note.id)).toMatchObject({ table: f.t2, starred: true, confidential: false });
    }
    expect(scribe.recoveryCopy()).toBeNull();
  });

  it("keeps an edit the workshop already had when a device that never saw it marks the note confidential", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const note = addNote(scribe, f.t1, "Original text.");
    await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    noteIn(scribe, note.id)!.confidential = true;
    scribe.touch();

    noteIn(fac, note.id)!.text = "Fixed by the facilitator.";
    fac.touch();
    await until(() => !fac.hasUnsyncedChanges());

    await comeBack(scribeDevice, scribe);
    for (const store of [fac, scribe]) {
      await until(() => noteIn(store, note.id)?.confidential === true);
      await until(() => noteIn(store, note.id)?.text === "Fixed by the facilitator.");
    }
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);
    expect(noteIn(fac, note.id)?.text).toBe("Fixed by the facilitator.");
    expect(fac.recoveryCopy()).toBeNull();
    expect(scribe.recoveryCopy()).toBeNull();
  });

  // Yjs keeps one of the two copies they make, by the devices' random client ids: run more than once, both happen.
  for (const round of [1, 2, 3, 4]) {
    it(`keeps both people's edits when they mark it confidential at the same moment (${round})`, async () => {
      const [, fac] = await facilitatorDevice();
      const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
      const note = addNote(scribe, f.t1, "Original text.");
      await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

      for (const store of [fac, scribe]) {
        noteIn(store, note.id)!.confidential = true;
        store.touch();
      }
      noteIn(fac, note.id)!.text = "Reworded by the facilitator.";
      fac.touch();
      noteIn(scribe, note.id)!.who = "Named by the scribe";
      scribe.touch();

      const both = { confidential: true, text: "Reworded by the facilitator.", who: "Named by the scribe" };
      for (const store of [fac, scribe]) {
        await until(() => noteIn(store, note.id)?.text === both.text && noteIn(store, note.id)?.who === both.who);
        expect(noteIn(store, note.id)).toMatchObject(both);
      }
      await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);
      await until(async () => (await stored(nameOf("private", f.t1), note.id)).has);
      expect(fac.recoveryCopy()).toBeNull();
      expect(scribe.recoveryCopy()).toBeNull();
    });
  }

  it("ends up confidential, with both people's edits, when one marks it and the other moves it elsewhere", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [, participant] = await guestDevice(f.roomCode.code, "Pat Participant");
    const note = addNote(scribe, f.t1, "Original text.");
    await until(() => hasNote(fac, note.id) && hasNote(participant, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    const mine = noteIn(scribe, note.id)!;
    mine.confidential = true;
    mine.who = "Night shift";
    scribe.touch();

    const theirs = noteIn(fac, note.id)!;
    theirs.table = f.t2;
    theirs.text = "Reworded at the other table.";
    fac.touch();
    // Nobody but the scribe knows yet that the note is confidential.
    await until(() => noteIn(participant, note.id)?.table === f.t2);
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);

    await comeBack(scribeDevice, scribe);
    for (const store of [fac, scribe]) {
      await until(() => noteIn(store, note.id)?.confidential === true);
      await until(() => noteIn(store, note.id)?.text === "Reworded at the other table.");
      expect(noteIn(store, note.id)).toMatchObject({ table: f.t1, who: "Night shift" });
      expect(store.workshop.entries.filter((e) => e.id === note.id)).toHaveLength(1);
    }
    await until(() => !hasNote(participant, note.id));
    await until(async () => !(await stored(nameOf("table", f.t2), note.id)).has);
    expect(fac.recoveryCopy()).toBeNull();
    expect(scribe.recoveryCopy()).toBeNull();
  });
});

describe("a note deleted while another device moves it", () => {
  beforeAll(async () => {
    stack = await Stack.start();
  });

  afterAll(async () => {
    await stack.close();
  });

  beforeEach(async () => {
    f = await fixture(stack, FRAN);
    wid = f.workshop.id;
  });

  afterEach(() => {
    stack.destroyDevices();
  });

  const remove = (store: RemoteStore, id: string): void => {
    store.workshop.entries.splice(
      store.workshop.entries.findIndex((e) => e.id === id),
      1,
    );
    store.touch();
  };

  it("stays deleted when a device that was offline had marked it confidential", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const note = addNote(scribe, f.t1, "Deleted by the facilitator.");
    await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    noteIn(scribe, note.id)!.confidential = true;
    scribe.touch();

    remove(fac, note.id);
    await until(() => !fac.hasUnsyncedChanges());

    await comeBack(scribeDevice, scribe);
    // The scribe's copy among the confidential notes arrived, and the server deleted it with the note.
    await until(() => !hasNote(scribe, note.id));
    await until(async () => !(await stored(nameOf("private", f.t1), note.id)).has);
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);
    // It never comes back.
    await pause(500);
    expect(hasNote(fac, note.id)).toBe(false);
    expect(hasNote(scribe, note.id)).toBe(false);
  });

  it("is deleted when a device that was offline deleted it and it was marked confidential meanwhile", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const note = addNote(scribe, f.t1, "Deleted by the scribe.");
    await until(() => hasNote(fac, note.id) && !scribe.hasUnsyncedChanges());

    await goOffline(scribeDevice, scribe);
    remove(scribe, note.id);

    noteIn(fac, note.id)!.confidential = true;
    fac.touch();
    await until(async () => (await stored(nameOf("private", f.t1), note.id)).has);
    await until(async () => !(await stored(nameOf("table", f.t1), note.id)).has);

    await comeBack(scribeDevice, scribe);
    await until(() => !hasNote(fac, note.id));
    await until(async () => !(await stored(nameOf("private", f.t1), note.id)).has);
    await pause(500);
    expect(hasNote(scribe, note.id)).toBe(false);
    expect(hasNote(fac, note.id)).toBe(false);
  });
});

describe("a move into a full document", () => {
  beforeAll(async () => {
    stack = await Stack.start({
      bounds: { tableNotes: 2 },
      realtime: { ...FAST_REALTIME, dedupe: { ...FAST_REALTIME.dedupe, staleMs: 400 } },
      logStream: { write: () => undefined },
    });
  });

  afterAll(async () => {
    await stack.close();
  });

  beforeEach(async () => {
    f = await fixture(stack, FRAN);
    wid = f.workshop.id;
  });

  afterEach(() => {
    stack.destroyDevices();
  });

  it("leaves the note where it was for everyone, and tells the person whose change was refused", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [, participant] = await guestDevice(f.roomCode.code, "Pat Participant");
    addNote(scribe, f.t1, "Secret one.", { confidential: true });
    addNote(scribe, f.t1, "Secret two.", { confidential: true });
    const note = addNote(scribe, f.t1, "A public note the facilitator will mark confidential.");
    await until(() => !scribe.hasUnsyncedChanges() && hasNote(fac, note.id) && hasNote(participant, note.id));

    noteIn(fac, note.id)!.confidential = true;
    fac.touch();
    // The confidential notes are full: the workshop refuses the note there, and the facilitator is told.
    await until(() => fac.recoveryCopy() !== null);
    expect(fac.recoveryCopy()!.backup.workshop.entries.map((e) => [e.id, e.confidential])).toEqual([[note.id, true]]);
    // The note is still where it was, whole: for the facilitator, the scribe, and in the database.
    await until(() => noteIn(fac, note.id)?.confidential === false);
    expect(noteIn(scribe, note.id)).toMatchObject({ confidential: false, text: note.text });
    await until(async () => (await stored(nameOf("table", f.t1), note.id)).has);
    expect((await stored(nameOf("private", f.t1), note.id)).has).toBe(false);
    // Someone who cannot open the confidential notes sees it again once the server drops what the move left behind.
    await until(async () => {
      const kept = await stored(nameOf("table", f.t1), note.id);
      return kept.has && kept.markers.length === 0;
    });
    await until(() => hasNote(participant, note.id));
    expect(noteIn(participant, note.id)).toMatchObject({ confidential: false, text: note.text });
    expect(noteIn(scribe, note.id)).toMatchObject({ confidential: false, text: note.text });
    expect(fac.workshop.entries.filter((e) => e.id === note.id)).toHaveLength(1);
  });
});
