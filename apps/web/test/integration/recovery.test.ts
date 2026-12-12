// Changes the workshop didn't take are never lost without the person knowing: notes a scribe logged offline in a
// workshop archived meanwhile, and notes the server never confirmed before a session ended, go into the recovery
// copy, exactly those notes; the copy is offered again on the next visit until it is downloaded, and it merges back
// into the workshop. Two tabs of one person share the device's copies: what either keeps is offered until it is
// downloaded and never again after that, one tab deleting the device's copy of a document never takes the other
// tab's changes with it, and what a tab leaves unconfirmed when it closes counts on the next visit, whatever the
// other tab did meanwhile.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docName, fromOfflineBackup } from "@gt/model";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import {
  docDbName,
  keptCopyRefs,
  newestRecoveryCopy,
  recoveryDbName,
  unsyncedWorkshops,
} from "../../src/store/remote/persistence.ts";
import type { RecoveryCopy } from "../../src/store/types.ts";
import {
  Stack,
  addNote,
  fixture,
  hasNote,
  pause,
  until,
  useMemoryStorage,
  type Fixture,
  type WebDevice,
} from "./harness.ts";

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

async function facilitatorDevice(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().signIn(FRAN, "Fran Facilitator");
  return [device, await device.open(wid)];
}

async function guestScribe(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().join(f.scribeCode.code, "Sam Scribe");
  return [device, await device.open(wid)];
}

/** Sky joins the workshop's staff as a scribe of the first table. */
async function member(): Promise<void> {
  ok(await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [f.t1] }), 201);
}

/** A staff scribe of the first table, with two tabs open on the workshop. */
async function twoTabs(): Promise<[WebDevice, RemoteStore, WebDevice, RemoteStore]> {
  await member();
  const one = await stack.device().signIn(SKY, "Sky Scribe");
  const two = await stack.device().signIn(SKY, "Sky Scribe");
  return [one, await one.open(wid), two, await two.open(wid)];
}

/**
 * The changes the device's copy of a table's document lists as not confirmed by the server: every list kept in it,
 * together, read as stored.
 */
function listedOnDevice(personId: string, tableId: string): Promise<string[]> {
  const name = docDbName(personId, docName({ kind: "table", workshopId: wid, tableId }));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => req.transaction?.abort();
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      const ids = new Set<string>();
      const read = db.transaction("custom", "readonly").objectStore("custom").openCursor();
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) {
          db.close();
          resolve([...ids].sort());
          return;
        }
        if (typeof cursor.key === "string" && cursor.key.startsWith("pending")) {
          for (const id of (JSON.parse(cursor.value as string) as { entries: string[] }).entries) ids.add(id);
        }
        cursor.continue();
      };
      read.onerror = () => {
        db.close();
        reject(read.error ?? new Error("IndexedDB request failed"));
      };
    };
  });
}

/** The copy kept on this device under this name, read as it is stored. */
function storedCopy(personId: string, savedAt: string): Promise<RecoveryCopy | null> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(recoveryDbName(personId));
    req.onerror = () => reject(req.error ?? new Error("IndexedDB refused"));
    req.onsuccess = () => {
      const db = req.result;
      const get = db.transaction("copies", "readonly").objectStore("copies").get(`${wid}|${savedAt}`);
      get.onsuccess = () => {
        db.close();
        resolve((get.result as RecoveryCopy | undefined) ?? null);
      };
      get.onerror = () => {
        db.close();
        reject(get.error ?? new Error("IndexedDB request failed"));
      };
    };
  });
}

/** Every recovery event a store sends, in order. */
function recorded(store: RemoteStore): Array<RecoveryCopy | null> {
  const seen: Array<RecoveryCopy | null> = [];
  store.on("recovery", (copy) => seen.push(copy));
  return seen;
}

describe("a workshop archived while a scribe is offline", () => {
  it("keeps the notes logged offline, which merge back once the workshop is reactivated", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestScribe();
    const synced = addNote(scribe, f.t1, "Logged while connected.");
    await until(() => hasNote(fac, synced.id));
    const copies = recorded(scribe);

    scribeDevice.net.down();
    await until(() => scribe.status === "offline");
    const offline = addNote(scribe, f.t1, "Logged while offline.");
    expect(scribe.hasUnsyncedChanges()).toBe(true);
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    // Back online, the device still holds the grant from before the archive: the server opens its documents
    // read-only, and the device learns why.
    scribeDevice.net.up();

    await until(() => copies.length === 1);
    const copy = copies[0]!;
    expect(copy.held).toEqual({ entries: [offline.id], tables: [], meta: false });
    expect(copy.backup.workshop.entries.map((e) => e.text)).toEqual(["Logged while offline."]);
    expect(copy.backup.workshop.tables.map((t) => t.id)).toEqual([f.t1]);
    // The table's document opens again from the server: the note it took is there, the one it didn't is not.
    await until(
      () =>
        scribe.grant.archived && scribe.status === "live" && hasNote(scribe, synced.id) && !hasNote(scribe, offline.id),
    );
    expect(scribe.hasUnsyncedChanges()).toBe(false);
    expect(hasNote(fac, offline.id)).toBe(false);
    expect((await newestRecoveryCopy(scribe.principal.id, wid))?.held.entries).toEqual([offline.id]);

    // The facilitator reactivates the workshop and merges the file.
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "active" }), 200);
    await until(() => !fac.grant.archived && fac.status === "live");
    const merged = await fac.mergeBackup(fromOfflineBackup(JSON.stringify(copy.backup)));
    expect(merged).toMatchObject({ added: 1, tables: 0, skipped: 0 });
    await until(() => hasNote(fac, offline.id));
    // The note reached the workshop: the scribe's copy settles, here and on the device.
    await until(() => copies.at(-1) === null);
    expect(scribe.recoveryCopy()).toBeNull();
    expect(await newestRecoveryCopy(scribe.principal.id, wid)).toBeNull();
    // Merging the file again adds nothing twice.
    expect(await fac.mergeBackup(fromOfflineBackup(JSON.stringify(copy.backup)))).toMatchObject({
      added: 0,
      skipped: 1,
    });
  });

  it("offers the copy again on the next visit until it is downloaded", async () => {
    ok(
      await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [f.t1] }),
      201,
    );
    // A staff scribe logs offline, and closes the tab with the note kept on the device.
    const first = await stack.device().signIn(SKY, "Sky Scribe");
    const before = await first.open(wid);
    first.net.down();
    await until(() => before.status === "offline");
    const note = addNote(before, f.t1, "Kept on this device while offline.");
    await until(async () => (await unsyncedWorkshops(before.principal.id)).includes(wid));
    first.destroy();
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    // The next visit: the workshop won't take the note, so the copy holds it.
    const second = await stack.device().signIn(SKY, "Sky Scribe");
    const sky = await second.open(wid);
    await until(() => sky.recoveryCopy() !== null);
    expect(sky.recoveryCopy()!.held.entries).toEqual([note.id]);
    expect(sky.recoveryCopy()!.downloadedAt).toBeNull();
    await until(() => !hasNote(sky, note.id));
    second.destroy();

    // And the one after: the copy, not downloaded, is offered again.
    const third = await stack.device().signIn(SKY, "Sky Scribe");
    const again = await third.open(wid);
    await until(() => again.recoveryCopy() !== null);
    expect(again.recoveryCopy()!.held.entries).toEqual([note.id]);
    again.recoveryDownloaded(again.recoveryCopy()!);
    expect(again.recoveryCopy()!.downloadedAt).not.toBeNull();
    await until(async () => (await newestRecoveryCopy(again.principal.id, wid))?.downloadedAt != null);
    third.destroy();

    // Downloaded: still kept on the device, no longer offered.
    const fourth = await stack.device().signIn(SKY, "Sky Scribe");
    const last = await fourth.open(wid);
    await until(() => last.recoveryCopy() !== null);
    expect(last.recoveryCopy()!.downloadedAt).not.toBeNull();
  });
});

describe("a session that ends", () => {
  it("keeps every note the server never confirmed in the recovery copy, and on the device", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestScribe();
    const copies = recorded(scribe);
    scribeDevice.net.down();
    await until(() => scribe.status === "offline");
    const note = addNote(scribe, f.t1, "Logged before the code was revoked.");
    ok(await f.facilitator.delete(`/api/workshops/${wid}/codes/${f.scribeCode.id}`), 204);
    scribeDevice.net.up();

    await until(() => scribe.status === "session-ended");
    await until(() => copies.length === 1);
    expect(copies[0]!.held.entries).toEqual([note.id]);
    // Listed for the start and join pages: a guest can't sign in again to have it offered.
    expect(keptCopyRefs()).toEqual([{ personId: scribe.principal.id, workshopId: wid, guest: true }]);
    expect(copies[0]!.backup.workshop.entries.map((e) => e.text)).toEqual(["Logged before the code was revoked."]);
    // The device keeps the note too: a person who can sign in again sends it then.
    expect(hasNote(scribe, note.id)).toBe(true);
    expect(scribe.hasUnsyncedChanges()).toBe(true);
    expect(hasNote(fac, note.id)).toBe(false);

    // Nothing more is written once the session has ended: a note added now is refused, not kept where it would
    // only stay on this device.
    const reasons: string[] = [];
    scribe.on("rejected", (list) => reasons.push(...list.map((r) => r.reason)));
    const late = addNote(scribe, f.t1, "Typed after the session ended.");
    expect(reasons).toEqual(["read-only"]);
    expect(hasNote(scribe, late.id)).toBe(false);
    expect(hasNote(scribe, note.id)).toBe(true);
    expect(copies).toHaveLength(1);

    // Downloaded: the network going and coming back afterwards doesn't offer the same changes again as a new copy.
    scribe.recoveryDownloaded(copies[0]!);
    expect(copies).toHaveLength(2);
    expect(copies[1]!.downloadedAt).not.toBeNull();
    await until(() => keptCopyRefs().length === 0);
    scribeDevice.net.down();
    scribeDevice.net.up();
    // Proving that something does not happen: a new copy would come within milliseconds.
    await pause(500);
    expect(copies).toHaveLength(2);
    expect(scribe.recoveryCopy()?.savedAt).toBe(copies[0]!.savedAt);
    expect(scribe.recoveryCopy()?.downloadedAt).not.toBeNull();
  });
});

describe("two tabs of one person", () => {
  it("offers what one tab kept after the other tab's copy is downloaded, and lists it until then", async () => {
    const [one, a, two, b] = await twoTabs();
    one.net.down();
    two.net.down();
    await until(() => a.status === "offline" && b.status === "offline");
    const first = addNote(a, f.t1, "Logged in the first tab.");
    const second = addNote(b, f.t1, "Logged in the second tab.");
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    two.net.up();
    await until(() => b.recoveryCopy() !== null);
    one.net.up();
    await until(() => a.recoveryCopy() !== null);
    expect(a.recoveryCopy()!.held.entries).toEqual([first.id]);
    expect(b.recoveryCopy()!.held.entries).toEqual([second.id]);
    const listed = [{ personId: a.principal.id, workshopId: wid, guest: false }];
    expect(keptCopyRefs()).toEqual(listed);

    // The first tab's copy is downloaded; the second tab closes with its own not downloaded.
    const mine = a.recoveryCopy()!;
    a.recoveryDownloaded(mine);
    await until(async () => (await storedCopy(a.principal.id, mine.savedAt))?.downloadedAt != null);
    expect(keptCopyRefs()).toEqual(listed);
    one.destroy();
    two.destroy();

    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    expect(next.recoveryCopy()!.downloadedAt).toBeNull();
    expect(next.recoveryCopy()!.held.entries).toEqual([second.id]);
    expect(next.recoveryCopy()!.backup.workshop.entries.map((e) => e.text)).toEqual(["Logged in the second tab."]);

    // Downloaded too: nothing is left to offer, and the list is empty.
    next.recoveryDownloaded(next.recoveryCopy()!);
    await until(() => keptCopyRefs().length === 0);
    expect((await newestRecoveryCopy(next.principal.id, wid))?.downloadedAt).not.toBeNull();
  });

  it("doesn't offer again what a downloaded copy holds when the workshop refuses it afterwards", async () => {
    const [one, a, two, b] = await twoTabs();
    one.net.down();
    two.net.down();
    await until(() => a.status === "offline" && b.status === "offline");
    const first = addNote(a, f.t1, "Logged in the first tab.");
    const second = addNote(b, f.t1, "Logged in the second tab.");
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    // The workshop refuses the second tab's note, and that tab deletes the device's copy of the table's document: the
    // first tab, still offline, keeps its own note in its copy at once, and the person downloads it.
    two.net.up();
    await until(() => a.recoveryCopy() !== null);
    const mine = a.recoveryCopy()!;
    expect(mine.held.entries).toEqual([first.id]);
    a.recoveryDownloaded(mine);
    await until(async () => (await storedCopy(a.principal.id, mine.savedAt))?.downloadedAt != null);
    const copies = recorded(a);

    // Back online, the workshop refuses the same note. The file has it as it is, so no new copy offers it again.
    one.net.up();
    await until(() => a.grant.archived && a.status === "live" && !hasNote(a, first.id));
    expect(copies).toEqual([]);
    expect(a.recoveryCopy()?.savedAt).toBe(mine.savedAt);
    expect(a.recoveryCopy()?.downloadedAt).not.toBeNull();
    one.destroy();
    two.destroy();

    // The next visit offers the second tab's note alone.
    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    expect(next.recoveryCopy()!.held.entries).toEqual([second.id]);
  });

  it("keeps what each tab adds to a copy kept before either opened", async () => {
    // A scribe of two tables, so each tab's note is in a document only that tab changes.
    ok(
      await f.facilitator.post(`/api/workshops/${wid}/members`, {
        email: SKY,
        role: "scribe",
        tableIds: [f.t1, f.t2],
      }),
      201,
    );
    // A copy from an earlier visit, not downloaded.
    const earlier = await stack.device().signIn(SKY, "Sky Scribe");
    const before = await earlier.open(wid);
    earlier.net.down();
    await until(() => before.status === "offline");
    const kept = addNote(before, f.t1, "Kept from an earlier visit.");
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    earlier.net.up();
    await until(() => before.recoveryCopy() !== null);
    earlier.destroy();
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "active" }), 200);

    // Two tabs open, each offering that copy; each then keeps a note the workshop won't take.
    const one = await stack.device().signIn(SKY, "Sky Scribe");
    const a = await one.open(wid);
    await until(() => a.recoveryCopy() !== null);
    const two = await stack.device().signIn(SKY, "Sky Scribe");
    const b = await two.open(wid);
    await until(() => b.recoveryCopy() !== null);
    expect(a.recoveryCopy()!.held.entries).toEqual([kept.id]);
    expect(b.recoveryCopy()!.held.entries).toEqual([kept.id]);
    one.net.down();
    two.net.down();
    await until(() => a.status === "offline" && b.status === "offline");
    const first = addNote(a, f.t1, "Logged in the first tab.");
    const second = addNote(b, f.t2, "Logged in the second tab.");
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    one.net.up();
    await until(() => a.recoveryCopy()!.held.entries.includes(first.id));
    two.net.up();
    await until(() => b.recoveryCopy()!.held.entries.includes(second.id));
    one.destroy();
    two.destroy();

    // The next visit offers all three.
    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    expect([...next.recoveryCopy()!.held.entries].sort()).toEqual([kept.id, first.id, second.id].sort());
    expect(
      next
        .recoveryCopy()!
        .backup.workshop.entries.map((e) => e.text)
        .sort(),
    ).toEqual(["Kept from an earlier visit.", "Logged in the first tab.", "Logged in the second tab."]);
  });

  it("keeps a tab's changes when the other tab deletes the device's copy of the document", async () => {
    const [one, a, two, b] = await twoTabs();
    one.net.down();
    two.net.down();
    await until(() => a.status === "offline" && b.status === "offline");
    addNote(a, f.t1, "Logged in the first tab.");
    const second = addNote(b, f.t1, "Logged in the second tab.");
    const copies = recorded(b);
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    // The workshop refuses the first tab's note: that tab keeps it in its copy and deletes the device's copy of the
    // table's document, which the second tab keeps its own unconfirmed note in.
    one.net.up();
    await until(() => a.recoveryCopy() !== null);
    // Not lost: the second tab keeps its note in its copy at once.
    await until(() => copies.length === 1);
    expect(copies[0]!.held.entries).toEqual([second.id]);

    // The second tab keeps working offline: its next note is kept on the device again, with the first.
    const third = addNote(b, f.t1, "Logged in the second tab afterwards.");
    expect(hasNote(b, third.id)).toBe(true);
    await until(async () => (await unsyncedWorkshops(b.principal.id)).includes(wid));
    one.destroy();
    two.destroy();

    // Reactivated, the next visit sends what the second tab kept on the device.
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "active" }), 200);
    const [, fac] = await facilitatorDevice();
    const again = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await again.open(wid);
    await until(() => hasNote(fac, second.id) && hasNote(fac, third.id));
    // What reached the workshop settles out of the copy.
    await until(() => !next.recoveryCopy()?.held.entries.includes(second.id));
  });

  it("keeps the document on the device again with the next change after the other tab deleted it", async () => {
    const [one, a, two, b] = await twoTabs();
    one.net.down();
    await until(() => a.status === "offline");
    addNote(a, f.t1, "Logged in the first tab.");
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    one.net.up();
    await until(() => a.recoveryCopy() !== null);
    await until(() => b.grant.archived);
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "active" }), 200);
    await until(() => !b.grant.archived && b.status === "live");

    // The second tab had nothing unconfirmed when the first deleted the device's copy; offline, it logs a note.
    two.net.down();
    await until(() => b.status === "offline");
    const note = addNote(b, f.t1, "Logged offline in the second tab.");
    await until(async () => (await unsyncedWorkshops(b.principal.id)).includes(wid));
    one.destroy();
    two.destroy();

    const [, fac] = await facilitatorDevice();
    const again = await stack.device().signIn(SKY, "Sky Scribe");
    await again.open(wid);
    await until(() => hasNote(fac, note.id));
  });

  it("keeps both tabs' notes when both close before the server confirms them", async () => {
    const [one, a, two, b] = await twoTabs();
    const person = a.principal.id;
    one.net.down();
    two.net.down();
    await until(() => a.status === "offline" && b.status === "offline");
    const first = addNote(a, f.t1, "Logged in the first tab.");
    await until(async () => (await listedOnDevice(person, f.t1)).includes(first.id));
    const second = addNote(b, f.t1, "Logged in the second tab.");
    await until(async () => (await listedOnDevice(person, f.t1)).includes(second.id));
    expect(await listedOnDevice(person, f.t1)).toEqual([first.id, second.id].sort());
    one.destroy();
    two.destroy();
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    // The next visit holds both notes; the archived workshop takes neither, so both go into the copy.
    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    await until(() => next.recoveryCopy()!.held.entries.length === 2);
    expect([...next.recoveryCopy()!.held.entries].sort()).toEqual([first.id, second.id].sort());
  });

  it("keeps a closed tab's note when the other tab's own change was confirmed meanwhile", async () => {
    const [one, a, two, b] = await twoTabs();
    const person = a.principal.id;
    const [, fac] = await facilitatorDevice();
    two.net.down();
    await until(() => b.status === "offline");
    const second = addNote(b, f.t1, "Logged offline in the second tab.");
    await until(async () => (await listedOnDevice(person, f.t1)).includes(second.id));
    // The first tab is online: the server confirms its note, and the first tab forgets its own list and flag only.
    const first = addNote(a, f.t1, "Logged in the first tab.");
    await until(() => hasNote(fac, first.id));
    await until(async () => !(await listedOnDevice(person, f.t1)).includes(first.id));
    expect(await listedOnDevice(person, f.t1)).toEqual([second.id]);
    expect(await unsyncedWorkshops(person)).toContain(wid);
    two.destroy();
    one.destroy();
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    expect(next.recoveryCopy()!.held.entries).toEqual([second.id]);
    expect(next.recoveryCopy()!.backup.workshop.entries.map((e) => e.text)).toEqual([
      "Logged offline in the second tab.",
    ]);
  });

  it("keeps a tab's later change to a note that another tab sent from the device's copy", async () => {
    await member();
    const two = await stack.device().signIn(SKY, "Sky Scribe");
    const b = await two.open(wid);
    const person = b.principal.id;
    const [, fac] = await facilitatorDevice();
    two.net.down();
    await until(() => b.status === "offline");
    const note = addNote(b, f.t1, "Logged offline in the second tab.");
    await until(async () => (await listedOnDevice(person, f.t1)).includes(note.id));

    // The first tab opens with the note from the device's copy and sends it: the server has it, so the second
    // tab's flag and list go.
    const one = await stack.device().signIn(SKY, "Sky Scribe");
    await one.open(wid);
    await until(() => hasNote(fac, note.id));
    await until(async () => (await listedOnDevice(person, f.t1)).length === 0);

    // Still offline, the second tab changes the note, then closes.
    b.workshop.entries.find((e) => e.id === note.id)!.text = "Changed offline in the second tab.";
    b.touch();
    await until(async () => (await listedOnDevice(person, f.t1)).includes(note.id));
    two.destroy();
    one.destroy();
    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);

    const three = await stack.device().signIn(SKY, "Sky Scribe");
    const next = await three.open(wid);
    await until(() => next.recoveryCopy() !== null);
    expect(next.recoveryCopy()!.backup.workshop.entries.map((e) => e.text)).toEqual([
      "Changed offline in the second tab.",
    ]);
  });
});
