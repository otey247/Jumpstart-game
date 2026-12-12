// A device that won't keep what it is asked to: full, or a browser that refuses to store. While it is offline, a
// change made on it lives on the open page alone, so the store says so instead of "saved on this device". And a
// recovery copy the device wouldn't keep never costs the document it was made from: the changes stay on the device
// until a later visit keeps the copy.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { whatLeavingLoses } from "../../src/app/leaving.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import {
  newestRecoveryCopy,
  personPrefix,
  recoveryDbName,
  unsyncedWorkshops,
} from "../../src/store/remote/persistence.ts";
import { Stack, addNote, fixture, hasNote, until, useMemoryStorage, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";
const SKY = "sky@example.com";

let stack: Stack;
let f: Fixture;
let wid: string;
let noStorage: () => void;

/**
 * Which databases refuse writes now. A full device can accept a write and refuse it only as its transaction ends:
 * the request succeeds, then the transaction aborts and nothing of it is kept.
 */
let refuses: (database: string) => boolean = () => false;
/**
 * Which databases accept a write and keep nothing of it: the request succeeds, the transaction ends well, and what
 * was written is not there to read back.
 */
let drops: (database: string) => boolean = () => false;
/** Whether a database that refuses writes refuses to delete as well: a mark stays, once it is there. */
let refusesDeletes = false;
const proto = IDBObjectStore.prototype;
const originals = { add: proto.add, put: proto.put, delete: proto.delete };

beforeAll(async () => {
  noStorage = useMemoryStorage();
  for (const method of ["add", "put"] as const) {
    const original = originals[method];
    proto[method] = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
      const req = original.apply(this, args);
      const tx = this.transaction;
      if (refuses(tx.db.name)) req.addEventListener("success", () => tx.abort());
      else if (drops(tx.db.name)) req.addEventListener("success", () => originals.delete.call(this, req.result));
      return req;
    };
  }
  proto.delete = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["delete"]>) {
    const req = originals.delete.apply(this, args);
    const tx = this.transaction;
    if (refusesDeletes && refuses(tx.db.name)) req.addEventListener("success", () => tx.abort());
    return req;
  };
  stack = await Stack.start();
});

afterAll(async () => {
  proto.add = originals.add;
  proto.put = originals.put;
  proto.delete = originals.delete;
  await stack.close();
  noStorage();
});

beforeEach(async () => {
  localStorage.clear();
  refuses = () => false;
  drops = () => false;
  refusesDeletes = false;
  f = await fixture(stack, FRAN);
  wid = f.workshop.id;
});

afterEach(() => {
  refuses = () => false;
  drops = () => false;
  refusesDeletes = false;
  stack.destroyDevices();
});

function ok(res: { statusCode: number; body: string }, status: number): void {
  if (res.statusCode !== status) throw new Error(`Expected ${status}, got ${res.statusCode}: ${res.body}`);
}

/** Sky, a staff scribe of the first table, with the workshop open. */
async function sky(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().signIn(SKY, "Sky Scribe");
  return [device, await device.open(wid)];
}

beforeEach(async () => {
  ok(await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [f.t1] }), 201);
});

describe("a device that won't keep changes", () => {
  it("says so while a change made offline lives on the page alone, and stops once the workshop has it", async () => {
    const [device, store] = await sky();
    const said: boolean[] = [];
    store.on("storage", (bad) => said.push(bad));
    device.net.down();
    await until(() => store.status === "offline");
    expect(store.storageProblem()).toBe(false);

    refuses = (name) => name.startsWith(personPrefix(store.principal.id));
    const note = addNote(store, f.t1, "Logged offline on a full device.");
    await until(() => store.storageProblem());
    expect(said).toEqual([true]);
    expect(store.status, "still offline: the status alone would say it is saved on this device").toBe("offline");
    expect(store.hasUnsyncedChanges()).toBe(true);
    // Nothing of it is on the device.
    expect(await unsyncedWorkshops(store.principal.id)).toEqual([]);

    // Back online, the workshop takes the note: nothing is at risk any more.
    device.net.up();
    await until(() => !store.hasUnsyncedChanges());
    await until(() => !store.storageProblem());
    expect(said).toEqual([true, false]);
    const [, fran] = [null, await (await stack.device().signIn(FRAN, "Fran Facilitator")).open(wid)];
    await until(() => hasNote(fran, note.id));

    // The device still refuses, and from here on everything: once a write failed, no later one says it works again.
    // Whether a change is at risk then follows the change alone: it is while it waits, and not once it synced.
    refusesDeletes = true;
    for (const text of ["A second note, logged offline.", "A third note, logged offline."]) {
      device.net.down();
      await until(() => store.status === "offline");
      expect(store.storageProblem(), text).toBe(false);
      const next = addNote(store, f.t1, text);
      await until(() => store.storageProblem());
      device.net.up();
      await until(() => !store.hasUnsyncedChanges());
      await until(() => !store.storageProblem());
      await until(() => hasNote(fran, next.id));
    }
    expect(said).toEqual([true, false, true, false, true, false]);
  });

  it("keeps a document's changes on the device when the recovery copy of them couldn't be kept", async () => {
    const [first, before] = await sky();
    const person = before.principal.id;
    first.net.down();
    await until(() => before.status === "offline");
    const note = addNote(before, f.t1, "Logged offline in a workshop archived meanwhile.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    // The workshop refuses the note, and the device refuses the copy of it.
    refuses = (name) => name === recoveryDbName(person);
    first.net.up();
    const copy = (await until(() => before.recoveryCopy()))!;
    expect(copy.held.entries, "offered on the page all the same").toEqual([note.id]);
    // The page shows the workshop as the server has it.
    await until(() => before.status === "live" && !hasNote(before, note.id));
    expect(await newestRecoveryCopy(person, wid), "the device has no copy").toBeNull();
    expect(await unsyncedWorkshops(person), "so it still has the document the note is in").toEqual([wid]);
    first.destroy();

    // The next visit, on a device that keeps things again: the note is refused again, and kept in a copy this time.
    refuses = () => false;
    const [, again] = await sky();
    await until(async () => (await newestRecoveryCopy(person, wid))?.held.entries.includes(note.id) ?? false);
    expect(again.recoveryCopy()?.held.entries).toEqual([note.id]);
    await until(async () => !(await unsyncedWorkshops(person)).includes(wid));
  });

  it("keeps a document's changes on the device when the copy of them was taken and is not there to read back", async () => {
    const [first, before] = await sky();
    const person = before.principal.id;
    first.net.down();
    await until(() => before.status === "offline");
    const note = addNote(before, f.t1, "Logged offline in a workshop archived meanwhile.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    // The workshop refuses the note. The device takes the copy of it without a complaint, and keeps nothing.
    drops = (name) => name === recoveryDbName(person);
    first.net.up();
    const copy = (await until(() => before.recoveryCopy()))!;
    expect(copy.held.entries, "offered on the page all the same").toEqual([note.id]);
    await until(() => before.status === "live" && !hasNote(before, note.id));
    await before.whenKept();
    expect(await newestRecoveryCopy(person, wid), "the device has no copy").toBeNull();
    expect(await unsyncedWorkshops(person), "so it still has the document the note is in").toEqual([wid]);
    first.destroy();

    // The next visit, on a device that keeps things again, keeps the note in a copy.
    drops = () => false;
    const [, again] = await sky();
    await until(async () => (await newestRecoveryCopy(person, wid))?.held.entries.includes(note.id) ?? false);
    expect(again.recoveryCopy()?.held.entries).toEqual([note.id]);
    await until(async () => !(await unsyncedWorkshops(person)).includes(wid));
  });
});

describe("a deleted workshop's changes, on a device that takes the copy of them and keeps nothing", () => {
  it("stay in their documents, and leaving still offers them", async () => {
    const [first, before] = await sky();
    const person = before.principal.id;
    first.net.down();
    await until(() => before.status === "offline");
    const note = addNote(before, f.t1, "Logged offline in a workshop deleted later.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();
    ok(await f.facilitator.delete(`/api/workshops/${wid}`), 204);

    drops = (name) => name === recoveryDbName(person);
    const second = await stack.device().signIn(SKY, "Sky Scribe");
    expect(await second.stores.acquire(wid), "the workshop is gone").toBeNull();
    expect(await newestRecoveryCopy(person, wid), "the device has no copy").toBeNull();
    expect(await unsyncedWorkshops(person), "so it still has the document the note is in").toEqual([wid]);

    drops = () => false;
    const losing = await whatLeavingLoses([], new Set([person]));
    const mine = losing.files.filter((file) => file.backup.workshop.id === wid);
    expect(mine.map((file) => file.backup.workshop.entries.map((e) => e.id))).toEqual([[note.id]]);

    // Opened again on a device that keeps things: the copy is kept this time, and only then do the documents go.
    expect(await second.stores.acquire(wid)).toBeNull();
    expect((await newestRecoveryCopy(person, wid))?.held.entries).toEqual([note.id]);
    expect(await unsyncedWorkshops(person)).toEqual([]);
  });
});

describe("a table's changes, left on a device that wouldn't keep the copy of them", () => {
  /**
   * Sky logs a note offline and closes the page; the table is removed; the next visit finds the note on a device
   * that refuses the recovery copy. Returns that visit, once it has read what the device keeps.
   */
  async function visitThatCantKeep(): Promise<{ device: WebDevice; store: RemoteStore; person: string; note: string }> {
    const [first, before] = await sky();
    const person = before.principal.id;
    first.net.down();
    await until(() => before.status === "offline");
    const note = addNote(before, f.t1, "Logged offline at a table removed later.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();
    ok(await f.facilitator.delete(`/api/workshops/${wid}/tables/${f.t1}`), 204);

    refuses = (name) => name === recoveryDbName(person);
    const [device, store] = await sky();
    const copy = (await until(() => store.recoveryCopy()))!;
    expect(copy.held.entries, "offered on the page all the same").toEqual([note.id]);
    await store.keepStranded();
    expect(await newestRecoveryCopy(person, wid), "the device has no copy").toBeNull();
    expect(await unsyncedWorkshops(person), "so it still has the document the note is in").toEqual([wid]);
    return { device, store, person, note: note.id };
  }

  it("stay on the device, and are kept in a copy the next time the workshop syncs", async () => {
    const { device, store, person, note } = await visitThatCantKeep();
    // The device keeps things again. Nothing reads the document until the workshop syncs again: after a reconnect.
    refuses = () => false;
    device.net.down();
    await until(() => store.status === "offline");
    expect(await unsyncedWorkshops(person)).toEqual([wid]);
    device.net.up();
    await until(async () => (await newestRecoveryCopy(person, wid))?.held.entries.includes(note) ?? false);
    await until(async () => !(await unsyncedWorkshops(person)).includes(wid));
    expect(store.recoveryCopy()?.held.entries).toEqual([note]);
  });

  it("are read into a copy before leaving says what would be lost", async () => {
    const { device, person, note } = await visitThatCantKeep();
    refuses = () => false;
    const losing = await whatLeavingLoses(device.stores.openStores(), new Set([person]));
    const mine = losing.files.filter((file) => file.backup.workshop.id === wid);
    expect(mine.map((file) => [file.kind, file.backup.workshop.entries.map((e) => e.id)])).toEqual([["copy", [note]]]);
    expect(losing.unreadable).toBe(0);
    // In the copy, on the device, and no longer in a document that waits for a sync that can't come.
    expect((await newestRecoveryCopy(person, wid))?.held.entries).toEqual([note]);
    expect(await unsyncedWorkshops(person)).toEqual([]);
  });
});
