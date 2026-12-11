// The control room's clock on /dev/local, pressed the way a hurried facilitator does: a double click presses a
// clock control once, never the key control that takes its place. Every test fails on a console error, an
// uncaught page error, a native dialog, or a request that leaves the page's own origin.

import { expect, test } from "@playwright/test";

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

test("a double click presses a clock control once, not the one that takes its place", async ({ page }) => {
  await page.goto("/dev/local?role=facilitator&seed=sample&fresh=1&view=room");
  await page.waitForSelector("#rc-face");
  const phase = page.locator("#rc-phase");
  const keyControl = page.locator("#rc-actions button").first();

  await page.dblclick("#rc-start");
  await expect(page.locator("#rc-face")).toHaveAttribute("data-state", "running");
  await expect(phase).toHaveText("Round 1");
  await expect(keyControl).toHaveText("Call time");

  await page.dblclick("#rc-call");
  await expect(phase).toHaveText("Final lap");
  await expect(keyControl).toHaveText("End round");

  await page.dblclick("#rc-end");
  await expect(phase).toHaveText("Time's up");
  await expect(keyControl).toHaveText("Start round 2");
});
