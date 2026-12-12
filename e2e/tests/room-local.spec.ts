// The control room on /dev/local: the room clock and its presets, the broadcast banner on every screen, a tile per
// table that follows the room, the export of every table, and a keyboard-only pass. Every test fails on a console
// error, an uncaught page error, a native dialog, or a request that leaves the page's own origin.
//
// The dev workshop lives in memory, so steps that change who is looking follow links inside the app instead of
// loading a page again.

import { expect, test, type Page } from "@playwright/test";

/** The dev route's test API, as far as these tests use it. */
interface DevApi {
  stackSpotlight(keys: string[]): string[];
  spotlight(): { table: string; state: { current: { key: string } | null } } | null;
  addPerson(opts?: { role?: string; name?: string; table?: string | number; view?: string }): string | null;
  removePerson(id: string): boolean;
}

const WID = "ws_dev_sample";
const FRONT = "t_dev_1";
const BILLING = "t_dev_2";

// ---------------------------------------------------------------- problems: console errors, page errors, outside requests

let problems: string[] = [];

test.beforeEach(async ({ page, baseURL }) => {
  problems = [];
  const origin = new URL(baseURL ?? "http://localhost:5173").origin;
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("dialog", (d) => {
    problems.push(`unexpected native dialog: ${d.type()}`);
    void d.dismiss();
  });
  page.on("request", (r) => {
    const url = r.url();
    if (!/^(data|blob|about):/.test(url) && new URL(url).origin !== origin) problems.push(`request: ${url}`);
  });
  page.on("requestfailed", (r) => problems.push(`failed request: ${r.url()}`));
});

test.afterEach(() => {
  expect(problems, "console errors, page errors, and requests to other origins").toEqual([]);
});

// ---------------------------------------------------------------- helpers

/** Open a fresh sample workshop in the control room, as a facilitator. */
async function openRoom(page: Page): Promise<void> {
  await page.goto("/dev/local?role=facilitator&seed=sample&fresh=1&view=room");
  await page.waitForSelector("#rc-face");
  await expect(page).toHaveURL(new RegExp(`/w/${WID}/room$`));
}

/** Follow a link inside the app, as a click on one would, so the in-memory workshop stays. */
async function goInApp(page: Page, href: string): Promise<void> {
  await page.evaluate((h) => {
    const a = document.createElement("a");
    a.href = h;
    document.body.append(a);
    a.click();
    a.remove();
  }, href);
}

/** Open the same workshop as someone else, through the dev page's form. */
async function switchTo(page: Page, role: "facilitator" | "scribe" | "participant"): Promise<void> {
  await goInApp(page, "/dev/local");
  await page.waitForSelector("#dev-form");
  await page.check(`#dev-form input[name="role"][value="${role}"]`);
  await page.check('#dev-form input[name="seed"][value="sample"]');
  await page.click('#dev-form button[type="submit"]');
}

function dev(page: Page) {
  return {
    stack: (keys: string[]) =>
      page.evaluate((k) => (window as unknown as { groundTruth: DevApi }).groundTruth.stackSpotlight(k), keys),
    hasCard: () =>
      page.evaluate(() => !!(window as unknown as { groundTruth: DevApi }).groundTruth.spotlight()?.state.current),
    addPerson: (opts: { role?: string; name?: string; table?: string | number; view?: string }) =>
      page.evaluate((o) => (window as unknown as { groundTruth: DevApi }).groundTruth.addPerson(o), opts),
    removePerson: (id: string) =>
      page.evaluate((i) => (window as unknown as { groundTruth: DevApi }).groundTruth.removePerson(i), id),
  };
}

async function download(page: Page, selector: string): Promise<{ name: string; text: string }> {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
  const stream = await dl.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return { name: dl.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
}

/** The page is no wider than the window. */
const pageWidth = (page: Page) =>
  page.evaluate(() => {
    const se = document.scrollingElement;
    return se ? se.scrollWidth - se.clientWidth : 0;
  });

const tile = (page: Page, tableId: string) => page.locator(`.rtile[data-table="${tableId}"]`);

/** The rightmost edge of what a selector matches, in CSS pixels from the page's left. */
const rightEdge = (page: Page, selector: string) =>
  page.evaluate(
    (sel) => Math.max(0, ...[...document.querySelectorAll(sel)].map((el) => el.getBoundingClientRect().right)),
    selector,
  );

/** A message with a link in it, as facilitators post for a survey: one word longer than any phone is wide. */
const SURVEY =
  "Survey: https://forms.office.com/Pages/ResponsePage.aspx?id=DQSIkWdsW0yxEjajBLZtrQAAAAAAAAAAAAMAAOV1mUBUQjBOVDZRUUtYUEhDMjBNWlZFMkk4V1RTRS4u";

// ---------------------------------------------------------------- the room clock

test("runs the room clock: presets, start, pause, a minute more, time call, end, reset, and a custom round", async ({
  page,
}) => {
  await openRoom(page);
  await expect(page).toHaveTitle("Control room · Ground Truth");
  const face = page.locator("#rc-face");
  const time = page.locator("#rc-time");

  await test.step("before the round: the standard round, ready to start", async () => {
    await expect(face).toHaveAttribute("data-state", "idle");
    await expect(time).toHaveText("25:00");
    await expect(page.locator("#rc-phase")).toHaveText("Not started");
    await expect(page.locator("#rc-round")).toHaveText("Standard round · 25 minutes · time called at minute 18");
    await expect(page.locator("#rcp-standard")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#rc-actions button")).toHaveText(["Start round"]);
    await expect(page.locator("#rc-start")).toHaveClass(/btn-accent/);
  });

  await test.step("a preset changes the round between rounds", async () => {
    await page.click("#rcp-lightning");
    await expect(page.locator("#rcp-lightning")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#rcp-lightning")).toBeFocused();
    await expect(time).toHaveText("10:00");
    await expect(page.locator("#rc-round")).toHaveText("Lightning round · 10 minutes · time called at minute 8");
    await expect(page.locator("#rc-detail")).toHaveText("Lightning round: 10 minutes, time called at minute 8.");
  });

  await test.step("start: the clock counts down, and the round's length stays put", async () => {
    await page.click("#rc-start");
    await expect(face).toHaveAttribute("data-state", "running");
    await expect(page.locator("#sr-status")).toHaveText("The round has started.");
    await expect(time).toHaveText(/^9:5\d$/);
    const before = await time.textContent();
    await expect.poll(() => time.textContent(), { timeout: 3_000 }).not.toBe(before);
    await expect(page.locator("#rc-phase")).toHaveText("Round 1");
    await expect(page.locator("#rc-detail")).toHaveText(/^Time call in 7:5\d\.$/);
    await expect(page.locator("#rc-actions button")).toHaveText([
      "Call time",
      "Pause",
      "Add a minute",
      "End round",
      "Reset",
    ]);
    await expect(page.locator("#rcp-standard")).toBeDisabled();
    await expect(page.locator("#rcp-hint")).toHaveText("You can change the round between rounds.");
    await expect(page.locator("#rc-custom")).toHaveCount(0);
  });

  await test.step("pause holds the time; resume carries on", async () => {
    await page.click("#rc-pause");
    await expect(face).toHaveAttribute("data-state", "paused");
    await expect(page.locator("#rc-phase")).toHaveText("Paused");
    const held = await time.textContent();
    await page.waitForTimeout(1_200);
    await expect(time).toHaveText(held ?? "");
    await expect(page.locator("#rc-resume")).toBeFocused();
    await page.click("#rc-resume");
    await expect(face).toHaveAttribute("data-state", "running");
  });

  await test.step("a minute more lengthens this round", async () => {
    await page.click("#rc-minute");
    await expect(page.locator("#rc-round")).toHaveText("Lightning round · 11 minutes · time called at minute 9");
    await expect(time).toHaveText(/^10:5\d$/);
  });

  await test.step("call time: a lightning round has no final lap", async () => {
    await page.click("#rc-call");
    await expect(face).toHaveAttribute("data-state", "called");
    await expect(page.locator("#rc-phase")).toHaveText("Time called");
    await expect(page.locator("#rc-detail")).toHaveText("Fewest cards wins. There is no final lap.");
    await expect(page.locator("#sr-timer")).toHaveText("Time is called. Fewest cards wins.");
    await expect(page.locator("#rc-actions button")).toHaveText(["End round", "Pause", "Add a minute", "Reset"]);
  });

  await test.step("end the round, then reset", async () => {
    await page.click("#rc-end");
    await expect(face).toHaveAttribute("data-state", "ended");
    await expect(time).toHaveText("0:00");
    await expect(page.locator("#rc-phase")).toHaveText("Time's up");
    await expect(page.locator("#sr-timer")).toHaveText("Time's up.");
    await expect(page.locator("#rc-actions button")).toHaveText(["Start round 2", "Reset"]);
    await expect(page.locator("#rcp-standard")).toBeEnabled();
    await page.click("#rc-reset");
    await expect(face).toHaveAttribute("data-state", "idle");
    await expect(time).toHaveText("10:00");
    await expect(page.locator("#rc-actions button"), "the next round is the second").toHaveText(["Start round 2"]);
  });

  await test.step("a custom round: checked, then applied", async () => {
    await page.click("#rcp-custom");
    await expect(page.locator("#rcp-custom")).toHaveAttribute("aria-checked", "true");
    await page.fill("#rc-len", "0");
    await page.click("#rc-apply");
    await expect(page.locator("#rc-custom-error")).toHaveText("Enter a round length from 1 to 180 minutes.");
    await expect(page.locator("#rc-len")).toBeFocused();
    await page.fill("#rc-len", "40");
    await page.fill("#rc-at", "45");
    await page.click("#rc-apply");
    await expect(page.locator("#rc-custom-error")).toHaveText("Call time at a minute from 0 to 40.");
    await page.fill("#rc-at", "30");
    await page.click("#rc-apply");
    await expect(page.locator("#rc-custom-error")).toHaveText("");
    await expect(page.locator("#rc-round")).toHaveText("Custom round · 40 minutes · time called at minute 30");
    await expect(time).toHaveText("40:00");
    await expect(page.locator("#sr-status")).toHaveText("Custom round: 40 minutes, time called at minute 30.");
  });

  await test.step("a final lap follows the time call in a round that has one", async () => {
    await page.click("#rc-start");
    await page.click("#rc-call");
    await expect(face).toHaveAttribute("data-state", "final-lap");
    await expect(page.locator("#rc-phase")).toHaveText("Final lap");
    await expect(page.locator("#sr-timer")).toHaveText("Time is called. Final lap.");
  });
});

// ---------------------------------------------------------------- broadcast and the clock on every screen

test("a broadcast and the room clock reach every screen: the companion and a participant's phone", async ({ page }) => {
  await openRoom(page);

  await test.step("post, replace, and take down a message", async () => {
    await expect(page.locator(".rbc-none")).toHaveText("Nothing. Screens show no message.");
    await expect(page.locator("#banner")).toBeHidden();
    await expect(page.locator("#bc-text")).toHaveAttribute("maxlength", "280");
    await expect(page.locator("#bc-left")).toHaveText("280 characters left");
    await page.click("#bc-post");
    await expect(page.locator("#bc-error")).toHaveText("Type the message first.");
    await expect(page.locator("#bc-text")).toBeFocused();
    await page.fill("#bc-text", "Back in the main room at 2:40.");
    await expect(page.locator("#bc-left")).toHaveText("250 characters left");
    await expect(page.locator("#bc-error")).toHaveText("");
    await page.click("#bc-post");
    await expect(page.locator("#banner")).toBeVisible();
    await expect(page.locator("#banner")).toContainText("Back in the main room at 2:40.");
    await expect(page.locator(".rbc-text")).toHaveText("Back in the main room at 2:40.");
    await expect(page.locator(".toast").last()).toHaveText("Posted to every screen");
    await expect(page.locator("#bc-text")).toHaveValue("");
    await expect(page.locator("#bc-post")).toHaveText("Replace the message");

    // Enter posts the new message in place of the old one.
    await page.fill("#bc-text", "Ten minutes left in this round.");
    await page.press("#bc-text", "Enter");
    await expect(page.locator(".rbc-text")).toHaveText("Ten minutes left in this round.");
    await expect(page.locator("#banner")).toContainText("Ten minutes left in this round.");

    await page.click("#bc-down");
    await expect(page.locator("#banner")).toBeHidden();
    await expect(page.locator(".rbc-none")).toBeVisible();
    await expect(page.locator(".toast").last()).toHaveText("Message taken down");
    await expect(page.locator("#bc-text")).toBeFocused();
  });

  await test.step("a message and a running round, then the companion's header shows both", async () => {
    // A survey link is one long word: the banner wraps it on every screen rather than widen the page.
    await page.fill("#bc-text", SURVEY);
    await page.click("#bc-post");
    await page.click("#rc-start");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "running");
    for (const width of [1280, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator("#banner")).toContainText(SURVEY);
      expect(await pageWidth(page), `the control room at ${width}`).toBeLessThanOrEqual(0);
      expect(await rightEdge(page, "#banner span"), `the banner at ${width}`).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.click('.room-nav a[href$="/log"]');
    await page.waitForSelector("#view-log:not([hidden])");
    await expect(page.locator("#banner")).toContainText(SURVEY);
    expect(await pageWidth(page), "the Log at 768").toBeLessThanOrEqual(0);
    expect(await rightEdge(page, "#banner span"), "the banner on the Log at 768").toBeLessThanOrEqual(768);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator("#room-clock")).toHaveAttribute("data-state", "running");
    await expect(page.locator("#room-clock-time")).toHaveText(/^24:5\d$/);
    await expect(page.locator("#room-link")).toBeVisible();
    await expect(page.locator("#room-link")).toHaveAttribute("href", `/w/${WID}/room`);
  });

  await test.step("a participant sees the same message and clock on every tab, with nothing to scroll sideways", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await switchTo(page, "participant");
    await page.waitForSelector("#pv-challenge:not([hidden])");
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/p\\?tab=challenge$`));
    for (const tab of ["challenge", "live", "board", "ask"] as const) {
      await page.click(`#pv-tab-${tab}`);
      await page.waitForSelector(`#pv-${tab}:not([hidden])`);
      await expect(page.locator("#banner")).toContainText(SURVEY);
      expect(await pageWidth(page), `the ${tab} tab`).toBeLessThanOrEqual(0);
      expect(await rightEdge(page, "#banner span"), `the banner on the ${tab} tab`).toBeLessThanOrEqual(390);
      await expect(page.locator("#pv-clock")).toHaveAttribute("data-state", "running");
      await expect(page.locator("#pv-clock-time")).toHaveText(/^24:\d\d$/);
      await expect(page.locator("#pv-clock-phase")).toHaveText("Round 1");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step("back in the control room, the round goes on where it was", async () => {
    await switchTo(page, "facilitator");
    await page.waitForSelector("#room-link:not([hidden])");
    await page.click("#room-link");
    await page.waitForSelector("#rc-face");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "running");
    await expect(page.locator(".rbc-text")).toHaveText(SURVEY);
  });
});

// ---------------------------------------------------------------- tables

test("a tile per table follows the room: people, Spotlight, notes by lens, questions, and a link to the Log", async ({
  page,
}) => {
  const gt = dev(page);
  await openRoom(page);

  await test.step("every table has a tile with this session's counts", async () => {
    await expect(page.locator(".rtile h3")).toHaveText(["Front desk", "Billing", "Care team"]);
    await expect(page.locator("#tables-sub")).toHaveText("Current state · counts for this session · 3 tables");
    const front = tile(page, FRONT);
    await expect(front.locator(".rtile-people")).toHaveText("No one here yet");
    await expect(front.locator(".rtile-sp-text")).toHaveText("Ready · Ana draws next");
    await expect(front.locator(".rtile-lenses li")).toHaveCount(3);
    await expect(front.locator(".rtile-lenses li.is-thin .rl-thin")).not.toHaveCount(0);
    await expect(front.locator(".rtile-thin-note")).toContainText("Thin: fewer than two answers in");
    await expect(front.locator(".rnote")).toHaveCount(3);
    await expect(front.locator(".rnote-conf")).toHaveText(["Confidential"]);
    await expect(front.locator(".rq")).toContainText("2 new · newest for the parking lot");
    await expect(tile(page, "t_dev_3").locator(".rnotes")).toHaveCount(0);
    await expect(tile(page, "t_dev_3")).toContainText("No notes yet this session.");
    await expect(tile(page, "t_dev_3")).toContainText("None waiting.");
    await expect(tile(page, "t_dev_3").locator(".rtile-sp-text")).toHaveText("Not started");
  });

  await test.step("people arriving and leaving show on their table's tile and in the header", async () => {
    await expect(page.locator("#people-btn")).toHaveAttribute("aria-label", "1 person here. Show who");
    const hana = await gt.addPerson({ role: "participant", name: "Hana Ito", table: FRONT, view: "participant" });
    const kim = await gt.addPerson({ role: "scribe", name: "Kim Lee", table: FRONT, view: "log" });
    await expect(tile(page, FRONT).locator(".rtile-people")).toContainText("1 scribe · 1 participant");
    await expect(tile(page, BILLING).locator(".rtile-people")).toHaveText("No one here yet");
    await expect(page.locator("#people-btn")).toHaveAttribute("aria-label", "3 people here. Show who");
    await page.click("#people-btn");
    await expect(page.locator("#people-panel")).toBeVisible();
    await expect(page.locator("#people-h")).toContainText("3 people");
    await expect(page.locator("#people-panel .people-list li")).toHaveCount(3);
    await page.keyboard.press("Escape");
    await expect(page.locator("#people-panel")).toBeHidden();
    await expect(page.locator("#people-btn")).toBeFocused();
    expect(await gt.removePerson(hana ?? "")).toBe(true);
    await expect(tile(page, FRONT).locator(".rtile-people")).toContainText("1 scribe");
    await expect(tile(page, FRONT).locator(".rtile-people")).not.toContainText("participant");
    expect(await gt.removePerson(kim ?? "")).toBe(true);
    await expect(tile(page, FRONT).locator(".rtile-people")).toHaveText("No one here yet");
  });

  await test.step("a scribe draws a Spotlight card; the tile follows the turn", async () => {
    await switchTo(page, "scribe");
    await page.click('.tabs [data-view="spotlight"]');
    await page.waitForSelector("#view-spotlight:not([hidden])");
    await gt.stack(["F2"]);
    await page.click("#sp-draw");
    await expect.poll(() => gt.hasCard()).toBe(true);
    await switchTo(page, "facilitator");
    await page.waitForSelector("#room-link:not([hidden])");
    await page.click("#room-link");
    await page.waitForSelector("#rc-face");
    const line = tile(page, FRONT).locator(".rtile-sp-text");
    await expect(line).toHaveText(/^(Read|Answer) · Ana · \d+:\d\d$/);
    const before = await line.textContent();
    await expect.poll(() => line.textContent(), { timeout: 3_000 }).not.toBe(before);
  });

  await test.step("a participant's question shows on their table's tile", async () => {
    await switchTo(page, "participant");
    await page.waitForSelector("#pv-challenge:not([hidden])");
    await page.click("#pv-tab-ask");
    await page.fill("#ask-text", "Who signs off on new referral sources?");
    await page.click("#ask-send");
    await expect(page.locator("#ask-sent")).toHaveText("Sent to Front desk. Its scribe sees it now.");
    await switchTo(page, "facilitator");
    await page.waitForSelector("#room-link:not([hidden])");
    await page.click("#room-link");
    await page.waitForSelector("#rc-face");
    await expect(tile(page, FRONT).locator(".rq")).toContainText(
      "3 new · newest to find out: “Who signs off on new referral sources?”",
    );
  });

  await test.step("Open in Log goes to that table in the companion, and the header comes back here", async () => {
    await tile(page, BILLING).locator(".rtile-open").click();
    await page.waitForSelector("#view-log:not([hidden])");
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/log$`));
    await expect(page.locator('[data-act="log-table"][aria-checked="true"]')).toHaveAttribute("data-id", BILLING);
    await page.click("#room-link");
    await page.waitForSelector("#rc-face");
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/room$`));
  });
});

// ---------------------------------------------------------------- export and widths

test("exports every table as Markdown and CSV, and fits every width from a wall screen to a phone", async ({
  page,
}) => {
  await openRoom(page);

  await test.step("Markdown and CSV, confidential notes only when asked", async () => {
    const md = await download(page, "#ex-md");
    expect(md.name).toMatch(/^ground-truth-northwind-health-\d{4}-\d\d-\d\d\.md$/);
    expect(md.text).toContain("Front desk");
    expect(md.text).toContain("Billing");
    expect(md.text).toContain("Referrals arrive by fax");
    expect(md.text).not.toContain("Two schedulers are covering a vacant role");
    await page.check("#ex-conf");
    const csv = await download(page, "#ex-csv");
    expect(csv.name).toMatch(/^ground-truth-northwind-health-\d{4}-\d\d-\d\d\.csv$/);
    expect(csv.text.startsWith("﻿"), "the CSV opens in a spreadsheet with its accents intact").toBe(true);
    expect(csv.text).toContain("Two schedulers are covering a vacant role");
    expect(csv.text).toContain("Claims are checked by hand");
  });

  for (const [width, height] of [
    [1920, 1080],
    [1440, 900],
    [1280, 800],
    [1024, 768],
    [390, 844],
  ] as const) {
    await test.step(`no sideways scrolling at ${width} by ${height}`, async () => {
      await page.setViewportSize({ width, height });
      await expect.poll(() => pageWidth(page)).toBeLessThanOrEqual(0);
      await expect(page.locator("#rc-start")).toBeInViewport();
      const offEdge = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const out: string[] = [];
        document.querySelectorAll<HTMLElement>("button, a[href], input, textarea").forEach((el) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height || el.closest("[hidden], .sr-only") || el.matches("a.skip")) return;
          if (r.left < -0.5 || r.right > vw + 0.5) out.push(`${el.id || el.textContent?.trim().slice(0, 24)}`);
          if (el.tagName === "BUTTON" && el.scrollWidth > el.clientWidth + 1) out.push(`${el.id} is cut off`);
        });
        return out;
      });
      expect(offEdge, `controls past the edge at ${width}`).toEqual([]);
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
});

// ---------------------------------------------------------------- keyboard

test("works from the keyboard alone, with a visible focus ring on every stop", async ({ page }) => {
  const noRing: string[] = [];

  const focusStop = (selector: string) =>
    page.evaluate((sel) => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return { hit: false, ring: true, name: "body" };
      const outlined = (n: Element) => {
        const s = getComputedStyle(n);
        return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2;
      };
      const label = el.closest("label");
      const ring = outlined(el) || getComputedStyle(el).boxShadow !== "none" || (!!label && outlined(label));
      const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`;
      return { hit: el.matches(sel), ring, name };
    }, selector);

  async function tabTo(selector: string, { back = false, max = 80 } = {}): Promise<void> {
    if ((await focusStop(selector)).hit) return;
    for (let i = 0; i < max; i++) {
      await page.keyboard.press(back ? "Shift+Tab" : "Tab");
      const stop = await focusStop(selector);
      if (!stop.ring) noRing.push(stop.name);
      if (stop.hit) return;
    }
    throw new Error(`Tab never reached ${selector}`);
  }

  await openRoom(page);

  await test.step("skip to the content", async () => {
    await tabTo("a.skip");
    await expect(page.locator("a.skip")).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main")).toBeFocused();
  });

  await test.step("run a round with the clock's buttons; focus stays on the controls", async () => {
    await tabTo("#rc-start");
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "running");
    await expect(page.locator("#rc-call"), "the key control takes the focus").toBeFocused();
    await tabTo("#rc-pause");
    await page.keyboard.press("Space");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "paused");
    await expect(page.locator("#rc-resume")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "running");
    await expect(page.locator("#rc-call")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "final-lap");
    await expect(page.locator("#rc-end")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "ended");
    await expect(page.locator("#rc-start")).toBeFocused();
    await tabTo("#rc-reset");
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "idle");
    await expect(page.locator("#rc-start")).toBeFocused();
  });

  await test.step("choose the round with the arrow keys, then a custom length", async () => {
    await tabTo('#rcp-group [aria-checked="true"]');
    await expect(page.locator("#rcp-standard")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#rcp-shortened")).toBeFocused();
    await expect(page.locator("#rcp-shortened")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#rc-time")).toHaveText("20:00");
    await page.keyboard.press("End");
    await expect(page.locator("#rcp-custom")).toBeFocused();
    await tabTo("#rc-len");
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("30");
    await tabTo("#rc-at");
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("24");
    await page.keyboard.press("Enter");
    await expect(page.locator("#rc-round")).toHaveText("Custom round · 30 minutes · time called at minute 24");
  });

  await test.step("post a message with Enter, then take it down", async () => {
    await tabTo("#bc-text");
    await page.keyboard.type("Back in five minutes.");
    await page.keyboard.press("Enter");
    await expect(page.locator("#banner")).toContainText("Back in five minutes.");
    await expect(page.locator("#bc-text")).toBeFocused();
    await tabTo("#bc-down");
    await page.keyboard.press("Enter");
    await expect(page.locator("#banner")).toBeHidden();
    await expect(page.locator("#bc-text")).toBeFocused();
  });

  await test.step("export with confidential notes", async () => {
    await tabTo("#ex-conf");
    await page.keyboard.press("Space");
    await expect(page.locator("#ex-conf")).toBeChecked();
    await tabTo("#ex-md");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
    expect(dl.suggestedFilename()).toMatch(/\.md$/);
  });

  await test.step("who is here, and your own account", async () => {
    await tabTo("#people-btn", { back: true });
    await page.keyboard.press("Enter");
    await expect(page.locator("#people-panel")).toBeVisible();
    await expect(page.locator("#people-panel")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#people-panel")).toBeHidden();
    await expect(page.locator("#people-btn")).toBeFocused();
    await tabTo("#acct-btn");
    await page.keyboard.press("Enter");
    await expect(page.locator("#acct-panel")).toBeVisible();
    await expect(page.locator('#acct-panel [data-act="sign-out"]')).toHaveText("Sign out");
    await page.keyboard.press("Escape");
    await expect(page.locator("#acct-panel")).toBeHidden();
    await expect(page.locator("#acct-btn")).toBeFocused();
  });

  await test.step("open a table in the Log, and come back by the header link", async () => {
    await tabTo(`.rtile[data-table="${FRONT}"] .rtile-open`);
    await page.keyboard.press("Enter");
    await page.waitForSelector("#view-log:not([hidden])");
    await tabTo("#room-link");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#rc-face");
    await expect(page).toHaveURL(new RegExp(`/w/${WID}/room$`));
  });

  expect(noRing, "every stop shows a focus ring").toEqual([]);
});
