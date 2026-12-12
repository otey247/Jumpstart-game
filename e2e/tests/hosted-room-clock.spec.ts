// The facilitator runs the room from the control room: starts a round, calls time, and posts a message. Every
// device in the room shows it: two scribes, a participant's phone, and a second facilitator. The clocks agree:
// each device's display turns to the same second within a second of the others, measured on the devices' own
// screens.

import { expect, test, type Device } from "../support/room.ts";
import {
  openCompanion,
  openParticipant,
  openRoom,
  recordShown,
  recordedShown,
  shownByAll,
  spreads,
} from "../support/views.ts";

test("a round, a time call, and a message reach every device, and the clocks agree", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const codeA = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const sam = room.person("sam", "Sam Scribe");
  const gil = room.person("gil", "Gil Facilitator");
  await fac.addMember(wid, sam, "scribe", [billing.id]);
  await fac.addMember(wid, gil, "facilitator");

  const lead = await room.signedIn("facilitator", facilitator);
  const second = await room.signedIn("second facilitator", gil);
  const scribeA = await room.joined("scribe A", codeA.code, "Ana Scribe");
  const scribeB = await room.signedIn("scribe B", sam);
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  const control = lead.page;
  await openRoom(control, wid);
  await openCompanion(second.page, wid, "board");
  await openCompanion(scribeA.page, wid, "log");
  await openCompanion(scribeB.page, wid, "log");
  await openParticipant(phone.page, wid, "live");

  // Each device's clock, as it shows the room clock: the control room's face, the companion header, the phone.
  const header = { state: "#room-clock", time: "#room-clock-time", phase: "#room-clock-phase" };
  const clocks: Array<{ d: Device; state: string; time: string; phase: string }> = [
    { d: lead, state: "#rc-face", time: "#rc-time", phase: "#rc-phase" },
    { d: second, ...header },
    { d: scribeA, ...header },
    { d: scribeB, ...header },
    { d: phone, state: "#pv-clock", time: "#pv-clock-time", phase: "#pv-clock-phase" },
  ];
  for (const c of clocks) await recordShown(c.d.page, "clock", [c.time]);

  await test.step("the facilitator starts a round; every clock runs", async () => {
    await control.click("#rc-start");
    for (const c of clocks) {
      await expect(c.d.page.locator(c.state), c.d.label).toHaveAttribute("data-state", "running");
      await expect(c.d.page.locator(c.phase), c.d.label).toHaveText("Round 1");
    }
  });

  await test.step("every display turns to the same second within a second of the others", async () => {
    // Wait for three seconds to pass on every device: each shows them as they come.
    const ticking = (text: string): boolean => text !== "25:00";
    let common: string[] = [];
    let shown: Array<Array<[number, string]>> = [];
    await expect
      .poll(async () => {
        shown = await Promise.all(clocks.map((c) => recordedShown(c.d.page, "clock")));
        common = shownByAll(shown, ticking);
        return common.length;
      }, "seconds every device showed")
      .toBeGreaterThanOrEqual(3);
    const apart = spreads(shown, common);
    test.info().annotations.push({ type: "clock spread", description: `${apart.join(", ")} ms` });
    for (const s of apart) expect(s, "the clocks agree within a second").toBeLessThanOrEqual(1_000);
  });

  await test.step("the facilitator calls time; every device shows the final lap", async () => {
    await control.click("#rc-call");
    for (const c of clocks) {
      await expect(c.d.page.locator(c.state), c.d.label).toHaveAttribute("data-state", "final-lap");
      await expect(c.d.page.locator(c.phase), c.d.label).toHaveText("Final lap");
    }
    for (const c of clocks.slice(1)) {
      await expect(c.d.page.locator("#sr-timer"), `${c.d.label} hears it`).toHaveText("Time is called. Final lap.");
    }
  });

  const message = room.text("Back in the main room in five minutes");
  await test.step("the facilitator posts a message; every device shows it", async () => {
    await control.fill("#bc-text", message);
    await control.click("#bc-post");
    await expect(control.locator("#bc-now .rbc-text")).toHaveText(message);
    await expect(control.locator("#bc-now .rbc-by")).toHaveText(`Posted by ${facilitator.name}`);
    for (const c of clocks.slice(1)) {
      const page = c.d.page;
      await expect(page.locator("#banner"), c.d.label).toContainText(message);
      await expect(page.locator("#banner .banner-by"), c.d.label).toHaveText(facilitator.name);
      await expect(page.locator("#sr-status"), `${c.d.label} hears it`).toHaveText(`Message for the room: ${message}`);
    }
  });
});
