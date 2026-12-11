// @vitest-environment happy-dom
// One device drives each table's Spotlight: of the linked devices that show the table and can write it, the one
// with the lowest device id writes the timer transitions that come due on their own. A person's own actions are
// written from the device where they happen; devices that follow never write the timer; when the driver leaves,
// the next device takes over on its next tick.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Role, Spotlight } from "@gt/model";
import type { LocalStore } from "../src/store/local-store.ts";
import { $maybe, T1, T2, WID, click, harness, text, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

function device(
  role: Role,
  id: string,
  deviceId: string,
  tableIds: string[] = role === "scribe" ? [T1] : [],
): LocalStore {
  return h.workspace.open(
    WID,
    { role, tableIds, archived: false },
    { id, name: id, role, tableIds, tableId: role === "participant" ? T1 : null },
    { deviceId },
  );
}

/** The Spotlight as the server holds it. */
const stored = (): Spotlight => h.workspace.copy(WID)!.workshop.spotlights[T1]!;

describe("choosing the device that drives a Spotlight", () => {
  it("is the lowest device id among those that show the table and can write it", () => {
    h = harness();
    const participant = device("participant", "p_hana", "d_a");
    const scribe = device("scribe", "p_rosa", "d_b");
    const facilitator = device("facilitator", "p_sam", "d_c");
    const otherTable = device("scribe", "p_kenji", "d_0", [T2]);

    participant.showSpotlight(T1);
    otherTable.showSpotlight(T1);
    expect(participant.drivesSpotlight(T1)).toBe(false); // can't write it
    expect(otherTable.drivesSpotlight(T1)).toBe(false); // can't write another table's Spotlight
    expect(scribe.drivesSpotlight(T1)).toBe(false); // doesn't show it

    facilitator.showSpotlight(T1);
    expect(facilitator.drivesSpotlight(T1)).toBe(true);
    scribe.showSpotlight(T1);
    expect(scribe.drivesSpotlight(T1)).toBe(true);
    expect(facilitator.drivesSpotlight(T1)).toBe(false);
    expect(facilitator.drivesSpotlight(T2)).toBe(false);

    scribe.showSpotlight(null);
    expect(facilitator.drivesSpotlight(T1)).toBe(true);
    scribe.showSpotlight(T1);
    scribe.destroy();
    expect(facilitator.drivesSpotlight(T1)).toBe(true);
    // The workshop's own copy plays the server: it never drives.
    expect(h.workspace.copy(WID)!.drivesSpotlight(T1)).toBe(false);
  });
});

describe("driving the timer across two devices", () => {
  it("writes each transition once, from the driver only", () => {
    h = harness();
    const lead = device("scribe", "p_rosa", "d_1");
    const other = device("scribe", "p_kenji", "d_2");
    other.showSpotlight(T1);
    h.mount(lead, "spotlight");
    expect(lead.drivesSpotlight(T1)).toBe(true);
    click("#sp-draw");
    const card = stored().current;
    expect(card).not.toBeNull();
    expect(stored().phase).toBe("read");

    const leadWrites = vi.spyOn(lead, "touch");
    const otherWrites = vi.spyOn(other, "touch");
    h.advance(stored().readSeconds * 1000 + 400);
    expect(stored().phase).toBe("answer");
    expect(leadWrites).toHaveBeenCalledTimes(1);
    h.advance(stored().answerSeconds * 1000 + 400);
    expect(stored().phase).toBe("time");
    expect(leadWrites).toHaveBeenCalledTimes(2);
    expect(otherWrites).not.toHaveBeenCalled();
    expect(stored().current).toBe(card);
  });

  it("never writes from a device that follows, and takes over when the driver leaves", () => {
    h = harness();
    const lead = device("scribe", "p_rosa", "d_1");
    const follower = device("scribe", "p_kenji", "d_2");
    lead.showSpotlight(T1);
    h.mount(follower, "spotlight");
    expect(follower.drivesSpotlight(T1)).toBe(false);
    // A person's own action is written where it happens, driver or not.
    click("#sp-draw");
    expect(stored().phase).toBe("read");

    const writes = vi.spyOn(follower, "touch");
    h.advance(stored().readSeconds * 1000 + 400);
    // The follower shows the answer phase from the clock, but leaves the write to the driver.
    expect(text("#sp-phase")).toBe("Answer");
    expect(stored().phase).toBe("read");
    expect(writes).not.toHaveBeenCalled();

    lead.destroy();
    expect(follower.drivesSpotlight(T1)).toBe(true);
    h.advance(400);
    expect(stored().phase).toBe("answer");
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("stops showing the table when the Spotlight view closes, so another device can drive", () => {
    h = harness();
    const lead = device("scribe", "p_rosa", "d_1");
    const other = device("scribe", "p_kenji", "d_2");
    other.showSpotlight(T1);
    h.mount(lead, "spotlight");
    expect(other.drivesSpotlight(T1)).toBe(false);
    click('.tab[data-view="log"]');
    expect($maybe('.view[data-view="spotlight"]')?.hidden).toBe(true);
    expect(other.drivesSpotlight(T1)).toBe(true);
    click('.tab[data-view="spotlight"]');
    expect(other.drivesSpotlight(T1)).toBe(false);
  });
});
