// The hosted app end to end: the production build on the real server, with development sign-in and its own
// database. A facilitator signs in, creates a workshop, opens it live, and makes a room code on People and codes;
// a second browser joins with that code as a participant at a table and lands on the participant view; the
// facilitator sees the code used, then signs out. Fails on a console error, an uncaught page error, a native
// dialog, or a request to another origin.

import { expect, test, type Page } from "@playwright/test";

const CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/;

// ---------------------------------------------------------------- problems: console errors, page errors, outside requests

let problems: string[] = [];

function watch(page: Page, origin: string, who: string): void {
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`${who} console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`${who} pageerror: ${e.message}`));
  page.on("dialog", (d) => {
    problems.push(`${who} unexpected native dialog: ${d.type()}`);
    void d.dismiss();
  });
  page.on("request", (r) => {
    const url = r.url();
    if (!/^(data|blob|about):/.test(url) && new URL(url).origin !== origin) problems.push(`${who} request: ${url}`);
  });
  page.on("requestfailed", (r) => {
    // A page that moves on cancels what it was still loading; anything else is a problem.
    if (!/ERR_ABORTED/.test(r.failure()?.errorText ?? "")) problems.push(`${who} failed request: ${r.url()}`);
  });
}

test.beforeEach(() => {
  problems = [];
});

test.afterEach(() => {
  expect(problems, "console errors, page errors, and requests to other origins").toEqual([]);
});

// ---------------------------------------------------------------- the shell

test("a facilitator opens a workshop, and a participant joins it with the room code", async ({ browser, baseURL }) => {
  const origin = new URL(baseURL ?? "http://localhost:18181").origin;
  // The database outlives a run: a fresh person and client each time.
  const run = Date.now().toString(36);
  const client = `Northwind ${run}`;
  const facilitator = await browser.newContext();
  const participant = await browser.newContext();
  try {
    const page = await facilitator.newPage();
    watch(page, origin, "facilitator");

    // Development sign-in.
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to Ground Truth");
    await page.locator("#dev-email").fill(`fran.${run}@example.com`);
    await page.locator("#dev-name").fill("Fran Facilitator");
    await page.locator("#dev-form").getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Workshops");
    await expect(page.locator(".appbar-name")).toHaveText("Fran Facilitator");

    // A new workshop opens on Setup, live.
    await page.getByRole("button", { name: "New workshop" }).click();
    await page.locator("#new-client").fill(client);
    await page.locator("#new-tables").fill("Front desk\nBilling");
    await page.getByRole("button", { name: "Create workshop" }).click();
    await expect(page).toHaveURL(/\/w\/[A-Za-z0-9_-]+\/setup$/);
    const wid = new URL(page.url()).pathname.split("/")[2] ?? "";
    await expect(page.locator("#save-status")).toHaveAttribute("data-status", "live");
    await expect(page.locator("#f-client")).toHaveValue(client);

    // People and codes: the tables from the workshop, and a room code with its QR code.
    await page.goto(`/w/${wid}/people`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(client);
    await expect(page.locator("#ppl-tables .ppl-trow")).toHaveCount(2);
    await expect(page.locator(".code-list")).toContainText("No active codes.");
    await page.getByRole("button", { name: "Create code" }).click();
    const row = page.locator(".code-row").first();
    await expect(row.locator("svg.qr")).toBeVisible();
    await expect(row.locator(".code-kind")).toHaveText("Room code");
    const code = ((await row.locator(".code-text").textContent()) ?? "").trim();
    expect(code).toMatch(CODE_RE);

    // A second browser joins with the code, as a participant at Billing.
    const guest = await participant.newPage();
    watch(guest, origin, "participant");
    await guest.goto("/join");
    await guest.getByLabel("Code").fill(code.toLowerCase());
    await guest.getByRole("button", { name: "Continue" }).click();
    await expect(guest.getByRole("heading", { level: 1 })).toHaveText(client);
    await guest.getByLabel("Your name").fill("Pat");
    await guest.getByRole("radio", { name: "Billing" }).check();
    await guest.getByRole("button", { name: "Join the workshop" }).click();
    await expect(guest).toHaveURL(new RegExp(`/w/${wid}/p$`));
    await expect(guest.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await expect(guest.getByRole("heading", { level: 1 }).first()).not.toHaveText("This page isn't available");
    // The code never stays in the participant's address.
    expect(guest.url()).not.toContain(code);

    // The facilitator sees the code used once, and the participant's join did not touch their own session.
    await page.reload();
    await expect(page.locator(".code-row .code-meta").first()).toContainText("1 use, no limit");
    await expect(page.locator(".appbar-name")).toHaveText("Fran Facilitator");

    // Signing out ends on the signed-out page, and the workshop list asks to sign in again.
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/signed-out$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("You're signed out");
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to Ground Truth");
  } finally {
    await facilitator.close();
    await participant.close();
  }
});
