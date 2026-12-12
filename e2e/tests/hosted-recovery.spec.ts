// Changes a device couldn't save are never lost without the person knowing. A guest scribe logs a note offline
// while the facilitator archives the workshop: back online, the workshop won't take it, so the scribe's device keeps
// it in a file to download, with the next step in plain words. The facilitator reactivates the workshop and merges
// the file, and the note reaches the Board. And when the facilitator revokes a guest scribe's code while they are
// offline, the Log says their session has ended and takes no more notes, and the file holds the note they logged.

import { expect, test } from "../support/room.ts";
import { STATUS, boardNote, download, logNote, openCompanion, status } from "../support/views.ts";

const NOTICE = "Some changes on this device couldn't be saved to the workshop.";
const GUEST_NEXT = "Download them and give the file to the facilitator, who can add them back to the workshop.";

interface BackupFile {
  workshop: { id: string; tables: Array<{ id: string; name: string }>; entries: Array<{ id: string; text: string }> };
}

test("a note logged offline in a workshop archived meanwhile comes back through the file the scribe downloads", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const front = tables[0]!;
  const code = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const lead = await room.signedIn("facilitator", facilitator);
  const scribe = await room.joined("scribe", code.code, "Ana Scribe");
  const fb = lead.page;
  const sp = scribe.page;
  await openCompanion(fb, wid, "board");
  await openCompanion(sp, wid, "log");
  scribe.allowOffline();

  const synced = room.text("Walk-ins wait for a free terminal");
  const offline = room.text("The dock has no scanner");
  await test.step("the scribe logs one note online and one offline, and the facilitator archives the workshop", async () => {
    await logNote(sp, { text: synced, card: "W1" });
    await expect(boardNote(fb, synced)).toBeVisible();
    await sp.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await scribe.setOffline(true);
    await scribe.dropConnection();
    await expect(status(sp)).toHaveText(STATUS.offline);
    await logNote(sp, { text: offline, card: "W2" });
    await fac.call("PATCH", `/api/workshops/${wid}`, { status: "archived" });
  });

  let file: { name: string; text: string } | null = null;
  await test.step("back online, the scribe's device keeps the note the workshop won't take, and says so", async () => {
    await scribe.setOffline(false);
    const notice = sp.locator(".recovery-notice");
    await expect(notice).toBeVisible();
    await expect(notice.locator(".recovery-title")).toHaveText(NOTICE);
    await expect(notice.locator(".recovery-next")).toHaveText(GUEST_NEXT);
    // Read out in a region of its own: the connection coming back a moment later doesn't replace it.
    await expect(sp.locator("#sr-notice")).toHaveText(`${NOTICE} ${GUEST_NEXT}`);
    await expect(sp.locator("#log-locked-h")).toHaveText("This workshop is archived");
    await expect(sp.locator("#compose-form")).toHaveCount(0);
    file = await download(sp, notice.locator('[data-act="recovery-download"]'));
    const backup = JSON.parse(file.text) as BackupFile;
    expect(
      backup.workshop.entries.map((e) => e.text),
      "exactly the note the workshop didn't take",
    ).toEqual([offline]);
    expect(backup.workshop.tables.map((t) => t.id)).toEqual([front.id]);
    expect(file.name).toMatch(/-not-saved-\d{14}\.json$/);
    const kept = (await fac.exportJson(wid)).workshop.entries.map((e) => e.text);
    expect(kept).toContain(synced);
    expect(kept).not.toContain(offline);
  });

  await test.step("the facilitator reactivates the workshop and merges the file, and the note reaches the Board", async () => {
    await fb.goto("/");
    const row = fb.locator(`.wl-row[data-id="${wid}"]`);
    await row.locator('[data-act="reactivate"]').click();
    await expect(row.locator('[data-act="archive"]')).toBeVisible();
    await openCompanion(fb, wid, "setup");
    const [chooser] = await Promise.all([fb.waitForEvent("filechooser"), fb.click('[data-act="import"]')]);
    await chooser.setFiles({ name: file!.name, mimeType: "application/json", buffer: Buffer.from(file!.text) });
    await fb.getByRole("button", { name: "Merge into this workshop" }).click();
    await expect(fb.locator("#toasts")).toContainText("Merged 1 note into");
    await fb.click('.tabs [data-view="board"]');
    await expect(boardNote(fb, offline)).toHaveCount(1);
    await expect(boardNote(fb, synced)).toHaveCount(1);
    const texts = (await fac.exportJson(wid)).workshop.entries.map((e) => e.text);
    expect(texts.filter((t) => t === offline)).toHaveLength(1);
  });
});

test("a guest scribe whose code is revoked while offline can't log any more, and the file holds their note", async ({
  room,
}) => {
  const { wid, tables, fac } = await room.workshop(["Front desk"]);
  const front = tables[0]!;
  const code = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const scribe = await room.joined("scribe", code.code, "Ana Scribe");
  const sp = scribe.page;
  await openCompanion(sp, wid, "log");
  scribe.allowOffline();

  const note = room.text("Refunds over 500 need a second approval");
  await test.step("the scribe logs a note offline, and the facilitator revokes the code", async () => {
    await sp.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await scribe.setOffline(true);
    await scribe.dropConnection();
    await expect(status(sp)).toHaveText(STATUS.offline);
    await logNote(sp, { text: note, card: "W3" });
    await fac.revokeCode(wid, code.id);
  });

  await test.step("back online, the Log says the session has ended and takes no notes", async () => {
    await scribe.setOffline(false);
    await expect(status(sp)).toHaveText(STATUS.guestEnded);
    await expect(sp.locator("#log-locked-h")).toHaveText("Your session has ended");
    await expect(sp.locator(".compose-locked .reason")).toHaveText(
      "Notes can’t be logged from this device. Ask the facilitator for a new code to join again.",
    );
    await expect(sp.locator("#compose-form")).toHaveCount(0);
    await expect(sp.locator("#f-text")).toHaveCount(0);
    // Focus was in the form the lock took away: it goes to the heading that says why, not to the page.
    await expect(sp.locator("#log-locked-h")).toBeFocused();
  });

  await test.step("the notice offers the note as a file, which holds it", async () => {
    const notice = sp.locator(".recovery-notice");
    await expect(notice.locator(".recovery-title")).toHaveText(NOTICE);
    await expect(notice.locator(".recovery-next")).toHaveText(GUEST_NEXT);
    // Both are read out: the session ending and the changes kept come at the same moment.
    await expect(sp.locator("#sr-notice")).toHaveText(`${NOTICE} ${GUEST_NEXT}`);
    await expect(sp.locator("#sr-status")).toHaveText(STATUS.guestEnded);
    const file = await download(sp, notice.locator('[data-act="recovery-download"]'));
    const backup = JSON.parse(file.text) as BackupFile;
    expect(backup.workshop.id).toBe(wid);
    expect(backup.workshop.entries.map((e) => e.text)).toEqual([note]);
    expect((await fac.exportJson(wid)).workshop.entries.map((e) => e.text)).not.toContain(note);
    // Downloading draws the notice again with focus still on Download; closing it from the keyboard moves focus to
    // the view's heading.
    await expect(notice.locator('[data-act="recovery-download"]')).toBeFocused();
    await sp.keyboard.press("Tab");
    await expect(notice.locator('[data-act="recovery-close"]')).toBeFocused();
    await sp.keyboard.press("Enter");
    await expect(notice).toBeHidden();
    await expect(sp.locator("#log-h")).toBeFocused();
  });
});
