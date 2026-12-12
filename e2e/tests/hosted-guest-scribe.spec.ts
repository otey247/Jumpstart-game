// A guest scribe: someone without an account who joins with a table's scribe code. Joining on the join page opens
// that table's Log. They write at their table only: the Log offers no other table, and on the Board only their
// table's notes can be changed. The facilitator sees them arrive, by name and table, in the people list and on
// the table's tile in the control room. (Writes sent anyway to another table are refused on the server:
// hosted-permissions.spec.ts.)

import { expect, test } from "../support/room.ts";
import { boardNote, expectLive, logNote, openCompanion, openRoom, showView } from "../support/views.ts";

test("a guest scribe joins with a scribe code, logs at their table only, and the facilitator sees them", async ({
  room,
}) => {
  const { wid, client, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const code = await fac.createCode(wid, { kind: "scribe", tableId: billing.id });

  const lead = await room.signedIn("facilitator", facilitator);
  const control = lead.page;
  await openRoom(control, wid);
  const companion = await lead.newPage();
  await openCompanion(companion, wid, "log", `?table=${encodeURIComponent(front.id)}`);
  const frontNote = room.text("Walk-ins wait for a free terminal");
  await logNote(companion, { text: frontNote, card: "W1" });
  const billingTile = control.locator(`.rtile[data-table="${billing.id}"]`);
  await expect(billingTile.locator(".rtile-people")).toContainText("No one here yet");

  const guest = await room.device("guest scribe");
  const page = guest.page;
  await test.step("the guest joins on the join page and lands in their table's Log", async () => {
    await page.goto("/join");
    await page.fill("#join-code", code.code);
    await page.click('#code-form button[type="submit"]');
    await expect(page.locator("#page-h")).toHaveText(client);
    await expect(page.locator("#main")).toContainText(
      "You'll join as the scribe for Billing: you log your table's notes.",
    );
    await expect(page.locator('input[name="join-table"]'), "a scribe code is for one table").toHaveCount(0);
    await page.fill("#join-name", "Gus Guest");
    await page.click(".join-submit");
    await expect(page).toHaveURL(new RegExp(`/w/${wid}/log$`));
    await expect(page.locator("#view-log")).toBeVisible();
    await expectLive(page);
    await expect(page.locator("#log-tables")).toContainText("Billing");
    await expect(page.locator('[data-act="log-table"]'), "no other table to log at").toHaveCount(0);
    await page.click("#acct-btn");
    await expect(page.locator(".acct-role")).toHaveText("Scribe · Billing");
    await expect(page.locator('#acct-panel [data-act="sign-out"]')).toHaveText("Leave the workshop");
    await page.keyboard.press("Escape");
  });

  await test.step("the facilitator sees them arrive, by name and table", async () => {
    await expect(billingTile.locator(".rtile-people")).toContainText("1 scribe");
    await expect(control.locator(`.rtile[data-table="${front.id}"] .rtile-people`)).toContainText("No one here yet");
    await companion.click("#people-btn");
    const entry = companion.locator("#people-panel .people-list li", { hasText: "Gus Guest" });
    await expect(entry.locator(".people-where")).toHaveText("Scribe · Billing");
  });

  const note = room.text("Refunds over 500 need a second approval");
  await test.step("the guest's note lands at their table, live", async () => {
    await logNote(page, { text: note, card: "W2" });
    await expect(billingTile.locator(".rnote", { hasText: note })).toBeVisible();
    await expect(control.locator(`.rtile[data-table="${front.id}"] .rnote`, { hasText: note })).toHaveCount(0);
    const exported = await fac.exportJson(wid);
    expect(exported.workshop.entries.find((e) => e.text === note)?.table).toBe(billing.id);
  });

  await test.step("on the Board, only their table's notes can be changed", async () => {
    await showView(page, "board");
    await expect(boardNote(page, note).locator('[data-act="edit"]')).toHaveCount(1);
    await expect(boardNote(page, frontNote)).toBeVisible();
    await expect(boardNote(page, frontNote).locator('[data-act="edit"], [data-act="star"]')).toHaveCount(0);
  });
});
