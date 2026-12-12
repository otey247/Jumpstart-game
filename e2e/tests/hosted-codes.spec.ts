// Join codes at the door and after it. An expired code, a code used as many times as it allows, and a code
// revoked between looking it up and joining are refused with plain words, and no session starts. Revoking a code
// while people who joined with it are in the workshop ends their sessions at once: the server closes their
// connections, their pages say the session has ended, and they stop reconnecting. Everyone else carries on.

import type { Page } from "@playwright/test";
import { expect, test, type Device } from "../support/room.ts";
import { STATUS, boardNote, expectLive, logNote, openCompanion, openParticipant, status } from "../support/views.ts";

const COPY = {
  expired: "This code has expired. Ask the facilitator for a new one.",
  usedUp: "This code has been used as many times as it allows. Ask the facilitator for a new one.",
  revoked: "This code was turned off. Ask the facilitator for a new one.",
};

/** The realtime close that ends a session (REALTIME_CLOSE in @gt/model). */
const SESSION_ENDED = 4001;
/** The socket reconnects a second after a connection drops: a device that would reconnect does so well within this. */
const RECONNECT_WINDOW_MS = 3_000;

/** Type a code on the join page and look it up. */
async function enterCode(page: Page, code: string): Promise<void> {
  await page.fill("#join-code", code);
  await page.click('#code-form button[type="submit"]');
}

/** Whether a device has a session: GET /api/me names a principal. */
async function signedIn(d: Device): Promise<boolean> {
  const res = await d.get("/api/me");
  if (!res.ok()) return false;
  const body = (await res.json()) as { principal?: unknown };
  return !!body.principal;
}

test("expired, used-up, and revoked codes are refused at the door with plain words", async ({ room }) => {
  const { wid, client, tables, fac } = await room.workshop(["Front desk", "Billing"]);
  const front = tables[0]!;
  const expiring = await fac.createCode(wid, { kind: "room", expiresAt: new Date(Date.now() + 1_500).toISOString() });
  const capped = await fac.createCode(wid, { kind: "room", maxUses: 1 });
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  // The capped code's one use.
  await room.joined("first participant", capped.code, "Fay First", front.id);

  const newcomer = await room.device("newcomer", { phone: true });
  // The browser reports each refusal in the console as it reports any 4xx answer.
  newcomer.allow(/status of 410 \(Gone\) \(\/api\/join(\/preview)?\)$/);
  const page = newcomer.page;
  await page.goto("/join");
  await expect(page.locator("#join-code")).toBeFocused();

  await test.step("an expired code", async () => {
    await expect
      .poll(async () => (await fac.codes(wid)).find((c) => c.id === expiring.id)?.state, "the code expires")
      .toBe("expired");
    await enterCode(page, expiring.code);
    await expect(page.locator("#code-error")).toHaveText(COPY.expired);
    await expect(page.locator("#join-code")).toBeFocused();
  });

  await test.step("a code used as many times as it allows", async () => {
    await enterCode(page, capped.code);
    await expect(page.locator("#code-error")).toHaveText(COPY.usedUp);
    const c = (await fac.codes(wid)).find((x) => x.id === capped.id);
    expect(c?.uses).toBe(1);
    expect(c?.state).toBe("used_up");
  });

  await test.step("a code revoked after it was looked up, before joining", async () => {
    await enterCode(page, scribeCode.code);
    await expect(page.locator("#page-h")).toHaveText(client);
    await expect(page.locator("#main")).toContainText("You'll join as the scribe for Front desk");
    await fac.revokeCode(wid, scribeCode.id);
    await page.fill("#join-name", "Nia Newcomer");
    await page.click(".join-submit");
    await expect(page.locator("#code-error")).toHaveText(COPY.revoked);
    await expect(page.locator("#join-code")).toBeFocused();
    expect(page.url()).toMatch(/\/join$/);
  });

  expect(await signedIn(newcomer), "no session started").toBe(false);
});

test("revoking a code ends the sessions joined with it, and only those", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const otherRoomCode = await fac.createCode(wid, { kind: "room" });
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const sam = room.person("sam", "Sam Scribe");
  await fac.addMember(wid, sam, "scribe", [billing.id]);

  const lead = await room.signedIn("facilitator", facilitator);
  const samDevice = await room.signedIn("staff scribe", sam);
  const guest = await room.joined("guest scribe", scribeCode.code, "Gus Guest");
  const revokedPhone = await room.joined("participant with the revoked code", roomCode.code, "Pat Revoked", front.id, {
    phone: true,
  });
  const keptPhone = await room.joined("participant with another code", otherRoomCode.code, "Kim Kept", billing.id, {
    phone: true,
  });
  await openParticipant(revokedPhone.page, wid, "board");
  await openParticipant(keptPhone.page, wid, "board");
  await openCompanion(guest.page, wid, "log");
  await openCompanion(samDevice.page, wid, "log");
  const board = await lead.newPage();
  await openCompanion(board, wid, "board");
  const people = lead.page;
  await people.goto(`/w/${wid}/people`);

  const ended = [revokedPhone, guest];
  await test.step("the facilitator revokes the room code and the scribe code on the People page", async () => {
    for (const code of [roomCode, scribeCode]) {
      const row = people.locator(`.code-row[data-id="${code.id}"]`);
      await row.locator('[data-act="revoke"]').click();
      await people.locator("dialog.modal").getByRole("button", { name: "Revoke code" }).click();
      await expect(people.locator(`.code-row:not(.is-off)[data-id="${code.id}"]`)).toHaveCount(0);
    }
    await expect(people.locator(`.code-row:not(.is-off)[data-id="${otherRoomCode.id}"]`)).toHaveCount(1);
  });

  await test.step("the server closes their connections, and their pages say the session has ended", async () => {
    for (const d of ended) {
      await expect
        .poll(async () => (await d.closes()).some((c) => c.code === SESSION_ENDED), `${d.label}: the session ended`)
        .toBe(true);
    }
    const phone = revokedPhone.page;
    await expect(phone.locator("#page-h")).toHaveText("Your session has ended");
    await expect(phone.locator("#main")).toContainText("Ask the facilitator for a new code to join again.");
    await expect(phone.getByRole("link", { name: "Join again" })).toHaveAttribute("href", "/join");
    await expect(phone.locator(".pv-tabs")).toHaveCount(0);
    await expect(status(guest.page)).toHaveText(STATUS.guestEnded);
  });

  await test.step("everyone else carries on: staff, and the participant with another code", async () => {
    const note = room.text("Refund approvals wait on the regional manager");
    await logNote(samDevice.page, { text: note, card: "W2" });
    await expect(boardNote(board, note)).toBeVisible();
    await expect(keptPhone.page.locator(".pv-note", { hasText: note })).toBeVisible();
    for (const page of [samDevice.page, board]) await expectLive(page);
    await expect(keptPhone.page.locator("#page-h")).toHaveCount(0);
    expect(await signedIn(keptPhone)).toBe(true);
    expect(await signedIn(lead)).toBe(true);
    expect(await signedIn(samDevice)).toBe(true);
    for (const d of ended) {
      expect(await signedIn(d), `${d.label} has no session`).toBe(false);
      expect(d.received(note), `${d.label} got nothing after the end`).toBe(false);
    }
  });

  await test.step("the ended devices stop reconnecting", async () => {
    // A dropped connection is tried again after a second. Wait that long and more for a connection that must not
    // come, from the moment the server ended each session: any socket opened since then is a reconnection.
    await Promise.all(
      ended.map(async (d) => {
        const endedAt = Math.min(...(await d.closes()).filter((c) => c.code === SESSION_ENDED).map((c) => c.at));
        const left = endedAt + RECONNECT_WINDOW_MS - Date.now();
        if (left > 0) await expect(d.page.waitForEvent("websocket", { timeout: left })).rejects.toThrow(/Timeout/);
        expect(
          d.socketsOpened.filter((at) => at >= endedAt),
          `${d.label} opened no new connection`,
        ).toEqual([]);
      }),
    );
    await expect(status(guest.page)).toHaveText(STATUS.guestEnded);
  });
});
