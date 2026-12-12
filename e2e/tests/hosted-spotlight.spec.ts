// Spotlight at a remote table. The table's scribe and a facilitator both show its Spotlight, and one of them
// drives it: the device with the lowest awareness client id writes the timer transitions that come due. The
// participant's phone and the other writer follow: the same card, and timers that turn together. Only the driver
// writes: while its scripts are paused across the end of the read timer, every screen still turns to the answer
// phase and no other device writes it; the driver writes it once it runs again, timed from when it came due. When
// the driver's page closes, the other writer takes over at once and writes the next transition on time.
//
// Checked on the wire as well as on screen: the stored Spotlight as each change reached the phone, which device
// sent each transition, and when the remaining writer heard that the driver had left.

import type { Page } from "@playwright/test";
import { expect, test, type Device } from "../support/room.ts";
import { openCompanion, openParticipant, recordShown, recordedShown, shownByAll, spreads } from "../support/views.ts";
import { spotlightHistory, updatesSent, type StoredSpotlight } from "../support/wire.ts";

const READ_S = 5;
const ANSWER_S = 10;
/** How late a transition that came due may reach the phone: the driver's tick, a write, and a broadcast. */
const ON_TIME_MS = 2_000;
/** How soon the other writer must know it drives once the driver's page has closed. */
const TAKEOVER_MS = 5_000;
/** Server time and the browsers' clocks come from one machine; frame times are when the test heard of them. */
const CLOCK_SLACK_MS = 250;

/** The face a stored card key shows: copies of an action card ("park-it#2") share one. */
const faceOf = (key: string | null): string => (key ?? "").split("#")[0]!;

/** The card on a stage: the companion's, or the participant view's. */
const stageCard = (page: Page, stage: "#sp-stage" | ".pv-stage") => page.locator(`${stage} [data-card]`);

test("only the driver writes the Spotlight, followers keep its card and timer, and the other writer takes over", async ({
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
  const sentIn = (d: Device, from: number, to: number): number[] =>
    updatesSent(d.frames, spDoc).filter((t) => t >= from && t <= to);

  await test.step("the scribe sets up the table's Spotlight: the players and short timers", async () => {
    const page = scribe.page;
    await openCompanion(page, wid, "spotlight");
    await page.fill("#sp-players", "Ana, Ben, Cy");
    await page.click('[data-act="sp-set-players"]');
    await page.click("#sp-settings > summary");
    await page.fill("#sp-read", String(READ_S));
    await page.fill("#sp-ans", String(ANSWER_S));
    await expect(page.locator("#sp-clock"), "the read time shows before the draw").toHaveText(`0:0${READ_S}`);
  });

  await openCompanion(lead.page, wid, "spotlight");
  await expect(lead.page.locator("#sp-clock"), "the facilitator has the table's settings").toHaveText(`0:0${READ_S}`);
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

  const writers = [scribe, lead];
  const views = [
    { d: scribe, shown: ["#sp-phase", "#sp-clock"] },
    { d: lead, shown: ["#sp-phase", "#sp-clock"] },
    { d: phone, shown: ["#pv-sp-phase", "#pv-sp-time"] },
  ];
  for (const v of views) await recordShown(v.d.page, "timer", v.shown);

  let card = "";
  await test.step("the scribe draws; the facilitator and the phone show the same card", async () => {
    const stage = stageCard(scribe.page, "#sp-stage");
    await scribe.page.click("#sp-draw");
    await expect(stage).not.toHaveAttribute("data-card", "back");
    card = (await stage.getAttribute("data-card")) ?? "";
    // Build on it has no timer and the same player draws again, as at the table.
    while (card === "build-on-it") {
      await scribe.page.click("#sp-draw");
      await expect(stage).not.toHaveAttribute("data-card", "build-on-it");
      card = (await stage.getAttribute("data-card")) ?? "";
    }
    await expect(stageCard(lead.page, "#sp-stage")).toHaveAttribute("data-card", card);
    await expect(stageCard(phone.page, ".pv-stage")).toHaveAttribute("data-card", card);
    await expect(phone.page.locator("#pv-sp-timer")).toHaveAttribute("data-state", "running");
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Read");
    await expect(lead.page.locator("#sp-phase")).toHaveText("Read");
  });

  let due = 0;
  let resumedAt = 0;
  await test.step("the read timer runs out while the driver is paused: every screen turns, nobody else writes", async () => {
    let drawn: StoredSpotlight | undefined;
    await expect
      .poll(() => (drawn = history().find((h) => faceOf(h.card) === card && h.phase === "read")), {
        message: "the drawn card reaches the phone's stored Spotlight",
      })
      .toBeTruthy();
    due = drawn!.endsAt;
    // Paused, the driver stays connected and present: to everyone else it still drives. A device that wrote a
    // transition because it came due, driver or not, would write this one while the driver cannot.
    const resume = await driver.pauseScripts();
    try {
      expect(due - Date.now(), "the driver paused before the read timer ran out").toBeGreaterThan(0);
      const turns = { timeout: Math.max(0, due - Date.now()) + ON_TIME_MS };
      await expect(other.page.locator("#sp-phase")).toHaveText("Answer", turns);
      await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Answer", turns);
      // The answer timer's first second gone on the other writer's screen: five of its ticks since it came due.
      await expect(other.page.locator("#sp-clock")).toHaveText(`0:${String(ANSWER_S - 1).padStart(2, "0")}`);
      expect(sentIn(other, due - CLOCK_SLACK_MS, Date.now()), "the other writer did not write it").toEqual([]);
      expect(
        history().filter((h) => faceOf(h.card) === card && h.phase === "answer"),
        "nobody wrote it",
      ).toEqual([]);
    } finally {
      resumedAt = Date.now();
      await resume();
    }
  });

  let answer: StoredSpotlight | undefined;
  await test.step("the driver runs again and writes the answer phase at once, timed from when it came due", async () => {
    await expect
      .poll(() => (answer = history().find((h) => faceOf(h.card) === card && h.phase === "answer")), {
        message: "the stored answer phase reaches the phone",
      })
      .toBeTruthy();
    expect(answer!.endsAt, "the answer timer ends where the read timer ended, plus the answer time").toBe(
      due + ANSWER_S * 1000,
    );
    expect(answer!.at - resumedAt, "written as soon as the driver ran again").toBeLessThanOrEqual(ON_TIME_MS);
    expect(sentIn(driver, resumedAt, Date.now()), "the driver wrote it").not.toEqual([]);
    expect(sentIn(other, due - CLOCK_SLACK_MS, Date.now()), "the other writer did not").toEqual([]);
    test.info().annotations.push({
      type: "answer phase written",
      description: `${answer!.at - resumedAt} ms after the driver ran again`,
    });
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Answer");
    await expect(driver.page.locator("#sp-phase")).toHaveText("Answer");
  });

  await test.step("every device's timer turns to the same second within a second of the others", async () => {
    const timed = (v: string): boolean => /^(Read|Answer)\|\d+:\d\d$/.test(v);
    // What the driver's screen showed while it was paused, it showed late: count from a second after it ran again.
    const since = resumedAt + 1_000;
    let shown: Array<Array<[number, string]>> = [];
    let common: string[] = [];
    await expect
      .poll(async () => {
        const all = await Promise.all(views.map((v) => recordedShown(v.d.page, "timer")));
        shown = all.map((r) => r.filter(([at]) => at >= since));
        common = shownByAll(shown, timed);
        return common.length;
      }, "seconds every device showed")
      .toBeGreaterThanOrEqual(3);
    const apart = spreads(shown, common);
    test.info().annotations.push({ type: "timer spread", description: `${apart.join(", ")} ms` });
    for (const s of apart) expect(s, "the timers agree within a second").toBeLessThanOrEqual(1_000);
  });

  const closedAt = Date.now();
  await test.step("the driver's page closes: the other writer hears it leave and drives", async () => {
    await driver.page.close();
    let left: { at: number; json: string } | undefined;
    await expect
      .poll(() => (left = other.heard(spDoc, driverId).find((h) => h.at >= closedAt && h.json === "null")), {
        message: "the other writer hears the driver leave",
      })
      .toBeTruthy();
    test.info().annotations.push({ type: "takeover", description: `${left!.at - closedAt} ms after the page closed` });
    expect(left!.at - closedAt).toBeLessThanOrEqual(TAKEOVER_MS);
  });

  await test.step("the answer timer runs out: the new driver writes it on time, and followers keep up", async () => {
    const ends = answer!.endsAt;
    let time: StoredSpotlight | undefined;
    await expect
      .poll(() => (time = history().find((h) => faceOf(h.card) === card && h.phase === "time")), {
        message: "the stored time phase reaches the phone",
        timeout: Math.max(0, ends - Date.now()) + ON_TIME_MS,
      })
      .toBeTruthy();
    expect(time!.at - ends, "written on time").toBeLessThanOrEqual(ON_TIME_MS);
    expect(sentIn(other, ends - CLOCK_SLACK_MS, time!.at), "the new driver wrote it").not.toEqual([]);
    test.info().annotations.push({ type: "time written", description: `${time!.at - ends} ms after due` });
    await expect(phone.page.locator("#pv-sp-timer")).toHaveAttribute("data-state", "time");
    await expect(phone.page.locator("#pv-sp-phase")).toHaveText("Time");
    await expect(other.page.locator("#sp-phase")).toHaveText("Time");
    await expect(other.page.locator("#sp-clock")).toHaveText("0:00");
  });

  await test.step("the new driver returns the card; the phone follows", async () => {
    const page = other.page;
    if ((await page.locator("#sp-settings").getAttribute("open")) === null) await page.click("#sp-settings > summary");
    await page.click('[data-act="sp-return"]');
    await expect(stageCard(page, "#sp-stage")).toHaveAttribute("data-card", "back");
    await expect(stageCard(phone.page, ".pv-stage")).toHaveCount(0);
    await expect(phone.page.locator(".pv-stage")).toContainText("No card on the stage right now.");
  });

  // Only the writers wrote the Spotlight: the phone never sent a change.
  expect(updatesSent(phone.frames, spDoc)).toEqual([]);
  for (const w of writers) expect(updatesSent(w.frames, spDoc).length, `${w.label} wrote`).toBeGreaterThan(0);
});
