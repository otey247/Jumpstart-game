// Confidential notes never reach participants or other tables' scribes, checked where a leak would show: every
// WebSocket frame those devices received from their first connection, what their pages show, what they keep in
// storage, and every export they can make. The same notes do reach the facilitator and the table's other scribe,
// so the checks are not vacuous. A scribe logs a new note as confidential, and moves a public note to confidential
// while rewording it.

import { expect, test, type Device } from "../support/room.ts";
import { boardNote, download, editNote, logNote, openCompanion, openParticipant, showView } from "../support/views.ts";

/** What the Harvest view exports: Markdown and CSV with confidential notes included, and the backup. */
async function harvestExports(d: Device): Promise<string[]> {
  const page = d.page;
  await showView(page, "harvest");
  await page.locator("#hv-conf").check();
  const out: string[] = [];
  for (const act of ["dl-md", "dl-csv", "dl-json"]) out.push((await download(page, `[data-act="${act}"]`)).text);
  return out;
}

test("confidential notes never reach participants or other tables' scribes", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const codeA = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const codeB = await fac.createCode(wid, { kind: "scribe", tableId: billing.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const dana = room.person("dana", "Dana Scribe");
  await fac.addMember(wid, dana, "scribe", [front.id]);

  // Every device exists, and records its frames, before its first connection.
  const facDev = await room.signedIn("facilitator", facilitator);
  const scribeA = await room.joined("scribe A", codeA.code, "Ana Scribe");
  const scribeA2 = await room.signedIn("scribe A2", dana);
  const scribeB = await room.joined("scribe B", codeB.code, "Ben Scribe");
  const phoneA = await room.joined("participant A", roomCode.code, "Pat Participant", front.id, { phone: true });
  const phoneB = await room.joined("participant B", roomCode.code, "Quinn Participant", billing.id, { phone: true });
  await openCompanion(facDev.page, wid, "board");
  await openCompanion(scribeA.page, wid, "log");
  await openCompanion(scribeA2.page, wid, "board");
  await openCompanion(scribeB.page, wid, "board");
  await openParticipant(phoneA.page, wid, "board");
  await openParticipant(phoneB.page, wid, "board");
  await phoneB.page.selectOption("#pv-board-table", "all");

  const billingNote = room.text("Billing retypes every credit note");
  const secret = room.text("The vendor in the payment dispute is Contoso");
  const shared = room.text("Supplier calls go to the help desk");
  const reworded = room.text("The help desk logs every call from Contoso");

  await test.step("a scribe logs a confidential note, and a public one everyone sees", async () => {
    await showView(scribeB.page, "log");
    await logNote(scribeB.page, { text: billingNote, card: "W2" });
    await showView(scribeB.page, "board");
    await logNote(scribeA.page, { text: secret, card: "F1", confidential: true });
    await logNote(scribeA.page, { text: shared, card: "F2" });
    await expect(
      phoneA.page.locator(".pv-note", { hasText: shared }),
      "the public note reaches participants",
    ).toBeVisible();
    await expect(phoneB.page.locator(".pv-note", { hasText: shared })).toBeVisible();
    await expect(boardNote(scribeB.page, shared), "and the other table's scribe").toBeVisible();
  });

  await test.step("the scribe moves the public note to confidential and rewords it", async () => {
    await showView(scribeA.page, "board");
    await editNote(scribeA.page, shared, { text: reworded, confidential: true });
    await expect(boardNote(facDev.page, reworded)).toBeVisible();
    await expect(boardNote(facDev.page, reworded).locator(".note-conf")).toHaveCount(1);
    for (const d of [phoneA, phoneB]) {
      await expect(d.page.locator(".pv-note", { hasText: shared }), `${d.label} no longer shows it`).toHaveCount(0);
    }
    await expect(boardNote(scribeB.page, shared)).toHaveCount(0);
  });

  await test.step("the facilitator and the table's other scribe receive both notes", async () => {
    for (const d of [facDev, scribeA2]) {
      await expect(boardNote(d.page, secret), `${d.label} shows the confidential note`).toBeVisible();
      await expect(boardNote(d.page, reworded)).toBeVisible();
      await expect(boardNote(d.page, secret).locator(".note-conf")).toHaveCount(1);
      expect(d.received(secret), `${d.label}'s socket carried it`).toBe(true);
      expect(d.received(reworded), `${d.label}'s socket carried the reworded note`).toBe(true);
    }
  });

  await test.step("no frame, page, storage, or export of a participant or another table's scribe holds them", async () => {
    const confidentialDoc = `ws:${wid}:t:${front.id}:p`;
    for (const d of [phoneA, phoneB, scribeB]) {
      // The frames are there to look in: each device received the note while it was public.
      expect(d.received(shared), `${d.label}'s socket carried the public note`).toBe(true);
      for (const text of [secret, reworded]) {
        expect(d.received(text), `${d.label}'s socket never carried "${text}"`).toBe(false);
        await expect(d.page.locator("body")).not.toContainText(text);
        expect(await d.page.content(), `${d.label}'s page`).not.toContain(text);
        expect(await d.stores(text), `${d.label}'s storage`).toBe(false);
      }
      expect(
        d.messages().some((m) => m.doc === confidentialDoc),
        `${d.label} never received anything of Front desk's confidential notes`,
      ).toBe(false);
      const body = await (await d.get(`/api/workshops/${wid}/export.json`)).text();
      for (const text of [secret, reworded]) expect(body, `${d.label}'s backup from the server`).not.toContain(text);
    }
    expect(
      await (await scribeB.get(`/api/workshops/${wid}/export.json`)).text(),
      "scribe B's backup holds what scribe B can read",
    ).toContain(billingNote);
    expect(await scribeB.stores(billingNote), "scribe B's storage holds what scribe B can read").toBe(true);
    // Participants cannot export at all; the other table's scribe exports what they can read.
    for (const d of [phoneA, phoneB]) {
      expect((await d.get(`/api/workshops/${wid}/export.json`)).status(), `${d.label} cannot export`).toBe(403);
    }
    const files = await harvestExports(scribeB);
    for (const file of files) expect(file, "scribe B's exports hold what scribe B can read").toContain(billingNote);
    for (const file of files) for (const text of [secret, reworded]) expect(file).not.toContain(text);
  });
});
