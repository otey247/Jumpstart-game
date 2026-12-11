// Presence across devices: who is connected and what they have open, once per person; one device driving each
// Spotlight; and a participant moving to the table they pick.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docName } from "@gt/model";
import type { RemoteStore } from "../../src/store/remote-store.ts";
import { Stack, fixture, pause, until, type Fixture, type WebDevice } from "./harness.ts";

const FRAN = "fran@example.com";
const SKY = "sky@example.com";
const KIM = "kim@example.com";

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

async function facilitatorDevice(persist = true): Promise<[WebDevice, RemoteStore]> {
  const device = await stack.device({ persist }).signIn(FRAN, "Fran Facilitator");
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

const summary = (s: RemoteStore): string[] =>
  s.presence().map((p) => [p.name, p.role, p.tableId ?? "-", p.view ?? "-"].join(" "));

function ok(res: { statusCode: number; body: string }, status: number): void {
  if (res.statusCode !== status) throw new Error(`Expected ${status}, got ${res.statusCode}: ${res.body}`);
}

/** The awareness client id a store's device uses on a table's Spotlight document. */
function spotlightClient(s: RemoteStore, tableId: string): number {
  const doc = s.documents().get(docName({ kind: "spotlight", workshopId: wid, tableId }));
  if (!doc) throw new Error("The Spotlight document is not open on this device");
  return doc.clientID;
}

/**
 * Opens devices of two people, a pair at a time, until one of the first person's devices comes before one of the
 * second's on a table's Spotlight document (a lower awareness client id), and returns those two.
 */
async function inOrder(
  first: () => Promise<RemoteStore>,
  second: () => Promise<RemoteStore>,
  tableId: string,
): Promise<[RemoteStore, RemoteStore]> {
  const a: RemoteStore[] = [];
  const b: RemoteStore[] = [];
  for (let i = 0; i < 10; i++) {
    a.push(await first());
    b.push(await second());
    const low = a.reduce((x, y) => (spotlightClient(y, tableId) < spotlightClient(x, tableId) ? y : x));
    const high = b.reduce((x, y) => (spotlightClient(y, tableId) > spotlightClient(x, tableId) ? y : x));
    if (spotlightClient(low, tableId) < spotlightClient(high, tableId)) return [low, high];
  }
  throw new Error("No two devices came in that order");
}

describe("presence", () => {
  it("shows who is connected and what they have open, once per person", async () => {
    const [franDevice, fran] = await facilitatorDevice();
    const [, franAgain] = await facilitatorDevice(false);
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [participantDevice, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);
    fran.setPresenceView("room");
    franAgain.setPresenceView("log");
    scribe.setPresenceView("log");
    participant.setPresenceView("participant");

    const expected = [
      `Fran Facilitator facilitator - room`,
      `Pat Participant participant ${f.t1} participant`,
      `Sam Scribe scribe ${f.t1} log`,
    ];
    await until(() => summary(fran).join("|") === expected.join("|"));
    expect(fran.presence()[0]!.id).toBe(franDevice.me!.presenceId);
    await until(() => summary(participant).length === 3);
    expect(summary(participant)[0]).toBe(`Pat Participant participant ${f.t1} participant`);

    participantDevice.destroy();
    await until(() => summary(fran).length === 2);
    expect(summary(fran)).toEqual([expected[0], expected[2]]);
  });

  it("agrees on one device to drive a Spotlight, and hands it over when that device stops showing it", async () => {
    const [, fran] = await facilitatorDevice();
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    const [, participant] = await guestDevice(f.roomCode.code, "Pat Participant", f.t1);
    const runners = [fran, scribe];
    const driving = (): RemoteStore[] => runners.filter((s) => s.drivesSpotlight(f.t1));

    expect(driving()).toEqual([]);
    fran.showSpotlight(f.t1);
    scribe.showSpotlight(f.t1);
    participant.showSpotlight(f.t1);
    expect(participant.drivesSpotlight(f.t1)).toBe(false);
    await until(() => driving().length === 1);
    await pause(300);
    expect(driving()).toHaveLength(1);
    const driver = driving()[0]!;
    const other = driver === fran ? scribe : fran;

    driver.showSpotlight(null);
    expect(driver.drivesSpotlight(f.t1)).toBe(false);
    await until(() => other.drivesSpotlight(f.t1));

    // Another table's Spotlight is decided apart: the scribe of the first table can't drive the second's.
    fran.showSpotlight(f.t2);
    expect(fran.drivesSpotlight(f.t2)).toBe(true);
    expect(scribe.drivesSpotlight(f.t2)).toBe(false);
  });

  it("counts a staff scribe of several tables among the devices that may drive their tables' Spotlights", async () => {
    ok(
      await f.facilitator.post(`/api/workshops/${wid}/members`, { email: SKY, role: "scribe", tableIds: [f.t1, f.t2] }),
      201,
    );
    const [sky, fran] = await inOrder(
      async () => (await stack.device().signIn(SKY, "Sky Scribe")).open(wid),
      async () => (await facilitatorDevice())[1],
      f.t1,
    );
    expect(sky.grant.tableIds).toEqual([f.t1, f.t2]);
    fran.showSpotlight(f.t1);
    sky.showSpotlight(f.t1);
    expect(sky.drivesSpotlight(f.t1)).toBe(true);
    await until(() => !fran.drivesSpotlight(f.t1));
    await pause(300);
    expect(sky.drivesSpotlight(f.t1)).toBe(true);
    expect(fran.drivesSpotlight(f.t1)).toBe(false);
  });

  it("never counts a device that shows a Spotlight it can't write", async () => {
    const [, fac] = await facilitatorDevice();
    const t3 = (await fac.addTable("Pharmacy")).id;
    // The server knows the new table once the registry change is stored.
    await until(
      async () =>
        (
          await f.facilitator.post(`/api/workshops/${wid}/members`, {
            email: KIM,
            role: "scribe",
            tableIds: [f.t2, t3],
          })
        ).statusCode === 201,
    );
    const [kim, fran] = await inOrder(
      async () => (await stack.device().signIn(KIM, "Kim Scribe")).open(wid),
      async () => (await facilitatorDevice())[1],
      f.t1,
    );
    expect([...kim.grant.tableIds].sort()).toEqual([f.t2, t3].sort());
    kim.showSpotlight(f.t1);
    fran.showSpotlight(f.t1);
    expect(kim.drivesSpotlight(f.t1)).toBe(false);
    await pause(500);
    expect(fran.drivesSpotlight(f.t1)).toBe(true);
  });
});

describe("a participant's table", () => {
  it("moves the participant to the table they pick, for every device", async () => {
    const [, fran] = await facilitatorDevice();
    const [participantDevice, participant] = await guestDevice(f.roomCode.code, "Pat Participant");
    const [, scribe] = await guestDevice(f.scribeCode.code, "Sam Scribe");
    expect(participant.principal.tableId).toBeNull();
    participant.setPresenceView("participant");
    await until(() => summary(fran).includes(`Pat Participant participant - participant`));

    await participant.setMyTable(f.t2);
    expect(participant.principal.tableId).toBe(f.t2);
    await until(() => summary(fran).includes(`Pat Participant participant ${f.t2} participant`));
    await participantDevice.whoAmI();
    expect(participantDevice.me).toMatchObject({ kind: "guest", tableId: f.t2 });

    await expect(participant.setMyTable("t_not_here")).rejects.toMatchObject({ code: "missing" });
    await expect(scribe.setMyTable(f.t2)).rejects.toMatchObject({ code: "forbidden" });

    // Questions go to the chosen table.
    await participant.submitSuggestion(f.t2, "find-out", "Who signs off on the overtime?");
    await until(() => fran.suggestions(f.t2).some((s) => s.text === "Who signs off on the overtime?"));
  });
});
