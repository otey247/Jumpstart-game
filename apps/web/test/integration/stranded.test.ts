// Changes a device kept in documents its next visit doesn't open: a staff scribe logs notes offline and closes the
// page; before they come back the table is removed, or taken from them, or the workshop is deleted. No sync will
// ever carry those changes, so the visit that finds them reads them from the device into the recovery copy, and
// leaving never deletes what is still only there.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { whatLeavingLoses } from "../../src/app/leaving.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { keptCopyRefs, newestRecoveryCopy, unsyncedWorkshops } from "../../src/store/remote/persistence.ts";
import { Stack, addNote, fixture, until, useMemoryStorage, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";
const SKY = "sky@example.com";

let stack: Stack;
let f: Fixture;
let wid: string;
let noStorage: () => void;

beforeAll(async () => {
  noStorage = useMemoryStorage();
  stack = await Stack.start();
});

afterAll(async () => {
  await stack.close();
  noStorage();
});

beforeEach(async () => {
  localStorage.clear();
  f = await fixture(stack, FRAN);
  wid = f.workshop.id;
});

afterEach(() => {
  stack.destroyDevices();
});

function ok(res: { statusCode: number; body: string }, status: number): void {
  if (res.statusCode !== status) throw new Error(`Expected ${status}, got ${res.statusCode}: ${res.body}`);
}

/** Sky, a staff scribe of one table, with the workshop open and the network gone. */
async function skyOffline(tableId: string): Promise<[WebDevice, RemoteStore]> {
  ok(
    await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [tableId] }),
    201,
  );
  const device = await stack.device().signIn(SKY, "Sky Scribe");
  const store = await device.open(wid);
  device.net.down();
  await until(() => store.status === "offline");
  return [device, store];
}

/**
 * The notes in the files leaving would offer for this test's workshop, by file. (Sky is one person in every test,
 * and leaving finds every copy their device keeps, also those of the workshops of earlier tests.)
 */
const offered = (loss: Awaited<ReturnType<typeof whatLeavingLoses>>): string[][] =>
  loss.files
    .filter((file) => file.backup.workshop.id === wid)
    .map((file) => file.backup.workshop.entries.map((e) => e.id));

const fileOf = (loss: Awaited<ReturnType<typeof whatLeavingLoses>>) =>
  loss.files.find((file) => file.backup.workshop.id === wid);

describe("changes kept in documents the next visit doesn't open", () => {
  it("keeps a note logged at a table that was removed while no page was open", async () => {
    const [first, before] = await skyOffline(f.t2);
    const person = before.principal.id;
    const note = addNote(before, f.t2, "Logged offline at a table removed later.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();
    ok(await f.facilitator.delete(`/api/workshops/${wid}/tables/${f.t2}`), 204);

    const second = await stack.device().signIn(SKY, "Sky Scribe");
    const store = await second.open(wid);
    const copy = (await until(() => store.recoveryCopy()))!;
    expect(copy.held.entries).toEqual([note.id]);
    // Under the table's name as this device last knew it, so a merge puts the note back at a table of that name.
    expect(copy.backup.workshop.tables).toMatchObject([{ id: f.t2, name: "Billing" }]);
    expect(copy.backup.workshop.entries.map((e) => e.text)).toEqual(["Logged offline at a table removed later."]);
    // On the device, and listed; the document it came from is gone, so nothing waits for a sync that can't come.
    await until(async () => (await newestRecoveryCopy(person, wid))?.held.entries.includes(note.id) ?? false);
    await until(async () => !(await unsyncedWorkshops(person)).includes(wid));
    expect(keptCopyRefs()).toEqual([{ personId: person, workshopId: wid, guest: false }]);
    expect(store.hasUnsyncedChanges()).toBe(false);

    // Leaving offers exactly that file.
    const losing = await whatLeavingLoses(second.stores.openStores(), new Set([person]));
    expect(offered(losing)).toEqual([[note.id]]);
    expect(fileOf(losing)).toMatchObject({ kind: "copy", again: false });
    expect(losing.unreadable).toBe(0);
  });

  it("keeps a confidential note at a table the scribe was moved off while no page was open", async () => {
    const [first, before] = await skyOffline(f.t1);
    const person = before.principal.id;
    const note = addNote(before, f.t1, "Confidential, logged offline.", { confidential: true });
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();
    ok(
      await f.facilitator.patch(`/api/workshops/${wid}/members/${encodeURIComponent(SKY)}`, { tableIds: [f.t2] }),
      200,
    );

    const second = await stack.device().signIn(SKY, "Sky Scribe");
    const store = await second.open(wid);
    const copy = (await until(() => store.recoveryCopy()))!;
    expect(copy.held.entries).toEqual([note.id]);
    expect(copy.backup.workshop.entries).toMatchObject([{ id: note.id, table: f.t1, confidential: true }]);
    await until(async () => !(await unsyncedWorkshops(person)).includes(wid));
    expect(offered(await whatLeavingLoses(second.stores.openStores(), new Set([person])))).toEqual([[note.id]]);
  });

  it("keeps a note of a workshop that was deleted while no page was open, for the Workshops page to offer", async () => {
    const [first, before] = await skyOffline(f.t1);
    const person = before.principal.id;
    const note = addNote(before, f.t1, "Logged offline in a workshop deleted later.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();
    ok(await f.facilitator.delete(`/api/workshops/${wid}`), 204);

    const second = await stack.device().signIn(SKY, "Sky Scribe");
    expect(await second.stores.acquire(wid), "the workshop is gone").toBeNull();
    expect(keptCopyRefs()).toEqual([{ personId: person, workshopId: wid, guest: false }]);
    const copy = await newestRecoveryCopy(person, wid);
    expect(copy?.held.entries).toEqual([note.id]);
    expect(copy?.backup.workshop.tables).toMatchObject([{ id: f.t1, name: "Front desk" }]);
    expect(await unsyncedWorkshops(person)).toEqual([]);
    expect(offered(await whatLeavingLoses([], new Set([person])))).toEqual([[note.id]]);
  });

  it("offers what a workshop that can't be opened right now still keeps, and deletes nothing of it", async () => {
    const [first, before] = await skyOffline(f.t1);
    const person = before.principal.id;
    const note = addNote(before, f.t1, "Logged offline, and the workshop won't open now.");
    await until(async () => (await unsyncedWorkshops(person)).includes(wid));
    first.destroy();

    // No store has it open (the open timed out, say): leaving reads the device itself.
    const losing = await whatLeavingLoses([], new Set([person]));
    expect(offered(losing)).toEqual([[note.id]]);
    expect(fileOf(losing)).toMatchObject({ kind: "copy", again: false });
    // Staying keeps everything where it was: the changes still sync on the next visit.
    expect(await unsyncedWorkshops(person)).toEqual([wid]);
    expect(await newestRecoveryCopy(person, wid)).toBeNull();
  });
});
