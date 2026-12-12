// A scribe's device goes offline and loses its connection, keeps working, and comes back: every note logged and
// edited while away reaches every device once, nothing is lost or doubled, and an edit the facilitator made to the
// same note meanwhile resolves as the contract says (different fields both kept, the same field one value on every
// device). Then the scribe's page is reloaded while offline: the service worker opens the app, the notes kept on
// the device show, and a note logged there syncs when the device is back online. Last, still offline, the scribe's
// device opens every page it never opened before: the service worker keeps every page's code and styles after one
// visit.
//
// A second scribe reloads while the server is away, not the network: a restart, or the database out of reach, when
// every request is answered 503. The page opens from the service worker's shell and the device's copy all the same,
// takes a note, and syncs it once the server answers again.

import type { Page, Route } from "@playwright/test";
import { expect, test } from "../support/room.ts";
import {
  STATUS,
  boardNote,
  editNote,
  expectLive,
  logNote,
  openCompanion,
  openParticipant,
  showView,
  status,
} from "../support/views.ts";

test("edits made offline sync on reconnect without loss, and the scribe's page opens offline", async ({ room }) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const front = tables[0]!;
  const codeA = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const facDev = await room.signedIn("facilitator", facilitator);
  const scribe = await room.joined("scribe", codeA.code, "Ana Scribe");
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  await openCompanion(facDev.page, wid, "board");
  await openCompanion(scribe.page, wid, "log");
  await openParticipant(phone.page, wid, "board");
  // Loads and connections fail while the scribe's device is offline, as they do on a real device.
  scribe.allowOffline();
  const fb = facDev.page;
  const sp = scribe.page;
  // The scripts the scribe's page loads from here on, to show which pages it never opened.
  const scripts: string[] = [];
  sp.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.endsWith(".js")) scripts.push(path);
  });

  const both = room.text("Pallets wait at the dock");
  const same = room.text("Receipts are scanned at night");
  await test.step("two notes are logged while everyone is online", async () => {
    await logNote(sp, { text: both, card: "W1" });
    await logNote(sp, { text: same, card: "W2" });
    await expect(boardNote(fb, same)).toBeVisible();
  });

  const offline = [room.text("The dock has no scanner"), room.text("Night shift keys receipts by hand")];
  const bothByScribe = room.text("Pallets wait at the dock for a day");
  const sameByScribe = room.text("Receipts are scanned the next morning");
  const sameByFacilitator = room.text("Receipts are scanned by the night shift");

  await test.step("offline, without a connection, the scribe logs and edits notes", async () => {
    // The service worker has kept the app shell: going offline while it still installs would fail the install.
    await sp.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await scribe.setOffline(true);
    await scribe.dropConnection();
    await expect(status(sp)).toHaveText(STATUS.offline);
    for (const [i, text] of offline.entries()) await logNote(sp, { text, card: `W${i + 3}` });
    await showView(sp, "board");
    await editNote(sp, both, { text: bothByScribe });
    await editNote(sp, same, { text: sameByScribe });
    // Meanwhile the facilitator changes the same notes: another field of one, the same field of the other.
    await editNote(fb, both, { who: "Priya" });
    await editNote(fb, same, { text: sameByFacilitator });
    await expect(boardNote(sp, bothByScribe)).toBeVisible();
    for (const text of [...offline, bothByScribe, sameByScribe]) {
      await expect(boardNote(fb, text), "nothing arrives while the scribe is offline").toHaveCount(0);
    }
  });

  await test.step("back online, every device has every change once", async () => {
    const back = Date.now();
    await scribe.setOffline(false);
    await expectLive(sp);
    expect(
      scribe.socketsOpened.some((t) => t >= back),
      "the scribe's device connected again",
    ).toBe(true);
    for (const page of [fb, sp]) {
      for (const text of [...offline, bothByScribe]) await expect(boardNote(page, text)).toHaveCount(1);
      await expect(boardNote(page, bothByScribe), "both fields kept").toContainText("Priya");
      await expect(boardNote(page, both)).toHaveCount(0);
    }
    for (const text of [...offline, bothByScribe])
      await expect(phone.page.locator(".pv-note", { hasText: text })).toHaveCount(1);
    // The same field: one of the two edits, the same on every device.
    const entries = (await fac.exportJson(wid)).workshop.entries;
    const kept = entries.filter((e) => e.text === sameByScribe || e.text === sameByFacilitator);
    expect(kept, "the note is still one note").toHaveLength(1);
    const winner = kept[0]!.text;
    const loser = winner === sameByScribe ? sameByFacilitator : sameByScribe;
    for (const page of [fb, sp]) {
      await expect(boardNote(page, winner)).toHaveCount(1);
      await expect(boardNote(page, loser)).toHaveCount(0);
    }
    await expect(phone.page.locator(".pv-note", { hasText: winner })).toHaveCount(1);
    // The server holds each note once.
    const mine = entries.filter((e) => e.text.includes(room.tag));
    expect(new Set(mine.map((e) => e.id)).size).toBe(mine.length);
    expect(mine.map((e) => e.text).sort()).toEqual([...offline, bothByScribe, winner].sort());
    expect(entries.find((e) => e.text === bothByScribe)?.who).toBe("Priya");
  });

  const later = room.text("Receipts wait in a tray until morning");
  await test.step("reloaded while offline, the page opens from this device and takes new notes", async () => {
    await scribe.setOffline(true);
    await sp.reload();
    await expect(sp.locator("#view-board")).toBeVisible();
    await expect(status(sp)).toHaveText(STATUS.offline);
    for (const text of offline) await expect(boardNote(sp, text), "notes kept on this device").toBeVisible();
    await showView(sp, "log");
    await logNote(sp, { text: later, card: "W5" });
    await expect(boardNote(fb, later)).toHaveCount(0);
    await scribe.setOffline(false);
    await expectLive(sp);
    await expect(boardNote(fb, later)).toHaveCount(1);
    await expect(phone.page.locator(".pv-note", { hasText: later })).toHaveCount(1);
    const texts = (await fac.exportJson(wid)).workshop.entries.map((e) => e.text);
    expect(texts.filter((t) => t === later)).toHaveLength(1);
  });

  await test.step("offline, every page this device never opened opens from what the service worker keeps", async () => {
    const heading =
      (name: string) =>
      (page: Page): Promise<void> =>
        expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    const pages = [
      { path: `/w/${wid}/p`, chunk: "/assets/participant-", shows: heading("This page is for participants") },
      { path: `/w/${wid}/room`, chunk: "/assets/room-", shows: heading("This page is for facilitators") },
      { path: `/w/${wid}/people`, chunk: "/assets/people-", shows: heading("You're offline") },
      { path: "/join", chunk: "/assets/join-", shows: heading("Join a workshop") },
      { path: "/signed-out", chunk: "/assets/signed-out-", shows: heading("You're signed out") },
      {
        path: "/",
        chunk: "/assets/home-",
        // The start page sends a guest on to their workshop.
        shows: async (page: Page): Promise<void> => {
          await expect(page).toHaveURL(new RegExp(`/w/${wid}/log$`));
          await expect(page.locator("#view-log")).toBeVisible();
        },
      },
    ];
    for (const p of pages) {
      expect(
        scripts.filter((s) => s.startsWith(p.chunk)),
        `${p.path} was never opened on this device`,
      ).toEqual([]);
    }
    await scribe.setOffline(true);
    for (const p of pages) {
      await sp.goto(p.path);
      await p.shows(sp);
      expect(
        scripts.filter((s) => s.startsWith(p.chunk)),
        `${p.path} loaded its own code`,
      ).toHaveLength(1);
    }
    await scribe.setOffline(false);
  });
});

test("a scribe who reloads while the server is away works from this device, and syncs when it is back", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk"]);
  const code = await fac.createCode(wid, { kind: "scribe", tableId: tables[0]!.id });
  const facDev = await room.signedIn("facilitator", facilitator);
  const scribe = await room.joined("scribe", code.code, "Ana Scribe");
  await openCompanion(facDev.page, wid, "board");
  await openCompanion(scribe.page, wid, "log");
  const fb = facDev.page;
  const sp = scribe.page;

  const before = room.text("Forms are faxed to the clinic");
  await logNote(sp, { text: before, card: "W1" });
  await expect(boardNote(fb, before)).toBeVisible();
  await sp.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));

  // From here every request this device makes, its service worker's included, gets the answer the platform gives
  // while the server restarts and the server gives without its database. The device's network is up all along.
  const answered: string[] = [];
  const away = async (route: Route): Promise<void> => {
    const req = route.request();
    answered.push(`${req.serviceWorker() ? "worker" : "page"} ${new URL(req.url()).pathname}`);
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "unavailable", message: "The server is not ready. Try again in a moment." },
      }),
    });
  };
  scribe.allow(/status of 503/);
  await scribe.context.route("**/*", away);

  const during = room.text("The clinic calls back the next day");
  await test.step("reloaded while the server answers 503, the Log opens with the device's notes and takes one", async () => {
    await sp.reload();
    await expect(sp.locator("#view-log")).toBeVisible();
    // The service worker asked the server for the page and got 503; the page it then opened asked who is signed in.
    expect(answered).toContain(`worker /w/${wid}/log`);
    expect(answered).toContain("page /api/me");
    await expect(status(sp)).not.toHaveText(STATUS.live);
    await expect(sp.locator("#recent-list")).toContainText(before);
    await logNote(sp, { text: during, card: "W2" });
    await expect(sp.locator("#recent-list")).toContainText(during);
    await expect(boardNote(fb, during), "nothing arrives while the server is away").toHaveCount(0);
  });

  await test.step("once the server answers again, the device goes live by itself and the note arrives once", async () => {
    await scribe.context.unroute("**/*", away);
    await expectLive(sp);
    await expect(boardNote(fb, during)).toHaveCount(1);
    const texts = (await fac.exportJson(wid)).workshop.entries.map((e) => e.text);
    expect(texts.filter((t) => t === during)).toHaveLength(1);
  });
});
