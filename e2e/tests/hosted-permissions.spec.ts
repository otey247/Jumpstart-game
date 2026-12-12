// What a device may change, decided by the server and not only by the UI. A participant has no control that
// changes the workshop, and a scribe can log only at their own table. Writes their UI does not offer, sent anyway
// over the page's own realtime socket (crafted Yjs updates, as anyone could send from the browser's developer
// tools), are refused by the server: they never reach another device's socket or screen, and never reach the
// server's copy of the workshop. The same crafted write from a device that may make it does reach everyone, so a
// refusal is the server's decision and not a broken message.

import { expect, test, type Room } from "../support/room.ts";
import { tryOpenAndUpdate, tryUpdate } from "../support/force.ts";
import { boardNote, openCompanion, openParticipant, participantTab, showView } from "../support/views.ts";
import { AUTH, MSG, bannerUpdate, clientUpdate, noteUpdate } from "../support/wire.ts";

const tableDoc = (wid: string, tid: string, suffix = ""): string => `ws:${wid}:t:${tid}${suffix}`;
const newEntryId = (tag: string, n: number): string => `e_forced${n}${tag}`.slice(0, 40);

/**
 * A workshop with something on every tab a participant sees: a note at each of two tables, one of them starred,
 * and a card out on Front desk's Spotlight. Controls that change a note or a card show only where there is one.
 */
function seedBackup(room: Room) {
  const front = { id: `t0_${room.tag}`, name: "Front desk" };
  const billing = { id: `t1_${room.tag}`, name: "Billing" };
  const notes = {
    front: room.text("Front desk retypes every address"),
    billing: room.text("Billing keeps its disputes in a spreadsheet"),
  };
  const backup = {
    client: room.text("Northwind"),
    tables: [front, billing],
    entries: [
      { id: `e_front_${room.tag}`, table: front.id, text: notes.front, card: "W1", who: "Ana", starred: true },
      { id: `e_billing_${room.tag}`, table: billing.id, text: notes.billing, card: "F1", who: "Ben" },
    ],
    spotlight: {
      session: "current-state",
      table: front.id,
      order: ["W1", "W2", "W3"],
      pos: 1,
      current: { key: "W1" },
      phase: "read",
    },
  };
  return { backup, client: backup.client, notes };
}

test("a participant cannot change anything, and writes sent anyway never reach anyone", async ({ room }) => {
  const seed = seedBackup(room);
  const { client, notes } = seed;
  const { wid, tables, fac, facilitator } = await room.importedWorkshop(seed.backup);
  const front = tables[0]!;
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const facDev = await room.signedIn("facilitator", facilitator);
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  await openCompanion(facDev.page, wid, "board");
  await openParticipant(phone.page, wid, "board");
  const p = phone.page;

  await test.step("no control on any tab changes the workshop", async () => {
    const controls = p.locator('[data-act="edit"], [data-act="star"], [data-act^="sp-"], [contenteditable]');
    for (const tab of ["challenge", "live", "board", "ask"] as const) {
      await participantTab(p, tab);
      if (tab === "live") {
        await expect(p.locator("#pv-live")).toContainText("Spotlight at Front desk");
        await expect(p.locator("#pv-live .pv-stage .cardzoom")).toBeVisible();
      }
      if (tab === "board") {
        await p.selectOption("#pv-board-table", "all");
        await expect(p.locator(".pv-note", { hasText: notes.front })).toBeVisible();
        await expect(p.locator(".pv-note", { hasText: notes.billing })).toBeVisible();
      }
      await expect(controls).toHaveCount(0);
      await expect(p.locator("#compose-form, #edit-form")).toHaveCount(0);
    }
    // Ask sends a question to the table's scribe; it is the only form.
    await expect(p.locator("main form")).toHaveCount(1);
    await expect(p.locator("main form")).toHaveAttribute("id", "ask-form");
  });

  await test.step("the companion's and the control room's addresses lead back to the participant view", async () => {
    await p.goto(`/w/${wid}/log`);
    await expect(p).toHaveURL(new RegExp(`/w/${wid}/p(\\?|$)`));
    await expect(p.locator(".pv-client")).toBeVisible();
    await p.goto(`/w/${wid}/room`);
    await expect(p.getByRole("heading", { level: 1 })).toHaveText("This page is for facilitators");
    await p.getByRole("link", { name: "Go to your view" }).click();
    await expect(p.locator(".pv-client")).toBeVisible();
    await participantTab(p, "board");
  });

  const forced = {
    note: room.text("Forced note from a participant"),
    secret: room.text("Forced confidential note from a participant"),
    banner: room.text("Forced banner"),
    client: room.text("Forced client"),
  };
  const control = room.text("Control note from the facilitator");

  await test.step("writes over the participant's socket are refused", async () => {
    const note = await tryUpdate(
      phone,
      tableDoc(wid, front.id),
      noteUpdate({ id: newEntryId(room.tag, 1), table: front.id, text: forced.note }),
    );
    expect(note, "a note in the table's document").toMatchObject({ type: MSG.syncStatus, saved: false });
    const banner = await tryUpdate(phone, `ws:${wid}:live`, bannerUpdate(forced.banner));
    expect(banner, "the room banner").toMatchObject({ type: MSG.syncStatus, saved: false });
    const renamed = await tryUpdate(phone, `ws:${wid}:meta`, clientUpdate(forced.client));
    expect(renamed, "the workshop's client name").toMatchObject({ type: MSG.syncStatus, saved: false });
    const secret = await tryOpenAndUpdate(
      phone,
      wid,
      tableDoc(wid, front.id, ":p"),
      noteUpdate({ id: newEntryId(room.tag, 2), table: front.id, text: forced.secret, confidential: true }),
    );
    expect(secret, "the table's confidential document").toMatchObject({
      type: MSG.auth,
      authType: AUTH.permissionDenied,
      authText: "no-access",
    });
  });

  await test.step("the same write from the facilitator's device reaches the participant", async () => {
    const ok = await tryUpdate(
      facDev,
      tableDoc(wid, front.id),
      noteUpdate({ id: newEntryId(room.tag, 3), table: front.id, text: control }),
    );
    expect(ok).toMatchObject({ type: MSG.syncStatus, saved: true });
    await expect(p.locator(".pv-note", { hasText: control })).toBeVisible();
  });

  await test.step("nothing the participant sent reached another device or the server", async () => {
    // The control write was sent after the refused ones, on the same documents: had the server passed any of them
    // on, the facilitator's socket would have carried it first.
    await expect.poll(() => facDev.received(control) || phone.received(control)).toBe(true);
    for (const text of Object.values(forced)) {
      expect(facDev.received(text), `the facilitator's socket never carried "${text}"`).toBe(false);
    }
    const backup = await fac.exportJson(wid);
    expect(backup.workshop.client).toBe(client);
    const texts = backup.workshop.entries.map((e) => e.text);
    expect(texts).toContain(control);
    for (const text of Object.values(forced)) expect(texts).not.toContain(text);
    // A device that loads the workshop again gets the server's copy.
    await facDev.page.reload();
    await expect(facDev.page.locator("#view-board")).toBeVisible();
    await expect(boardNote(facDev.page, control)).toBeVisible();
    await expect(boardNote(facDev.page, forced.note)).toHaveCount(0);
    await expect(facDev.page.locator("#banner")).not.toContainText(forced.banner);
    await expect(facDev.page.locator("body")).not.toContainText(forced.client);
    await expect(p.locator("body")).not.toContainText(forced.note);
  });
});

test("a scribe cannot change another table, and writes sent anyway never reach anyone", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const codeA = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const codeB = await fac.createCode(wid, { kind: "scribe", tableId: billing.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const facDev = await room.signedIn("facilitator", facilitator);
  const scribeA = await room.joined("scribe A", codeA.code, "Ana Scribe");
  const scribeB = await room.joined("scribe B", codeB.code, "Ben Scribe");
  const phoneB = await room.joined("participant B", roomCode.code, "Pat Participant", billing.id, { phone: true });
  await openCompanion(facDev.page, wid, "board");
  await openCompanion(scribeA.page, wid, "log");
  await openCompanion(scribeB.page, wid, "board");
  await openParticipant(phoneB.page, wid, "board");
  const a = scribeA.page;

  const billingNote = room.text("Billing retypes every credit note");
  await test.step("the scribe's views offer only their own table", async () => {
    await expect(a.locator('[data-act="log-table"]')).toHaveCount(0);
    await expect(a.locator("#log-tables")).toContainText(front.name);
    await expect(a.locator("#log-tables")).not.toContainText(billing.name);
    // Billing's note shows on the Board without the controls that change it.
    const seed = await tryUpdate(
      facDev,
      tableDoc(wid, billing.id),
      noteUpdate({ id: newEntryId(room.tag, 1), table: billing.id, text: billingNote }),
    );
    expect(seed).toMatchObject({ type: MSG.syncStatus, saved: true });
    await showView(a, "board");
    await expect(boardNote(a, billingNote)).toBeVisible();
    await expect(boardNote(a, billingNote).locator('[data-act="edit"], [data-act="star"]')).toHaveCount(0);
    // The scribe runs their own table's Spotlight, and can only follow another table's.
    const follow = "A facilitator or this table’s scribe runs its Spotlight. You follow it live here.";
    await showView(a, "spotlight");
    await expect(a.locator("#view-spotlight")).not.toContainText(follow);
    await a.click('summary:has-text("Spotlight settings")');
    await a.click(`[data-act="sp-table"][data-id="${billing.id}"]`);
    await expect(a.locator("#view-spotlight")).toContainText(follow);
  });

  const forced = {
    note: room.text("Forced note at another table"),
    secret: room.text("Forced confidential note at another table"),
  };
  const own = room.text("Note the scribe sent at their own table");

  await test.step("writes to another table's documents are refused", async () => {
    const note = await tryUpdate(
      scribeA,
      tableDoc(wid, billing.id),
      noteUpdate({ id: newEntryId(room.tag, 2), table: billing.id, text: forced.note }),
    );
    expect(note, "Billing's public notes").toMatchObject({ type: MSG.syncStatus, saved: false });
    const secret = await tryOpenAndUpdate(
      scribeA,
      wid,
      tableDoc(wid, billing.id, ":p"),
      noteUpdate({ id: newEntryId(room.tag, 3), table: billing.id, text: forced.secret, confidential: true }),
    );
    expect(secret, "Billing's confidential notes").toMatchObject({
      type: MSG.auth,
      authType: AUTH.permissionDenied,
      authText: "no-access",
    });
  });

  await test.step("the same write at the scribe's own table reaches everyone", async () => {
    const ok = await tryUpdate(
      scribeA,
      tableDoc(wid, front.id),
      noteUpdate({ id: newEntryId(room.tag, 4), table: front.id, text: own }),
    );
    expect(ok).toMatchObject({ type: MSG.syncStatus, saved: true });
    await expect(boardNote(facDev.page, own)).toBeVisible();
    await expect(boardNote(scribeB.page, own)).toBeVisible();
  });

  await test.step("nothing sent to another table reached a device or the server", async () => {
    await participantTab(phoneB.page, "board");
    await phoneB.page.selectOption("#pv-board-table", "all");
    await expect(phoneB.page.locator(".pv-note", { hasText: own })).toBeVisible();
    for (const d of [facDev, scribeB, phoneB]) {
      expect(d.received(own), `${d.label}'s socket carried the allowed write`).toBe(true);
      for (const text of Object.values(forced)) {
        expect(d.received(text), `${d.label}'s socket never carried "${text}"`).toBe(false);
      }
    }
    await expect(boardNote(facDev.page, forced.note)).toHaveCount(0);
    await expect(boardNote(scribeB.page, forced.note)).toHaveCount(0);
    await expect(phoneB.page.locator(".pv-note", { hasText: forced.note })).toHaveCount(0);
    const texts = (await fac.exportJson(wid)).workshop.entries.map((e) => e.text);
    expect(texts).toEqual(expect.arrayContaining([billingNote, own]));
    for (const text of Object.values(forced)) expect(texts).not.toContain(text);
  });
});
