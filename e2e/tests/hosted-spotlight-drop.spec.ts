// Spotlight at a remote table when its driver's network drops. The table's scribe and a facilitator both show its
// Spotlight, and the device with the lowest awareness client id drives it. The driver's network drops and the
// other writer draws the next card: the server finds that the driver no longer answers and tells the others it
// left, so the other writer drives, turns the timer on time, and the participant's phone follows. When the network
// comes back, the driver connects again and says it is there; from then on only it writes, and every screen turns
// together.
//
// Chromium's offline mode holds a page's messages both ways, but the browser still answers the server's pings
// until a message for the page arrives; from then on it reads nothing, pings included, until it is back online. A
// real network drop stops the answers at once. Here the drawn card is the first message for the offline driver, so
// the server's bound runs from the draw.

import type { Page } from "@playwright/test";
import { expect, test, type Device } from "../support/room.ts";
import {
  STATUS,
  openCompanion,
  openParticipant,
  recordShown,
  recordedShown,
  shownByAll,
  spreads,
  status,
} from "../support/views.ts";
import { spotlightHistory, updatesSent, type StoredSpotlight } from "../support/wire.ts";

const READ_S = 15;
const ANSWER_S = 15;
/** How late a transition that came due may reach the phone: the driver's tick, a write, and a broadcast. */
const ON_TIME_MS = 2_000;
/**
 * How soon the others hear that a device left once it stopped answering: the server checks every socket every 2
 * seconds and cuts one that leaves a ping unanswered for 5 (docs/architecture.md, "Realtime").
 */
const CUT_MS = 8_000;
/** Server time and the browsers' clocks come from one machine; frame times are when the test heard of them. */
const CLOCK_SLACK_MS = 250;

/** The face a stored card key shows: copies of an action card ("park-it#2") share one. */
const faceOf = (key: string | null): string => (key ?? "").split("#")[0]!;

/** The card on a stage: the companion's, or the participant view's. */
const stageCard = (page: Page, stage: "#sp-stage" | ".pv-stage") => page.locator(`${stage} [data-card]`);

/** A timer's seconds as a clock shows them. */
const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

const timed = (v: string): boolean => /^(Read|Answer)\|\d+:\d\d$/.test(v);

test("when the driver's network drops, the other writer takes over on time; once it is back, only it drives", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const front = tables[0]!;
  const scribeCode = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const roomCode = await fac.createCode(wid, { kind: "room" });
  const scribe = await room.joined("scribe", scribeCode.code, "Ana Scribe");
  const lead = await room.signedIn("facilitator", facilitator);
  const phone = await room.joined("participant", roomCode.code, "Pat Participant", front.id, { phone: true });
  const spDoc = `ws:${wid}:t:${front.id}:sp`;
  const history = (): StoredSpotlight[] => spotlightHistory(phone.frames, spDoc);
  const phaseOf = (card: string, phase: string): StoredSpotlight | undefined =>
    history().find((h) => faceOf(h.card) === card && h.phase === phase);
  const sentIn = (d: Device, from: number, to: number): number[] =>
    updatesSent(d.frames, spDoc).filter((t) => t >= from && t <= to);

  await test.step("the scribe sets up the table's Spotlight: the players and the timers", async () => {
    const page = scribe.page;
    await openCompanion(page, wid, "spotlight");
    await page.fill("#sp-players", "Ana, Ben, Cy");
    await page.click('[data-act="sp-set-players"]');
    await page.click("#sp-settings > summary");
    await page.fill("#sp-read", String(READ_S));
    await page.fill("#sp-ans", String(ANSWER_S));
    await expect(page.locator("#sp-clock"), "the read time shows before the draw").toHaveText(clock(READ_S));
  });

  await openCompanion(lead.page, wid, "spotlight");
  await expect(lead.page.locator("#sp-clock"), "the facilitator has the table's settings").toHaveText(clock(READ_S));
  await openParticipant(phone.page, wid, "live");

  let driver = scribe;
  let other = lead;
  let driverId = 0;
  await test.step("both writers show the Spotlight, hear each other, and so agree on the driver", async () => {
    await expect.poll(() => scribe.ownClients(spDoc).length, "the scribe says it shows the Spotlight").toBe(1);
    await expect.poll(() => lead.ownClients(spDoc).length, "the facilitator says it shows it").toBe(1);
    const scribeId = scribe.ownClients(spDoc)[0]!;
    const leadId = lead.ownClients(spDoc)[0]!;
    const last = (d: Device, id: number): string => d.heard(spDoc, id).at(-1)?.json ?? "";
    await expect.poll(() => last(scribe, leadId), "the scribe hears the facilitator").toContain('"spotlight"');
    await expect.poll(() => last(lead, scribeId), "the facilitator hears the scribe").toContain('"spotlight"');
    const scribeDrives = scribeId < leadId;
    driver = scribeDrives ? scribe : lead;
    other = scribeDrives ? lead : scribe;
    driverId = scribeDrives ? scribeId : leadId;
    test.info().annotations.push({ type: "driver", description: driver.label });
  });

  const views = [
    { d: scribe, shown: ["#sp-phase", "#sp-clock"] },
    { d: lead, shown: ["#sp-phase", "#sp-clock"] },
    { d: phone, shown: ["#pv-sp-phase", "#pv-sp-time"] },
  ];
  for (const v of views) await recordShown(v.d.page, "timer", v.shown);
  /** For each second every given device showed between two moments, how far apart they showed it. */
  const apart = async (devices: readonly Device[], from: number, to: number): Promise<number[]> => {
    const all = await Promise.all(devices.map((d) => recordedShown(d.page, "timer")));
    const shown = all.map((r) => r.filter(([at]) => at >= from && at <= to));
    const common = shownByAll(shown, timed);
    expect(common.length, "seconds every device showed").toBeGreaterThanOrEqual(3);
    return spreads(shown, common);
  };

  let droppedAt = 0;
  let drawnAt = 0;
  let card = "";
  await test.step("the driver's network drops and the other writer draws; the phone shows the card at once", async () => {
    driver.allowOffline();
    droppedAt = Date.now();
    await driver.setOffline(true);
    const page = other.page;
    const stage = stageCard(page, "#sp-stage");
    await page.click("#sp-draw");
    await expect(stage).not.toHaveAttribute("data-card", "back");
    card = (await stage.getAttribute("data-card")) ?? "";
    // Build on it has no timer and the same player draws again, as at the table.
    while (card === "build-on-it") {
      await page.click("#sp-draw");
      await expect(stage).not.toHaveAttribute("data-card", "build-on-it");
      card = (await stage.getAttribute("data-card")) ?? "";
    }
    await expect
      .poll(() => (drawnAt = sentIn(other, droppedAt, Date.now())[0] ?? 0), "the other writer sends the draw")
      .toBeGreaterThan(0);
    await expect(stageCard(phone.page, ".pv-stage")).toHaveAttribute("data-card", card);
    await expect(phone.page.locator("#pv-sp-timer")).toHaveAttribute("data-state", "running");
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Read");
  });

  let due = 0;
  await test.step("the other writer hears the driver leave within the server's bound, before the read time ends", async () => {
    let drawn: StoredSpotlight | undefined;
    await expect
      .poll(() => (drawn = phaseOf(card, "read")), { message: "the drawn card reaches the phone's stored Spotlight" })
      .toBeTruthy();
    due = drawn!.endsAt;
    let left: { at: number; json: string } | undefined;
    // Checked every tenth of a second until the bound has passed; the frame's own time is what counts against it.
    await expect
      .poll(() => (left = other.heard(spDoc, driverId).find((h) => h.at >= droppedAt && h.json === "null")), {
        message: "the other writer hears the driver leave",
        intervals: [100],
        timeout: Math.max(0, drawnAt + CUT_MS + CLOCK_SLACK_MS - Date.now()) + 200,
      })
      .toBeTruthy();
    test.info().annotations.push({
      type: "takeover",
      description: `${left!.at - drawnAt} ms after the draw, ${left!.at - droppedAt} ms after the drop`,
    });
    expect(left!.at - drawnAt, "within the server's bound of the first message for the driver").toBeLessThanOrEqual(
      CUT_MS + CLOCK_SLACK_MS,
    );
    expect(left!.at, "before the read time ran out").toBeLessThan(due);
  });

  let answer: StoredSpotlight | undefined;
  await test.step("the read time runs out: the other writer writes the answer phase on time, the phone follows", async () => {
    const turns = { timeout: Math.max(0, due - Date.now()) + ON_TIME_MS };
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Answer", turns);
    await expect(other.page.locator("#sp-phase")).toHaveText("Answer", turns);
    await expect
      .poll(() => (answer = phaseOf(card, "answer")), "the stored answer phase reaches the phone")
      .toBeTruthy();
    expect(answer!.at - due, "written on time").toBeLessThanOrEqual(ON_TIME_MS);
    expect(answer!.endsAt, "the answer timer ends where the read timer ended, plus the answer time").toBe(
      due + ANSWER_S * 1000,
    );
    expect(sentIn(other, due - CLOCK_SLACK_MS, answer!.at), "the other writer wrote it").not.toEqual([]);
    test.info().annotations.push({ type: "answer written", description: `${answer!.at - due} ms after due` });
    const spread = await apart([other, phone], drawnAt + 1_000, Date.now());
    test.info().annotations.push({ type: "timer spread while away", description: `${spread.join(", ")} ms` });
    for (const s of spread) expect(s, "the phone's timer turns with the other writer's").toBeLessThanOrEqual(1_000);
  });

  let heardBack = 0;
  await test.step("the driver's network comes back: it connects again and the other writer hears it", async () => {
    const backAt = Date.now();
    await driver.setOffline(false);
    await expect(status(driver.page), "the driver is live again").toHaveText(STATUS.live);
    let back: { at: number; json: string } | undefined;
    await expect
      .poll(() => (back = other.heard(spDoc, driverId).find((h) => h.at >= backAt && h.json !== "null")), {
        message: "the other writer hears the driver again",
      })
      .toBeTruthy();
    heardBack = back!.at;
    test.info().annotations.push({ type: "heard again", description: `${heardBack - backAt} ms after it was back` });
    expect(heardBack, "before the answer time runs out").toBeLessThan(answer!.endsAt - ON_TIME_MS);
  });

  await test.step("the answer time runs out: only the returned driver writes it, on time, and every screen turns", async () => {
    const ends = answer!.endsAt;
    let time: StoredSpotlight | undefined;
    await expect
      .poll(() => (time = phaseOf(card, "time")), {
        message: "the stored time phase reaches the phone",
        timeout: Math.max(0, ends - Date.now()) + ON_TIME_MS,
      })
      .toBeTruthy();
    expect(time!.at - ends, "written on time").toBeLessThanOrEqual(ON_TIME_MS);
    expect(sentIn(driver, ends - CLOCK_SLACK_MS, time!.at), "the returned driver wrote it").not.toEqual([]);
    expect(sentIn(other, heardBack, Date.now()), "the other writer wrote nothing once it heard the driver").toEqual([]);
    test.info().annotations.push({ type: "time written", description: `${time!.at - ends} ms after due` });
    for (const d of [driver, other]) {
      await expect(d.page.locator("#sp-phase")).toHaveText("Time");
      await expect(d.page.locator("#sp-clock")).toHaveText("0:00");
    }
    await expect(phone.page.locator("#pv-sp-timer")).toHaveAttribute("data-state", "time");
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Time");
    const spread = await apart([scribe, lead, phone], heardBack + 1_000, time!.at);
    test.info().annotations.push({ type: "timer spread once back", description: `${spread.join(", ")} ms` });
    for (const s of spread) expect(s, "the timers agree within a second").toBeLessThanOrEqual(1_000);
  });

  // The phone saw each phase of the card once, in order: no transition was written twice in different ways.
  expect(
    history()
      .filter((h) => faceOf(h.card) === card)
      .map((h) => h.phase),
  ).toEqual(["read", "answer", "time"]);
  // Only the writers wrote the Spotlight: the phone never sent a change.
  expect(updatesSent(phone.frames, spDoc)).toEqual([]);
});
