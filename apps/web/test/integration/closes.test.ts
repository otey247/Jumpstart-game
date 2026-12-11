// What a RemoteStore does when the server closes or refuses something: a refused change leaves a recovery copy and
// reopens that document from the server, a change of access reopens the workshop with the new access, an ended
// session stops reconnecting, and a deleted workshop or table closes on every device.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docName, type DocRef } from "@gt/model";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { newestRecoveryCopy } from "../../src/store/remote/persistence.ts";
import type { RecoveryCopy } from "../../src/store/types.ts";
import { Stack, addNote, fixture, hasNote, pause, until, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";
const SKY = "sky@example.com";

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

const nameOf = (kind: DocRef["kind"], tableId?: string): string =>
  docName(
    tableId === undefined ? ({ kind, workshopId: wid } as DocRef) : ({ kind, workshopId: wid, tableId } as DocRef),
  );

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

function ok(res: { statusCode: number; body: string }, status: number): void {
  if (res.statusCode !== status) throw new Error(`Expected ${status}, got ${res.statusCode}: ${res.body}`);
}

describe("a change the server refuses", () => {
  it("keeps a recovery copy, then reopens that document from the server without the change", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const kept = addNote(scribe, f.t1, "Faxes pile up on Mondays.");
    await until(() => hasNote(fac, kept.id));

    const copies: RecoveryCopy[] = [];
    scribe.on("recovery", (copy) => copies.push(copy));
    const name = nameOf("table", f.t1);
    const doc = scribe.documents().get(name)!;
    // Content outside the document's own maps: the server refuses the update and closes the document.
    doc.transact(() => doc.getMap("elsewhere").set("x", 1), "forced");

    await until(() => copies.length === 1);
    expect(scribe.recoveryCopy()).toBe(copies[0]);
    expect(JSON.stringify(copies[0]!.backup)).toContain("Faxes pile up on Mondays.");
    await until(() => {
      const fresh = scribe.documents().get(name);
      return !!fresh && fresh !== doc && scribe.status === "live";
    });
    expect(scribe.documents().get(name)!.share.has("elsewhere")).toBe(false);
    expect(hasNote(scribe, kept.id)).toBe(true);

    // The copy is kept on the device for the next visit.
    const stored = await newestRecoveryCopy(scribe.principal.id, wid);
    expect(stored?.savedAt).toBe(copies[0]!.savedAt);

    // The document syncs again.
    const after = addNote(scribe, f.t1, "Written after the refusal.");
    await until(() => hasNote(fac, after.id));
  });
});

describe("access that changes while the workshop is open", () => {
  it("reopens with the new tables when a facilitator moves a staff scribe", async () => {
    ok(
      await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [f.t1] }),
      201,
    );
    const [, fac] = await facilitatorDevice();
    const skyDevice = await stack.device().signIn(SKY, "Sky Scribe");
    const sky = await skyDevice.open(wid);
    expect(sky.grant).toMatchObject({ role: "scribe", tableIds: [f.t1] });
    const secretAt2 = addNote(fac, f.t2, "Billing's own confidential note.", { confidential: true });
    const secretAt1 = addNote(fac, f.t1, "The front desk's own confidential note.", { confidential: true });
    await until(() => hasNote(sky, secretAt1.id));
    expect(hasNote(sky, secretAt2.id)).toBe(false);

    ok(
      await f.facilitator.patch(`/api/workshops/${wid}/members/${encodeURIComponent(SKY)}`, { tableIds: [f.t2] }),
      200,
    );
    await until(() => sky.grant.tableIds.join() === f.t2);
    await until(() => sky.documents().has(nameOf("private", f.t2)) && !sky.documents().has(nameOf("private", f.t1)));
    await until(() => hasNote(sky, secretAt2.id) && !hasNote(sky, secretAt1.id));
    await until(() => sky.status === "live");
    expect(sky.principal.tableIds).toEqual([f.t2]);

    const moved = addNote(sky, f.t2, "Now writing at Billing.");
    await until(() => hasNote(fac, moved.id));
  });

  it("turns every device read-only when the workshop is archived, and back when it is reactivated", async () => {
    const [, fac] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    expect(fac.capabilities.deleteWorkshop).toBe(true);

    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "archived" }), 200);
    await until(() => fac.grant.archived && scribe.grant.archived);
    expect(fac.capabilities.deleteWorkshop).toBe(false);
    await until(() => scribe.status === "live" && fac.status === "live");
    const rejected: string[] = [];
    scribe.on("rejected", (r) => rejected.push(...r.map((x) => x.reason)));
    const refused = addNote(scribe, f.t1, "Written after the archive.");
    expect(rejected.length).toBeGreaterThan(0);
    expect(hasNote(scribe, refused.id)).toBe(false);
    expect(fac.setBanner("Archived")).toBe(false);

    ok(await f.facilitator.patch(`/api/workshops/${wid}`, { status: "active" }), 200);
    await until(() => !fac.grant.archived && !scribe.grant.archived);
    await until(() => scribe.status === "live");
    const again = addNote(scribe, f.t1, "Written after reactivating.");
    await until(() => hasNote(fac, again.id));
  });
});

describe("an ended session", () => {
  it("stops reconnecting and keeps showing what the device has", async () => {
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [participantDevice, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);

    ok(await f.facilitator.delete(`/api/workshops/${wid}/codes/${f.roomCode.id}`), 204);
    await until(() => participant.status === "session-ended");
    expect(participantDevice.hub.sessionEnded).toBe(true);
    const sockets = participantDevice.net.created;
    await pause(800);
    expect(participantDevice.net.created).toBe(sockets);
    expect(participantDevice.hub.socketState).toBe("disconnected");
    expect(participant.status).toBe("session-ended");
    expect(participant.workshop.client).toBe("Northwind Health");
    // Other sessions carry on.
    expect(scribe.status).toBe("live");
  });
});

describe("a deleted workshop or table", () => {
  it("closes a removed table's documents on every device", async () => {
    const [, fac] = await facilitatorDevice();
    const [, other] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const deleted: Array<string | null> = [];
    other.on("deleted", ({ tableId }) => deleted.push(tableId));
    expect(other.documents().has(nameOf("table", f.t2))).toBe(true);

    await fac.removeTable(f.t2);
    await until(() => !other.documents().has(nameOf("table", f.t2)));
    await until(() => !other.workshop.tables.some((t) => t.id === f.t2));
    expect(other.status).toBe("live");
    expect(deleted.every((id) => id === f.t2)).toBe(true);
  });

  it("closes the workshop and removes this device's copy when the workshop is deleted", async () => {
    const [facDevice, fac] = await facilitatorDevice();
    const databases = fac.databaseNames();
    expect(databases.length).toBeGreaterThan(0);

    ok(await f.facilitator.delete(`/api/workshops/${wid}`), 204);
    await until(() => facDevice.events.includes(`gone ${wid}`));
    expect(fac.documents().size).toBe(0);
    await until(async () => {
      const names = (await indexedDB.databases()).map((d) => d.name);
      return databases.every((n) => !names.includes(n));
    });
  });
});
