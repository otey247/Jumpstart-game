// RemoteStores on the real server: changes reach every device, the server holds each role to what it may write,
// confidential notes stay on the devices allowed to read them, and edits made offline arrive once the connection
// is back.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAP, docName, newId, normalizeEntry, nowIso, writeEntry, type DocRef } from "@gt/model";
import { storedDoc } from "../../../server/test/integration/live.ts";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import {
  Stack,
  addNote,
  documentsHolding,
  fixture,
  hasNote,
  pause,
  until,
  type Fixture,
  type WebDevice,
} from "./harness.ts";

const FRAN = "fran@example.com";

let stack: Stack;
let f: Fixture;
let wid: string;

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

const ref = (kind: DocRef["kind"], tableId?: string): DocRef =>
  tableId === undefined ? ({ kind, workshopId: wid } as DocRef) : ({ kind, workshopId: wid, tableId } as DocRef);
const nameOf = (kind: DocRef["kind"], tableId?: string): string => docName(ref(kind, tableId));

async function facilitatorDevice(): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().signIn(FRAN, "Fran Facilitator");
  return [device, await device.open(wid)];
}

async function guestDevice(
  code: string,
  name: string,
  tableId: string | null = null,
): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device().join(code, name, tableId);
  return [device, await device.open(wid)];
}

/** A note written straight into a document, past the store's own checks, as a modified client would. */
function forceNote(store: RemoteStore, tableId: string, text: string): string {
  const entry = normalizeEntry({ id: newId("e"), at: nowIso(), table: tableId, text }, { requireId: true })!;
  const doc = store.documents().get(nameOf("table", tableId));
  if (!doc) throw new Error("The table's document is not open on this device");
  writeEntry(doc, entry, "forced");
  return entry.id;
}

async function storedEntryIds(name: string): Promise<string[]> {
  const doc = await storedDoc(stack.db, name);
  return doc ? [...doc.getMap(MAP.entries).keys()] : [];
}

describe("devices on one workshop", () => {
  it("see each other's notes, the banner, and the tables as they change", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    expect(fac.mode).toBe("hosted");
    expect(scribe.principal).toMatchObject({ role: "scribe", tableIds: [f.t1], name: "Sam Scribe" });

    const fromScribe = addNote(scribe, f.t1, "Referrals arrive by fax, most of them on Monday.");
    await until(() => hasNote(fac, fromScribe.id));
    const fromFacilitator = addNote(fac, f.t2, "Claims are checked by hand against each payer's rules.");
    await until(() => hasNote(scribe, fromFacilitator.id));

    expect(fac.setBanner("Back at 2:15")).toBe(true);
    await until(() => scribe.live.banner?.text === "Back at 2:15");
    expect(scribe.setBanner("Not mine to post")).toBe(false);

    const added = await fac.addTable("Care team");
    await until(() => scribe.workshop.tables.some((t) => t.id === added.id && t.name === "Care team"));
    await fac.renameTable(added.id, "Care coordination");
    await until(() => scribe.workshop.tables.find((t) => t.id === added.id)?.name === "Care coordination");
    expect(fac.pendingTable(added.id)).toBeNull();
    await fac.moveTable(added.id, 0);
    await until(() => scribe.workshop.tables[0]?.id === added.id);
    await fac.removeTable(added.id);
    await until(() => !scribe.workshop.tables.some((t) => t.id === added.id));
    expect(fac.workshop.tables.map((t) => t.id)).toEqual([f.t1, f.t2]);

    // What the server stored is what the devices show.
    await until(async () => (await storedEntryIds(nameOf("table", f.t1))).includes(fromScribe.id));
  });

  it("never lets a participant write, through the store or past it", async () => {
    const [, fac] = await facilitatorDevice();
    const [, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);
    expect(participant.principal).toMatchObject({ role: "participant", tableId: f.t1 });

    const rejected: string[] = [];
    participant.on("rejected", (r) => rejected.push(...r.map((x) => x.reason)));
    const attempt = addNote(participant, f.t1, "A participant's note");
    expect(rejected.length).toBeGreaterThan(0);
    expect(hasNote(participant, attempt.id)).toBe(false);
    expect(participant.setBanner("Hello")).toBe(false);
    await expect(participant.addTable("Mine")).rejects.toMatchObject({ code: "forbidden" });

    const forced = forceNote(participant, f.t1, "Forced past the store");
    await pause(500);
    expect(hasNote(fac, forced)).toBe(false);
    expect(await storedEntryIds(nameOf("table", f.t1))).not.toContain(forced);
    expect(participant.hasUnsyncedChanges()).toBe(false);
  });

  it("keeps nothing of the workshop on a participant's device", async () => {
    const [, fac] = await facilitatorDevice();
    const [participantDevice, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);
    const note = addNote(fac, f.t1, "Seen by the whole room.");
    await until(() => hasNote(participant, note.id));
    await pause(300);
    const prefix = `gt:v1:${participantDevice.me!.presenceId}:`;
    const kept = (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => n.startsWith(prefix));
    expect(kept).toEqual([]);
  });

  it("keeps a scribe to their own table", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");

    const own = addNote(scribe, f.t1, "The fax machine jams twice a day.");
    await until(() => hasNote(fac, own.id));

    const rejected: string[] = [];
    scribe.on("rejected", (r) => rejected.push(...r.map((x) => x.reason)));
    const elsewhere = addNote(scribe, f.t2, "Written at the wrong table");
    expect(rejected.length).toBeGreaterThan(0);
    expect(hasNote(scribe, elsewhere.id)).toBe(false);

    const forced = forceNote(scribe, f.t2, "Forced at the wrong table");
    await pause(500);
    expect(hasNote(fac, forced)).toBe(false);
    expect(await storedEntryIds(nameOf("table", f.t2))).not.toContain(forced);
    // The scribe's own table still syncs.
    const after = addNote(scribe, f.t1, "Still writing here.");
    await until(() => hasNote(fac, after.id));
  });

  it("never sends a confidential note to a participant or to another table's scribe", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe1] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [, scribe2] = await guestDevice(f.scribe2Code.code, "Kim Scribe");
    const [, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);

    const secretText = "The overtime can't last past June.";
    const secret = addNote(fac, f.t1, secretText, { confidential: true });
    const shared = addNote(fac, f.t1, "Faxes pile up on Mondays.");
    await until(() => hasNote(scribe1, secret.id) && hasNote(scribe2, shared.id) && hasNote(participant, shared.id));
    await pause(300);

    expect(documentsHolding(fac, secretText)).toEqual([nameOf("private", f.t1)]);
    expect(documentsHolding(scribe1, secretText)).toEqual([nameOf("private", f.t1)]);
    expect(documentsHolding(scribe2, secretText)).toEqual([]);
    expect(documentsHolding(participant, secretText)).toEqual([]);
    expect(hasNote(scribe2, secret.id)).toBe(false);
    expect(hasNote(participant, secret.id)).toBe(false);

    const privateDocs = (s: RemoteStore): string[] => [...s.documents().keys()].filter((n) => n.endsWith(":p"));
    expect(privateDocs(participant)).toEqual([]);
    expect(privateDocs(scribe2)).toEqual([nameOf("private", f.t2)]);
    expect(privateDocs(scribe1)).toEqual([nameOf("private", f.t1)]);

    // A note marked confidential later leaves the devices that may not read it. It moves from the table's document to
    // its private one: two documents whose updates can reach the table's scribe in either order, so wait for both.
    const entry = fac.workshop.entries.find((e) => e.id === shared.id)!;
    entry.confidential = true;
    fac.touch();
    await until(() => !hasNote(participant, shared.id) && !hasNote(scribe2, shared.id) && hasNote(scribe1, shared.id));
    expect(scribe1.workshop.entries.find((e) => e.id === shared.id)?.confidential).toBe(true);
  });
});

describe("a device that loses its connection", () => {
  it("sends the edits made offline when the connection returns, without losing any", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const before = addNote(scribe, f.t1, "Written while connected.");
    await until(() => hasNote(fac, before.id));

    scribeDevice.net.down();
    await until(() => scribe.status === "offline");
    const offline = [
      addNote(scribe, f.t1, "First note offline."),
      addNote(scribe, f.t1, "Second note offline."),
      addNote(scribe, f.t1, "Third note offline."),
    ];
    const edited = scribe.workshop.entries.find((e) => e.id === before.id)!;
    edited.text = "Written while connected, then edited offline.";
    scribe.touch();
    expect(scribe.hasUnsyncedChanges()).toBe(true);
    const meanwhile = addNote(fac, f.t1, "Meanwhile, at the front desk.");
    await pause(300);
    expect(offline.some((e) => hasNote(fac, e.id))).toBe(false);
    expect(hasNote(scribe, meanwhile.id)).toBe(false);

    scribeDevice.net.up();
    await until(() => scribe.status === "live");
    await until(() => offline.every((e) => hasNote(fac, e.id)) && hasNote(scribe, meanwhile.id));
    await until(() => fac.workshop.entries.find((e) => e.id === before.id)?.text === edited.text);
    await until(() => !scribe.hasUnsyncedChanges());
    // The server stores documents a moment after they change.
    const ids = [before, ...offline, meanwhile].map((e) => e.id);
    await until(async () => {
      const stored = await storedEntryIds(nameOf("table", f.t1));
      return ids.every((id) => stored.includes(id));
    });
  });

  it("reopens a workshop offline from what the device kept, and syncs it later", async () => {
    const [, fac] = await facilitatorDevice();
    const [scribeDevice, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const known = addNote(fac, f.t1, "Known before going offline.");
    await until(() => hasNote(scribe, known.id));
    // y-indexeddb writes in the background: let it keep what arrived.
    await pause(300);

    scribeDevice.net.down();
    const kept = addNote(scribe, f.t1, "Written offline before the page closed.");
    expect(scribe.hasUnsyncedChanges()).toBe(true);
    await pause(300);
    scribeDevice.stores.closeAll();

    const lease = await scribeDevice.stores.acquire(wid);
    expect(lease).not.toBeNull();
    const reopened = lease!.store as RemoteStore;
    expect(reopened).not.toBe(scribe);
    expect(reopened.status).toBe("offline");
    expect(hasNote(reopened, known.id)).toBe(true);
    expect(hasNote(reopened, kept.id)).toBe(true);
    expect(reopened.hasUnsyncedChanges()).toBe(true);

    scribeDevice.net.up();
    await until(() => reopened.status === "live");
    await until(() => hasNote(fac, kept.id));
    await until(() => !reopened.hasUnsyncedChanges());
    lease!.release();
  });
});
