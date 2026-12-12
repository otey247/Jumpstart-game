// Removing a table, and removing a staff member, while their devices are open. The people it concerns leave
// cleanly and are told what happened in plain words: the guest scribe of a removed table is signed out, a
// participant at it picks the table they are at now, a staff scribe of several tables keeps the others, and a
// removed staff member's devices leave the workshop. Nobody else is disturbed: their connections stay up and
// their notes keep flowing.

import { expect, test, type Device } from "../support/room.ts";
import {
  STATUS,
  boardNote,
  expectLive,
  logNote,
  openCompanion,
  openParticipant,
  openRoom,
  status,
} from "../support/views.ts";

/** The realtime close that ends a session (REALTIME_CLOSE in @gt/model). */
const SESSION_ENDED = 4001;

const sessionEnded = async (d: Device): Promise<boolean> => (await d.closes()).some((c) => c.code === SESSION_ENDED);

test("removing a table while people are at it: they leave it cleanly, and nobody else is disturbed", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing", "Care"]);
  const [front, billing, care] = [tables[0]!, tables[1]!, tables[2]!];
  const billingCode = await fac.createCode(wid, { kind: "scribe", tableId: billing.id });
  const frontCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const sam = room.person("sam", "Sam Scribe");
  await fac.addMember(wid, sam, "scribe", [billing.id, care.id]);

  const lead = await room.signedIn("facilitator", facilitator);
  const billingScribe = await room.joined("Billing's guest scribe", billingCode.code, "Bea Billing");
  const billingPhone = await room.joined("participant at Billing", roomCode.code, "Pia Billing", billing.id, {
    phone: true,
  });
  const samDevice = await room.signedIn("scribe of Billing and Care", sam);
  const frontScribe = await room.joined("Front desk's guest scribe", frontCode.code, "Fred Front");
  const frontPhone = await room.joined("participant at Front desk", roomCode.code, "Flo Front", front.id, {
    phone: true,
  });

  await openCompanion(billingScribe.page, wid, "log");
  await openCompanion(samDevice.page, wid, "board");
  await openCompanion(frontScribe.page, wid, "log");
  await openParticipant(billingPhone.page, wid, "board");
  await openParticipant(frontPhone.page, wid, "board");
  const control = await lead.newPage();
  await openRoom(control, wid);
  const people = lead.page;
  await people.goto(`/w/${wid}/people`);

  const billingNote = room.text("Invoices go out on the 3rd");
  await logNote(billingScribe.page, { text: billingNote, card: "W1" });
  await expect(boardNote(samDevice.page, billingNote)).toBeVisible();
  await expect(billingPhone.page.locator(".pv-note", { hasText: billingNote })).toBeVisible();

  const before = new Map([frontScribe, frontPhone].map((d) => [d, d.socketsOpened.length]));

  await test.step("the facilitator removes Billing on the People page", async () => {
    await people.locator(`[data-act="table-remove"][data-id="${billing.id}"]`).click();
    const dialog = people.locator("dialog.modal");
    await expect(dialog).toContainText("1 note logged at Billing will be removed with it.");
    await dialog.getByRole("button", { name: "Remove table" }).click();
    await expect(people.locator(`[data-act="table-remove"][data-id="${billing.id}"]`)).toHaveCount(0);
    await expect(control.locator(`.rtile[data-table="${billing.id}"]`)).toHaveCount(0);
  });

  await test.step("Billing's guest scribe is signed out, and told how to get back in", async () => {
    await expect.poll(() => sessionEnded(billingScribe), "the session ended").toBe(true);
    await expect(status(billingScribe.page)).toHaveText(STATUS.guestEnded);
  });

  await test.step("the participant at Billing picks the table they are at now", async () => {
    const phone = billingPhone.page;
    await expect(phone.locator("#pick-gone")).toHaveText(
      "Your table is no longer in the workshop. Pick the table you're at now.",
    );
    await expect(phone.locator("[data-pick]")).toHaveText(["Front desk", "Care"]);
    await phone.click(`[data-pick="${care.id}"]`);
    await expect(phone.locator("#pv-board")).toBeVisible();
    await expect(phone.locator(".pv-table b")).toHaveText("Care");
    expect(await sessionEnded(billingPhone), "the participant's session goes on").toBe(false);
  });

  await test.step("the scribe of Billing and Care keeps Care", async () => {
    const page = samDevice.page;
    await expect(boardNote(page, billingNote)).toHaveCount(0);
    await expectLive(page);
    await openCompanion(page, wid, "log");
    await expect(page.locator("#log-tables")).toContainText("Care");
    await expect(page.locator("#log-tables")).not.toContainText("Billing");
    const careNote = room.text("Care calls back within a day");
    await logNote(page, { text: careNote, card: "W2" });
    await expect(control.locator(`.rtile[data-table="${care.id}"] .rnote`, { hasText: careNote })).toBeVisible();
  });

  await test.step("everyone else carries on, connected as before", async () => {
    const frontNote = room.text("Walk-ins queue at the door");
    await logNote(frontScribe.page, { text: frontNote, card: "W3" });
    await expect(frontPhone.page.locator(".pv-note", { hasText: frontNote })).toBeVisible();
    await expect(control.locator(`.rtile[data-table="${front.id}"] .rnote`, { hasText: frontNote })).toBeVisible();
    await expectLive(frontScribe.page);
    await expect(frontPhone.page.locator("#pick-gone")).toHaveCount(0);
    for (const [d, n] of before) expect(d.socketsOpened.length, `${d.label} kept its connection`).toBe(n);
    const exported = await fac.exportJson(wid);
    expect(exported.workshop.tables.map((t) => t.name)).toEqual(["Front desk", "Care"]);
    expect(exported.workshop.entries.some((e) => e.text === billingNote)).toBe(false);
  });
});

test("removing a staff member while their devices are open: they leave the workshop, and nobody else is disturbed", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const sam = room.person("sam", "Sam Scribe");
  const gil = room.person("gil", "Gil Facilitator");
  await fac.addMember(wid, sam, "scribe", [billing.id]);
  await fac.addMember(wid, gil, "facilitator");
  const frontCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });

  const lead = await room.signedIn("facilitator", facilitator);
  const samLaptop = await room.signedIn("Sam's laptop", sam);
  const samTablet = await room.signedIn("Sam's tablet", sam, { phone: true });
  const gilDevice = await room.signedIn("second facilitator", gil);
  const frontScribe = await room.joined("Front desk's guest scribe", frontCode.code, "Fred Front");
  // A device learns it lost the workshop when the server refuses it a realtime token; the browser reports that
  // answer in the console as it reports any 4xx.
  for (const d of [samLaptop, samTablet]) d.allow(/404 \(Not Found\) \(\/api\/workshops\/[^/]+\/realtime-token\)$/);
  await openCompanion(samLaptop.page, wid, "log");
  await openCompanion(samTablet.page, wid, "board");
  await openCompanion(gilDevice.page, wid, "board");
  await openCompanion(frontScribe.page, wid, "log");
  const people = lead.page;
  await people.goto(`/w/${wid}/people`);
  const before = new Map([gilDevice, frontScribe].map((d) => [d, d.socketsOpened.length]));

  await test.step("the facilitator removes Sam on the People page", async () => {
    const row = people.locator(".mem-row", { hasText: sam.email });
    await row.locator('[data-act="remove-member"]').click();
    const dialog = people.locator("dialog.modal");
    await expect(dialog).toContainText("loses access to this workshop and is signed out of it on every device.");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(people.locator(".mem-row", { hasText: sam.email })).toHaveCount(0);
  });

  await test.step("each of Sam's devices leaves the workshop and says why", async () => {
    for (const d of [samLaptop, samTablet]) {
      await expect.poll(() => new URL(d.page.url()).pathname, `${d.label} leaves the workshop`).toBe("/");
      await expect(d.page.locator("#toasts")).toContainText("This workshop is no longer available to you.");
      await expect(d.page.locator(`a[href^="/w/${wid}"]`)).toHaveCount(0);
    }
    const res = await samLaptop.get("/api/me");
    expect(((await res.json()) as { principal?: unknown }).principal, "Sam stays signed in").toBeTruthy();
  });

  await test.step("everyone else carries on, connected as before", async () => {
    const note = room.text("The queue moves faster after nine");
    await logNote(frontScribe.page, { text: note, card: "W1" });
    await expect(boardNote(gilDevice.page, note)).toBeVisible();
    await expectLive(gilDevice.page);
    await expectLive(frontScribe.page);
    for (const [d, n] of before) expect(d.socketsOpened.length, `${d.label} kept its connection`).toBe(n);
  });
});
