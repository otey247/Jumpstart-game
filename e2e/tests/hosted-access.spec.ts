// What people are told, in words a screen reader gets too: the status line on a phone, the same line once the
// workshop is archived, a participant's view of an archived workshop (at the door and inside), and whose controls
// are whose on the People page.

import { expect, test } from "../support/room.ts";
import { openCompanion, openParticipant, participantTab, showView, status, STATUS } from "../support/views.ts";

const ARCHIVED = "This workshop is archived. It can be read but not changed.";
const ARCHIVED_STATUS = "Archived: read only";

test("the status line is there for a screen reader on a phone, and says when the workshop is archived", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk"]);
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: tables[0]!.id });
  const phone = await room.joined("scribe phone", scribeCode.code, "Ana Scribe", null, { phone: true });
  const desk = await room.signedIn("facilitator", facilitator);
  await openCompanion(phone.page, wid, "log");
  await openCompanion(desk.page, wid, "board");

  await test.step("on a 390 px phone the header says Live, in words a screen reader gets, beside its icon", async () => {
    await expect(status(phone.page)).toHaveText(STATUS.live);
    await expect(status(phone.page).locator("svg")).toBeVisible();
    expect(await phone.page.getByRole("banner").ariaSnapshot()).toContain(STATUS.live);
    expect(await status(phone.page).getAttribute("aria-label"), "a plain span takes no aria-label").toBeNull();
  });

  await test.step("once the facilitator archives the workshop, every view says so in place of Live", async () => {
    await fac.call("PATCH", `/api/workshops/${wid}`, { status: "archived" });
    await expect(status(desk.page)).toHaveText(ARCHIVED_STATUS);
    await expect(status(desk.page)).toHaveAttribute("data-status", "archived");
    await expect(desk.page.locator("#sr-status"), "read out once, as the lock's own sentence").toHaveText(ARCHIVED);
    await expect(status(phone.page)).toHaveText(ARCHIVED_STATUS);
    expect(await phone.page.getByRole("banner").ariaSnapshot()).toContain(ARCHIVED_STATUS);
    for (const view of ["harvest", "spotlight", "log"] as const) {
      await showView(desk.page, view);
      await expect(status(desk.page), view).toHaveText(ARCHIVED_STATUS);
    }
    await desk.page.goto(`/w/${wid}/room`);
    await expect(desk.page.locator("#rtiles")).toBeVisible();
    await expect(status(desk.page), "the control room").toHaveText(ARCHIVED_STATUS);
  });

  await test.step("reactivated, it reads Live again", async () => {
    await fac.call("PATCH", `/api/workshops/${wid}`, { status: "active" });
    await expect(status(desk.page)).toHaveText(STATUS.live);
    await expect(status(phone.page)).toHaveText(STATUS.live);
  });
});

test("a participant in an archived workshop is told so, at the door and inside, and is offered nothing it refuses", async ({
  room,
}) => {
  const { wid, tables, fac } = await room.workshop(["Front desk", "Billing"]);
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const phone = await room.joined("phone", roomCode.code, "Pat Participant", tables[0]!.id, { phone: true });
  const page = phone.page;
  const question = room.text("Who signs off the refunds?");
  await openParticipant(page, wid, "ask");
  await page.fill("#ask-text", question);
  await expect(page.getByRole("button", { name: "Send to Front desk" })).toBeEnabled();
  await expect(page.locator("#pv-change")).toBeVisible();

  await test.step("the workshop is archived while the page is open", async () => {
    await fac.call("PATCH", `/api/workshops/${wid}`, { status: "archived" });
    await expect(page.locator("#pv-archived")).toHaveText(ARCHIVED);
    await expect(page.getByRole("button", { name: /^Send/ }), "nothing to send with").toHaveCount(0);
    await expect(page.locator("#ask-text"), "what was typed stays, to copy").toHaveValue(question);
    await expect(page.locator("#ask-text")).toHaveAttribute("readonly", "");
    await expect(page.locator("#ask-text"), "still where the person was typing").toBeFocused();
    await expect(
      page.locator("#pv-tabs"),
      "text that can only be read brings up no keyboard: the tabs stay",
    ).toBeVisible();
    await expect(page.locator("#pv-change"), "a table change would change nothing").toHaveCount(0);
    for (const tab of ["challenge", "live", "board", "ask"] as const) {
      await participantTab(page, tab);
      await expect(page.locator("#pv-archived"), tab).toBeVisible();
    }
  });

  await test.step("someone who joins now reads the same sentence at the door, and inside", async () => {
    const late = await room.device("late phone", { phone: true });
    await late.page.goto("/join");
    await late.page.fill("#join-code", roomCode.code);
    await late.page.click('button[type="submit"]');
    await expect(late.page.locator(".pg-state")).toHaveText(ARCHIVED);
    await late.page.fill("#join-name", "Lee Latecomer");
    await late.page.check('input[name="join-table"][value=""]');
    await late.page.click(".join-submit");
    await expect(late.page.locator("#pv-archived")).toHaveText(ARCHIVED);
    // With no table yet they still pick where they sit: the Board and Live follow it, and nothing is written
    // to the workshop.
    await expect(late.page.locator("#pick-h")).toBeVisible();
  });
});

test("People names each person's controls, and adds a table under the words Setup uses", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk"]);
  await fac.addMember(wid, room.person("sam", "Sam Scribe"), "scribe", [tables[0]!.id]);
  await fac.addMember(wid, room.person("rosa", "Rosa Scribe"), "scribe", [tables[0]!.id]);
  const desk = await room.signedIn("facilitator", facilitator);
  const page = desk.page;
  await page.goto(`/w/${wid}/people`);
  const rows = page.locator(".mem-row");
  await expect(rows).toHaveCount(3);
  const names = (await rows.locator(".mem-name").allTextContents()).map((n) => n.trim());
  expect(new Set(names).size, "three different people").toBe(3);
  for (const name of names) {
    await expect(page.getByRole("button", { name: `Remove ${name}`, exact: true })).toHaveCount(1);
    await expect(page.getByRole("combobox", { name: `Role for ${name}`, exact: true })).toHaveCount(1);
  }
  // The only facilitator has no Save; each scribe has one, and a group of tables, of their own.
  let saves = 0;
  for (const row of await rows.all()) {
    if (!(await row.locator('button[type="submit"]').count())) continue;
    saves += 1;
    const name = ((await row.locator(".mem-name").textContent()) ?? "").trim();
    await expect(page.getByRole("button", { name: `Save changes for ${name}`, exact: true })).toHaveCount(1);
    await expect(page.getByRole("group", { name: `Tables for ${name}`, exact: true })).toHaveCount(1);
  }
  expect(saves, "both scribes").toBe(2);
  await expect(page.getByRole("button", { name: "Add table", exact: true })).toBeVisible();
  // Setup's own button for the same action reads the same.
  await openCompanion(page, wid, "setup");
  await expect(page.getByRole("button", { name: "Add table", exact: true })).toBeVisible();
});
