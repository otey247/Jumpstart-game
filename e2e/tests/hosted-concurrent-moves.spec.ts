// Two people move one note at the same moment: a scribe marks it confidential while the facilitator, whose device
// lost its connection a moment before and has not seen that, moves it to another table and rewords it there. Once the
// scribe's mark is in, no participant's screen shows the note again, not even for a moment while the facilitator's
// public copy arrives; everyone who may read it ends up with one note that holds what each of them changed. Then two
// people move and delete one note at the same moment, and it is gone everywhere.

import type { Page } from "@playwright/test";
import { expect, test, type Device } from "../support/room.ts";
import {
  STATUS,
  boardNote,
  deleteNote,
  editNote,
  expectLive,
  logNote,
  openCompanion,
  openParticipant,
  status,
} from "../support/views.ts";

/** Notes each moment a page's board shows one of these texts, from now on. */
async function watchFor(page: Page, texts: readonly string[]): Promise<() => Promise<string[]>> {
  await page.evaluate((texts) => {
    const seen: string[] = ((window as unknown as { __e2eSeen?: string[] }).__e2eSeen = []);
    const look = (): void => {
      for (const note of document.querySelectorAll(".pv-note"))
        for (const text of texts) if (note.textContent?.includes(text)) seen.push(text);
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
    look();
  }, texts);
  return () => page.evaluate(() => (window as unknown as { __e2eSeen?: string[] }).__e2eSeen ?? ["not watched"]);
}

async function goOffline(d: Device): Promise<void> {
  // The service worker has kept the app shell: going offline while it still installs would fail the install.
  await d.page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await d.setOffline(true);
  await d.dropConnection();
  await expect(status(d.page)).toHaveText(STATUS.offline);
}

test("two people who move one note at once keep both their changes and show it to nobody it was marked for", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const facDev = await room.signedIn("facilitator", facilitator);
  const scribe = await room.joined("scribe", scribeCode.code, "Ana Scribe");
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  facDev.allowOffline();
  await openCompanion(facDev.page, wid, "board");
  await openCompanion(scribe.page, wid, "log");
  await openParticipant(phone.page, wid, "board");
  await phone.page.selectOption("#pv-board-table", "all");

  const text = room.text("The night team skips the second check");
  const reworded = room.text("The night team skips the second check on Fridays");
  const doomed = room.text("Orders are keyed twice");
  await logNote(scribe.page, { text, card: "W1" });
  await logNote(scribe.page, { text: doomed, card: "W2" });
  const onPhone = (what: string) => phone.page.locator(".pv-note", { hasText: what });
  await expect(onPhone(text)).toBeVisible();
  await expect(onPhone(doomed)).toBeVisible();
  await expect(boardNote(facDev.page, doomed)).toBeVisible();
  await scribe.page.click('.tabs [data-view="board"]');

  await test.step("one marks it confidential, the other moves it elsewhere", async () => {
    await goOffline(facDev);
    await editNote(facDev.page, text, { table: billing.id, text: reworded });
    await deleteNote(facDev.page, doomed);

    await editNote(scribe.page, text, { confidential: true, who: "Night shift" });
    await editNote(scribe.page, doomed, { confidential: true });
    await expect(onPhone(text)).toHaveCount(0);
    await expect(onPhone(doomed)).toHaveCount(0);

    const seen = await watchFor(phone.page, [text, reworded, doomed]);
    await facDev.setOffline(false);
    await expectLive(facDev.page);
    for (const d of [facDev, scribe]) {
      const note = boardNote(d.page, reworded);
      await expect(note, `${d.label} shows one note`).toHaveCount(1);
      await expect(note.locator(".note-conf")).toHaveCount(1);
      await expect(note).toContainText("Night shift");
      await expect(boardNote(d.page, doomed), `${d.label} shows it deleted`).toHaveCount(0);
    }
    // The public copy did reach the phone's documents, or there would have been nothing to hide.
    await expect.poll(() => phone.received(reworded)).toBe(true);
    // Past the server's part, which takes that copy away, and past the time leftover copies are given.
    await phone.page.waitForTimeout(3_000);
    expect(await seen(), "what the participant's board showed since").toEqual([]);
  });

  await test.step("the workshop holds one note", async () => {
    const { workshop } = await fac.exportJson(wid);
    const kept = workshop.entries.filter((e) => [text, reworded, doomed].includes(e.text));
    expect(kept).toEqual([
      expect.objectContaining({ text: reworded, who: "Night shift", table: front.id, confidential: true }),
    ]);
  });
});
