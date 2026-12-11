#!/usr/bin/env node
// Browser test for the Ground Truth companion app (app/ground-truth-companion.html).
//
//   node 03-facilitate/workshop-games/ground-truth/tests/companion.test.mjs
//
// Opens the built file from file:// in Chromium (Playwright), runs a workshop end to end
// (Setup, Log, Spotlight, Board, Harvest), and checks persistence, import, accessibility
// basics, console errors, and that the page makes no network requests. Rebuilds the app
// first when it is missing or older than its sources. Exits non-zero on any failure.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GT = path.resolve(HERE, "..");
const APP = path.join(GT, "app", "ground-truth-companion.html");
const SOURCES = [
  path.join(GT, "ground-truth-cards.json"),
  path.join(GT, "generator", "templates", "companion.html"),
  path.join(GT, "generator", "render-app.mjs"),
  path.join(GT, "generator", "lib", "brand.mjs"),
  path.join(GT, "generator", "lib", "data.mjs"),
];
const HEADED = process.argv.includes("--headed");

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const id of ["playwright", process.env.PLAYWRIGHT_MODULE, "/opt/node-tools/node_modules/playwright"]) {
    if (!id) continue;
    try { return require(id); } catch { /* try the next one */ }
  }
  throw new Error("Playwright is not installed. Install it (npm i -D playwright) or set PLAYWRIGHT_MODULE to its path.");
}

async function ensureBuilt() {
  const built = fs.existsSync(APP) ? fs.statSync(APP).mtimeMs : 0;
  const newest = Math.max(...SOURCES.filter((f) => fs.existsSync(f)).map((f) => fs.statSync(f).mtimeMs));
  if (built >= newest) return false;
  const { renderApp } = await import(pathToFileURL(path.join(GT, "generator", "render-app.mjs")).href);
  renderApp();
  return true;
}

// ------------------------------------------------------------------ tiny runner
let passed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`ok ${passed} - ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    console.log(`not ok - ${name}`);
    throw err;
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ------------------------------------------------------------------ test
async function main() {
  const rebuilt = await ensureBuilt();
  if (rebuilt) console.log(`# rebuilt ${path.relative(process.cwd(), APP)}`);
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: !HEADED });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gt-companion-"));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: "en-US" });
  const page = await context.newPage();
  const problems = [];
  const requests = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  context.on("request", (r) => requests.push(r.url()));
  page.on("dialog", (d) => { problems.push(`unexpected native dialog: ${d.message()}`); d.dismiss(); });

  const url = pathToFileURL(APP).href;
  const gt = (fn, ...args) => page.evaluate(fn, ...args);
  const workshop = () => gt(() => window.groundTruth.workshop());
  const dbState = () => gt(() => window.groundTruth.state());
  const entries = async () => (await workshop()).entries;
  const last = async () => { const es = await entries(); return es[es.length - 1]; };
  const blur = () => gt(() => { if (document.activeElement) document.activeElement.blur(); });
  const go = async (key, view) => {
    await blur();
    await page.keyboard.press("g");
    await page.keyboard.press(key);
    await page.waitForSelector(`#view-${view}:not([hidden])`);
    assert.equal(await page.getAttribute(`.tabs [data-view="${view}"]`, "aria-current"), "page", `${view} tab is current`);
  };
  const download = async (selector) => {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
    const file = path.join(tmp, dl.suggestedFilename());
    await dl.saveAs(file);
    return { name: dl.suggestedFilename(), file, text: fs.readFileSync(file, "utf8") };
  };
  const pickCode = async (code) => {
    await page.fill("#card-q", code);
    await page.press("#card-q", "Enter");
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "f-text");
  };

  await page.goto(url);
  await page.waitForFunction(() => !!window.groundTruth);

  let tableA, tableB;

  await step("boots offline with one blank workshop and the shared card renderer", async () => {
    const db = await dbState();
    assert.equal(db.version, 1);
    assert.equal(db.workshops.length, 1);
    assert.equal(await gt(() => typeof window.groundTruth.version), "string");
    assert.ok(await page.$("meta[http-equiv='Content-Security-Policy']"), "CSP meta present");
    assert.deepEqual(await gt(() => window.groundTruth.measureCards()), [], "no card text overflows");
  });

  await step("Setup: client, date, session deck, Challenge card, tables and players", async () => {
    await go("s", "setup");
    await page.fill("#f-client", "Northwind Traders");
    await page.fill("#f-date", "2026-12-10");
    await page.click('[data-act="session"][data-id="use-cases"]');
    assert.equal((await workshop()).session, "use-cases");
    await page.click('[data-act="session"][data-id="current-state"]');
    await page.fill('[data-bind="front"][data-line="0"][data-blank="0"]', "the finance operations director");
    await page.fill('[data-bind="front"][data-line="1"][data-blank="0"]', "one invoice in five waits a week for a buyer");
    await page.waitForFunction(() => /one invoice in five/.test(document.querySelector("#preview-front").textContent));
    assert.ok(await page.$('#preview-front [data-kind]'), "Challenge preview uses the shared card markup");
    await page.fill('[data-bind="table-name"]', "Table A");
    await page.fill('[data-bind="table-players"]', "Priya, Sam, Jordan, Alex");
    await page.click('[data-act="add-table"]');
    const names = await page.$$('[data-bind="table-name"]');
    assert.equal(names.length, 2);
    await names[1].fill("Table B");
    await (await page.$$('[data-bind="table-players"]'))[1].fill("Morgan, Lee");
    const w = await workshop();
    assert.equal(w.client, "Northwind Traders");
    assert.equal(w.date, "2026-12-10");
    assert.equal(w.session, "current-state");
    assert.equal(w.challenge.front[0][0], "the finance operations director");
    assert.deepEqual(w.tables.map((t) => t.name), ["Table A", "Table B"]);
    assert.deepEqual(w.tables[0].players, ["Priya", "Sam", "Jordan", "Alex"]);
    [tableA, tableB] = w.tables.map((t) => t.id);
    assert.match(await page.textContent("#topbar"), /Northwind Traders/);
  });

  await step("Log: answer by typed code, Enter saves, card renders from the shared renderer", async () => {
    await go("l", "log");
    await page.keyboard.press("w");
    assert.equal(await gt(() => document.activeElement.id), "card-q", "a lens letter jumps to the card box");
    await page.keyboard.type("1");
    await page.keyboard.press("Enter");
    await page.waitForSelector('#compose-card [data-card="W1"]');
    await page.keyboard.type("An invoice fails the three-way match and lands in the exceptions queue.");
    await page.keyboard.press("Enter");
    const e = await last();
    assert.equal(e.card, "W1");
    assert.equal(e.lens, "workflow");
    assert.equal(e.type, "answer");
    assert.equal(e.outcome, "answered");
    assert.equal(e.table, tableA);
    assert.equal(e.session, "current-state");
    assert.equal(await gt(() => document.activeElement.id), "card-q", "focus returns to the card box");
    assert.equal(await page.inputValue("#f-text"), "", "form clears for the next turn");
    assert.equal(await page.locator("#recent-list .ri").count(), 1);
  });

  await step("Log: Name it (Alt+2) by lens tile and number, no text needed", async () => {
    await page.click('[data-act="pick-lens"][data-id="workflow"]');
    await page.click('[data-act="pick-card"][data-id="W2"]');
    await page.keyboard.press("Alt+Digit2");
    await page.keyboard.press("Enter");
    const e = await last();
    assert.equal(e.card, "W2");
    assert.equal(e.outcome, "name-it");
    assert.equal(e.text, "");
  });

  await step("Log: Find out outcome (Alt+3) with who would know", async () => {
    await pickCode("F4");
    await page.keyboard.type("How many exceptions come from a missing goods receipt?");
    await page.keyboard.press("Alt+Digit3");
    await page.fill("#f-ask", "Warehouse operations lead");
    await page.press("#f-ask", "Enter");
    const e = await last();
    assert.equal(e.card, "F4");
    assert.equal(e.type, "find-out");
    assert.equal(e.fromType, "answer");
    assert.equal(e.outcome, "answered");
    assert.equal(e.askWho, "Warehouse operations lead");
  });

  await step("Log: number tag (Alt+M), confidential (Alt+C), and who", async () => {
    await pickCode("F1");
    await page.keyboard.type("Last quarter-end, 300 invoices missed terms because one buyer was on leave.");
    await page.keyboard.press("Alt+KeyM");
    await page.keyboard.press("Alt+KeyC");
    await page.fill("#f-who", "Sam");
    await page.press("#f-who", "Enter");
    const e = await last();
    assert.equal(e.tag, "measured");
    assert.equal(e.confidential, true);
    assert.equal(e.who, "Sam");
    await pickCode("D2");
    await page.keyboard.type("About 1,450 exceptions a month, busiest at month-end.");
    await page.keyboard.press("Alt+KeyG");
    await page.keyboard.press("Enter");
    assert.equal((await last()).tag, "guessed");
  });

  await step("Log: action cards log as their entry types", async () => {
    const before = await entries();
    const w1 = before.find((e) => e.card === "W1");
    // Ask why -> cause linked to a pain or number
    await page.click('[data-act="pick-action"][data-id="ask-why"]');
    await page.fill("#f-text", "There is no tolerance rule, so every price difference needs a buyer.");
    await page.press("#f-text", "Enter");
    let e = await last();
    assert.equal(e.action, "ask-why");
    assert.equal(e.type, "cause");
    assert.ok(e.link, "cause is linked to the note it explains");
    assert.ok(e.lens, "cause sits in a lens zone");
    // Their side -> linked to the last answer, choose W1 explicitly
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    await page.selectOption("#f-link", w1.id);
    await page.fill("#f-text", "Our largest suppliers see late payments and put us on credit hold.");
    await page.press("#f-text", "Enter");
    e = await last();
    assert.equal(e.type, "their-side");
    assert.equal(e.link, w1.id);
    assert.equal(e.lens, "workflow");
    // Park it -> parking lot
    await page.click('[data-act="pick-action"][data-id="park-it"]');
    await page.fill("#f-text", "A supplier self-service portal for invoice status.");
    await page.press("#f-text", "Enter");
    e = await last();
    assert.equal(e.type, "parked");
    assert.equal(e.action, "park-it");
    // Switch lens -> new angle needs a lens
    await page.click('[data-act="pick-action"][data-id="switch-lens"]');
    await page.fill("#f-text", "Nobody has mentioned the goods receipt step in the warehouse.");
    await page.press("#f-text", "Enter");
    assert.match(await page.textContent("#f-error"), /lens/i, "asks for the lens first");
    await page.click('[data-act="zone"][data-id="data"]');
    await page.press("#f-text", "Enter");
    e = await last();
    assert.equal(e.type, "new-angle");
    assert.equal(e.lens, "data");
    // Build on it -> needs the numbered card played with it
    await page.click('[data-act="pick-action"][data-id="build-on-it"]');
    assert.equal(await gt(() => document.activeElement.id), "card-q");
    await pickCode("W4");
    await page.selectOption("#f-link", w1.id);
    await page.keyboard.type("Clerks keep a shared spreadsheet of who is chasing which buyer.");
    await page.keyboard.press("Enter");
    e = await last();
    assert.equal(e.card, "W4");
    assert.equal(e.action, "build-on-it");
    assert.equal(e.type, "answer");
    assert.equal(e.link, w1.id);
  });

  await step("Log: Ground truth without a card, then Undo (Ctrl+Z) and the Undo button", async () => {
    await page.fill("#card-q", "ground");
    await page.press("#card-q", "Enter");
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "f-text");
    await page.keyboard.type("About one invoice in five fails the match.");
    await page.fill("#f-how", "Monthly AP exceptions report");
    await page.press("#f-how", "Enter");
    let e = await last();
    assert.equal(e.type, "ground-truth");
    assert.equal(e.card, null);
    assert.equal(e.how, "Monthly AP exceptions report");
    const n = (await entries()).length;
    await blur();
    await page.keyboard.press("Control+z");
    assert.equal((await entries()).length, n - 1, "Ctrl+Z removes the last entry");
    assert.ok(!(await entries()).some((x) => x.id === e.id));
    // log it again, then undo with the button and redo it
    await page.fill("#card-q", "ground");
    await page.press("#card-q", "Enter");
    await page.keyboard.type("About one invoice in five fails the match.");
    await page.fill("#f-how", "Monthly AP exceptions report");
    await page.press("#f-how", "Enter");
    await page.click('[data-act="undo"]');
    assert.equal((await entries()).length, n - 1, "Undo last button removes it");
    await page.fill("#card-q", "ground");
    await page.press("#card-q", "Enter");
    await page.keyboard.type("About one invoice in five fails the match.");
    await page.fill("#f-how", "Monthly AP exceptions report");
    await page.press("#f-how", "Enter");
    e = await last();
    assert.equal(e.type, "ground-truth");
  });

  await step("Log: a second table logs separately", async () => {
    await page.click(`[data-act="log-table"][data-id="${tableB}"]`);
    await pickCode("D10");
    await page.keyboard.type("The master data team would own a tolerance table.");
    await page.keyboard.press("Enter");
    const e = await last();
    assert.equal(e.table, tableB);
    assert.equal(await page.locator("#recent-list .ri").count(), 1, "recent list follows the chosen table");
    await page.click(`[data-act="log-table"][data-id="${tableA}"]`);
  });

  await step("Spotlight: draw, rotation, timer, and every action effect", async () => {
    await go("p", "spotlight");
    await page.click('summary:has-text("Spotlight settings")');
    await page.click(`[data-act="sp-table"][data-id="${tableA}"]`);
    assert.equal((await workshop()).spotlight.table, tableA);
    await gt(() => window.groundTruth.stackSpotlight(["W5", "their-side", "W6", "park-it", "W7", "ask-why", "build-on-it", "W8", "switch-lens", "W9", "D3"]));
    const sp = async () => (await workshop()).spotlight;
    const draw = async () => {
      await page.focus("#sp-draw");
      await page.keyboard.press("Space");
      await page.waitForFunction(() => window.groundTruth.workshop().spotlight.current);
    };
    const player = () => page.textContent(".sp-player");

    // 1. W5, Priya answers; timer pauses, resumes, skips to the answer phase, adjusts
    await draw();
    let s = await sp();
    assert.equal(s.current.key, "W5");
    assert.equal(s.phase, "read");
    assert.equal((await player()).trim(), "Priya");
    assert.ok(await page.$('#sp-stage [data-card="W5"]'), "drawn card renders on the stage");
    await page.keyboard.press("Alt+KeyP");
    s = await sp();
    assert.equal(s.running, false, "Alt+P pauses while typing");
    assert.match(await page.textContent("#sp-phase"), /paused/i);
    await page.keyboard.press("Alt+KeyP");
    assert.equal((await sp()).running, true);
    await page.keyboard.press("Alt+KeyS");
    assert.equal((await sp()).phase, "answer", "Alt+S skips to the answer timer");
    const remBefore = await gt(() => window.groundTruth.workshop().spotlight.endsAt);
    await page.click('[data-act="sp-plus"]');
    assert.ok((await gt(() => window.groundTruth.workshop().spotlight.endsAt)) > remBefore + 3000, "+5 adds time");
    await page.fill("#sp-text", "Clerks work the queue oldest first.");
    await page.press("#sp-text", "Enter");
    let e = await last();
    assert.equal(e.card, "W5");
    assert.equal(e.who, "Priya");
    assert.equal(e.source, "spotlight");
    assert.equal(e.table, tableA);
    assert.equal((await sp()).turn, 1);
    const w5 = e;

    // 2. Their side (Sam) reverses play
    await draw();
    assert.equal((await player()).trim(), "Sam");
    await page.selectOption("#sp-link", w5.id);
    await page.fill("#sp-text", "Suppliers chase status by phone, about 20 calls a day.");
    await page.press("#sp-text", "Enter");
    e = await last();
    assert.equal(e.type, "their-side");
    assert.equal(e.link, w5.id);
    assert.equal(e.who, "Sam");
    s = await sp();
    assert.equal(s.dir, -1, "Their side reverses the rotation");
    assert.equal(s.turn, 0, "play goes back to Priya");

    // 3. W6, Priya: Name it sends the card back into the deck
    await draw();
    assert.equal((await player()).trim(), "Priya");
    await page.keyboard.press("Alt+Digit2");
    e = await last();
    assert.equal(e.card, "W6");
    assert.equal(e.outcome, "name-it");
    s = await sp();
    assert.ok(s.order.indexOf("W6", s.pos) >= s.pos, "W6 is back in the undrawn deck");
    assert.equal(s.turn, 3, "reversed play moves to Alex");
    // W6 went back to a random place in the deck; keep the rest of the scripted order on top.
    await gt(() => window.groundTruth.stackSpotlight(["park-it", "W7", "ask-why", "build-on-it", "W8", "switch-lens", "W9", "D3"]));

    // 4. Park it (Alex) skips the next player
    await draw();
    assert.equal((await player()).trim(), "Alex");
    await page.fill("#sp-text", "Automate the reminder emails to buyers.");
    await page.press("#sp-text", "Enter");
    e = await last();
    assert.equal(e.type, "parked");
    assert.equal(e.who, "Alex");
    assert.equal((await sp()).turn, 1, "Park it skips Jordan; Sam is next");

    // 5. W7 (Sam): Find out by typing who would know and pressing Enter there
    await draw();
    assert.equal((await player()).trim(), "Sam");
    await page.fill("#sp-text", "Which approvals are policy and which are habit?");
    await page.fill("#sp-ask", "Controller");
    await page.press("#sp-ask", "Enter");
    e = await last();
    assert.equal(e.type, "find-out");
    assert.equal(e.card, "W7");
    assert.equal(e.askWho, "Controller");
    assert.equal((await sp()).turn, 0);

    // 6. Ask why (Priya reads out, the next player, Alex, names the cause)
    await draw();
    assert.match(await player(), /Priya, then Alex/);
    assert.ok(await page.inputValue("#sp-link"), "a pain or number is preselected from the log");
    await page.fill("#sp-text", "No tolerance rule, so every difference needs a buyer.");
    await page.press("#sp-text", "Enter");
    e = await last();
    assert.equal(e.type, "cause");
    assert.equal(e.who, "Alex");
    assert.ok(e.link);
    assert.equal((await sp()).turn, 3, "Alex draws next");

    // 7. Build on it (Alex) has no timer and gives the same player another card
    await draw();
    s = await sp();
    assert.equal(s.phase, "action");
    assert.ok(await page.isHidden("#sp-clock"), "no countdown for Build on it");
    await draw();
    s = await sp();
    assert.equal(s.current.key, "W8");
    assert.equal(s.current.turn, 3, "same player");
    await page.selectOption("#sp-link", w5.id);
    await page.fill("#sp-text", "Building on W5: the oldest invoices are also the largest.");
    await page.press("#sp-text", "Enter");
    e = await last();
    assert.equal(e.card, "W8");
    assert.equal(e.action, "build-on-it");
    assert.equal(e.link, w5.id);
    assert.equal(e.who, "Alex");

    // 8. Switch lens (Jordan) chooses the lens of the next draw
    await draw();
    assert.equal((await player()).trim(), "Jordan");
    await page.fill("#sp-text", "The goods receipt step in the warehouse.");
    await page.press("#sp-text", "Enter");
    assert.match(await page.textContent("#view-spotlight"), /Choose the lens for the next draw/);
    await page.click('[data-act="sp-lens"][data-id="data"]');
    await page.click('[data-act="sp-outcome"][data-id="answered"]');
    e = await last();
    assert.equal(e.type, "new-angle");
    assert.equal(e.lens, "data");
    assert.equal((await sp()).nextLens, "data");

    // 9. The next draw comes from the chosen lens (D3 jumps ahead of W9); Undo restores the turn
    await draw();
    s = await sp();
    assert.equal(s.current.key, "D3");
    assert.equal(s.nextLens, null);
    const turnBefore = s.current.turn;
    await page.fill("#sp-text", "SAP holds the record; finance systems owns it.");
    await page.press("#sp-text", "Enter");
    const d3 = await last();
    assert.equal(d3.card, "D3");
    await blur();
    await page.keyboard.press("Control+z");
    s = await sp();
    assert.ok(!(await entries()).some((x) => x.id === d3.id), "undo removes the Spotlight answer");
    assert.equal(s.current && s.current.key, "D3", "undo puts the card back on the stage");
    assert.equal(s.current.turn, turnBefore);
    assert.equal(await page.inputValue("#sp-text"), "SAP holds the record; finance systems owns it.", "the draft comes back");
    await page.press("#sp-text", "Enter");
    assert.equal((await last()).card, "D3");

    // tally: one row per session lens, counting answers at this table
    assert.equal(await page.locator(".tally li").count(), 3);
    const tally = await page.$$eval(".tally li", (lis) => lis.map((li) => li.querySelector(".n").textContent.replace(/\s/g, "")));
    const es = (await entries()).filter((x) => x.table === tableA && x.session === "current-state" && x.type === "answer" && x.outcome === "answered");
    const expect = ["workflow", "friction", "data"].map((l) => `${es.filter((x) => x.lens === l).length}/3`);
    assert.deepEqual(tally, expect);
  });

  await step("Board: columns and counts per lens, star, edit, delete and undo, table filter", async () => {
    await go("b", "board");
    const cols = await page.$$eval(".board .col h2", (hs) => hs.map((h) => h.textContent.trim()));
    assert.deepEqual(cols, ["Workflow", "Friction", "Data & systems", "Find out", "Parking lot", "Ground truths"]);
    const es = (await entries()).filter((x) => x.session === "current-state");
    const counts = await page.$$eval(".board .col .col-n .sr-only", (ns) => ns.map((n) => n.textContent));
    const answers = (l) => es.filter((x) => x.lens === l && x.type === "answer" && x.outcome === "answered").length;
    const plural = (n, one) => `${n} ${n === 1 ? one : one + "s"}`;
    assert.equal(counts[0], plural(answers("workflow"), "answer"));
    assert.equal(counts[1], plural(answers("friction"), "answer"));
    assert.equal(counts[2], plural(answers("data"), "answer"));
    assert.equal(counts[3], plural(es.filter((x) => x.type === "find-out").length, "note"));
    assert.equal(counts[4], plural(es.filter((x) => x.type === "parked").length, "note"));
    assert.match(counts[5], /^1 note$/);
    // causes and their-side notes nest under the answer they explain
    const w1 = es.find((x) => x.card === "W1");
    assert.ok(await page.$(`.note[data-id="${w1.id}"] .note-kids .note`), "linked notes nest under W1");
    // anchors
    assert.equal(await page.locator(".anchors .anchor").count(), 5);
    assert.ok(await page.$(".anchor.is-done"), "W1 anchor is ticked");
    // star
    await page.click(`.board [data-act="star"][data-id="${w1.id}"]`);
    assert.equal((await entries()).find((x) => x.id === w1.id).starred, true);
    // edit in the drawer
    await page.click(`.board [data-act="edit"][data-id="${w1.id}"]`);
    await page.waitForSelector("#drawer[open]");
    await page.fill("#ed-text", "An invoice fails the three-way match in SAP and lands in the exceptions queue.");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    assert.match((await entries()).find((x) => x.id === w1.id).text, /in SAP/);
    // delete, then undo
    const victim = es.find((x) => x.type === "parked");
    const n = (await entries()).length;
    await page.click(`.board [data-act="edit"][data-id="${victim.id}"]`);
    await page.waitForSelector("#drawer[open]");
    await page.click('#drawer [data-act="delete-entry"]');
    assert.equal((await entries()).length, n - 1);
    await blur();
    await page.keyboard.press("Control+z");
    assert.equal((await entries()).length, n, "undo restores the deleted note");
    // filter by table
    await page.selectOption("#bf-table", tableB);
    const ids = await page.$$eval(".board .note", (ns) => ns.map((x) => x.dataset.id));
    const all = await entries();
    assert.ok(ids.length >= 1);
    assert.ok(ids.every((id) => all.find((x) => x.id === id).table === tableB), "only Table B notes show");
    await page.selectOption("#bf-table", "all");
  });

  let backup;
  await step("Harvest: Markdown, CSV, and JSON exports; confidential notes stay out unless included", async () => {
    await go("h", "harvest");
    const findOut = (await entries()).find((x) => x.type === "find-out" && x.card === "F4");
    await page.fill(`[data-bind="reg-owner"][data-id="${findOut.id}"]`, "Priya");
    await page.selectOption(`[data-bind="reg-group"][data-id="${findOut.id}"]`, "tonight");
    await page.fill(`[data-bind="reg-due"][data-id="${findOut.id}"]`, "Day 2 opening");
    await page.fill(`[data-bind="reg-how"][data-id="${findOut.id}"]`, "Goods receipt report for last month");
    await page.fill(`[data-bind="reg-result"][data-id="${findOut.id}"]`, "About 30 percent");
    const fo = (await entries()).find((x) => x.id === findOut.id);
    assert.equal(fo.owner, "Priya");
    assert.equal(fo.group, "tonight");
    assert.equal(fo.due, "Day 2 opening");
    assert.equal(fo.how, "Goods receipt report for last month");
    assert.equal(fo.result, "About 30 percent");

    const md = await download('[data-act="dl-md"]');
    assert.match(md.name, /\.md$/);
    const t = md.text;
    for (const needle of [
      "# Ground Truth harvest: Northwind Traders",
      "## Our challenge",
      "In **the finance operations director**",
      "## Workflow (W1 to W10)",
      "**Feeds:**",
      "**How to use:**",
      "### Best answers (starred)",
      "**W1** An invoice fails the three-way match in SAP",
      "## Friction (F1 to F10)",
      "## Data & systems (D1 to D10)",
      "## Find out",
      "| Card | Question | Who would know | Owner in the room | Group | How we’ll check | Due | Result |",
      "| Warehouse operations lead | Priya | Tonight | Goods receipt report for last month | Day 2 opening | About 30 percent |",
      "## Parking lot",
      "## Ground truths",
      "Monthly AP exceptions report",
      "## Anchor cards",
      "- [x] **W1**",
    ]) assert.ok(t.includes(needle), `Markdown includes: ${needle}`);
    assert.ok(!t.includes("300 invoices missed terms"), "confidential note is left out");
    assert.match(t, /1 confidential note left out/);
    assert.match(t, /Name it: back to hand|Name it/);
    assert.ok(!/\b(IU|Innovation Unit|wallet|tier|Pod capacity)\b/i.test(t), "no internal vocabulary");
    assert.ok(!/\bcolou?r\b/i.test(t), "says lens, not color");

    assert.equal(t, await gt(() => window.groundTruth.exportMarkdown()), "download matches the page function");

    await page.check("#hv-conf");
    const md2 = await download('[data-act="dl-md"]');
    assert.ok(md2.text.includes("300 invoices missed terms"), "included when opted in");
    assert.ok(md2.text.includes("(measured; confidential; Sam, Table A)"), "and marked confidential, with the number tag and who said it");
    assert.ok(!md2.text.includes("\u2014"), "no em dashes in the export");

    const csv = await download('[data-act="dl-csv"]');
    assert.match(csv.name, /\.csv$/);
    const rows = parseCsv(csv.text.replace(/^﻿/, "")).filter((r) => r.length > 1);
    const header = rows[0];
    for (const col of ["Card", "Lens", "Type", "Outcome", "Text", "Who", "Table"]) assert.ok(header.some((h) => h.toLowerCase().includes(col.toLowerCase())), `CSV has a ${col} column`);
    assert.equal(rows.length - 1, (await entries()).length, "one CSV row per entry (confidential included)");
    assert.ok(rows.every((r) => r.length === header.length), "every CSV row has every column");
    await page.uncheck("#hv-conf");
    const csvPublic = parseCsv((await gt(() => window.groundTruth.exportCsv())).replace(/^﻿/, "")).filter((r) => r.length > 1);
    assert.equal(csvPublic.length - 1, (await entries()).filter((x) => !x.confidential).length, "CSV leaves confidential notes out by default");

    const json = await download('[data-act="dl-json"]');
    backup = json;
    const data = JSON.parse(json.text);
    assert.equal(data.format, "ground-truth-companion");
    assert.equal(data.version, 1);
    assert.equal(data.workshop.client, "Northwind Traders");
    assert.equal(data.workshop.entries.length, (await entries()).length, "backup keeps every note, confidential included");
    assert.ok(await page.$("#harvest-doc h1"), "preview renders");
  });

  await step("Persistence: reload keeps the workshop, notes, and view", async () => {
    const before = await workshop();
    await page.reload();
    await page.waitForFunction(() => !!window.groundTruth);
    const after = await workshop();
    assert.equal(after.client, "Northwind Traders");
    assert.equal(after.entries.length, before.entries.length);
    assert.deepEqual(after.entries.map((e) => e.id), before.entries.map((e) => e.id));
    assert.equal(await page.getAttribute('.tabs [data-view="harvest"]', "aria-current"), "page", "returns to the last view");
    const raw = await gt(() => Object.keys(localStorage));
    assert.deepEqual(raw, ["ground-truth-companion:v1"], "one versioned storage key");
  });

  await step("Import: a backup comes back as a new workshop; a bad file is refused", async () => {
    const count = (await dbState()).workshops.length;
    await page.setInputFiles("#import-file", backup.file);
    await page.waitForSelector("#modal[open]");
    await page.click('#modal [data-choice="new"]');
    await page.waitForSelector("#modal[open]", { state: "detached" });
    const db = await dbState();
    assert.equal(db.workshops.length, count + 1);
    const active = db.workshops.find((w) => w.id === db.activeId);
    assert.equal(active.client, "Northwind Traders");
    assert.equal(active.entries.length, JSON.parse(backup.text).workshop.entries.length);
    const bad = path.join(tmp, "not-a-backup.json");
    fs.writeFileSync(bad, "{ nope");
    await page.setInputFiles("#import-file", bad);
    await page.waitForSelector(".toast");
    assert.match(await page.textContent("#toasts"), /isn.t valid JSON/);
    assert.equal((await dbState()).workshops.length, count + 1, "nothing imported");
  });

  await step("Workshops: switch, duplicate setup without notes, delete with confirmation", async () => {
    await go("s", "setup");
    const n = (await dbState()).workshops.length;
    await page.click('[data-act="dup-ws"]');
    let w = await workshop();
    assert.equal(w.client, "Northwind Traders (copy)");
    assert.equal(w.entries.length, 0);
    assert.equal(w.tables.length, 2);
    assert.equal((await dbState()).workshops.length, n + 1);
    await page.click('[data-act="del-ws"]');
    await page.waitForSelector("#modal[open]");
    await page.click('#modal [data-choice="ok"]');
    assert.equal((await dbState()).workshops.length, n);
    const other = (await dbState()).workshops[1];
    await page.click("#ws-btn");
    await page.click(`#ws-menu [data-act="switch-ws"][data-id="${other.id}"]`);
    assert.equal((await dbState()).activeId, other.id);
  });

  // ---------------------------------------------------------------- regressions (verifier pass)
  let reg = {};
  await step("Regression: a confidential note is never quoted through a link (Markdown, CSV, Spotlight screen)", async () => {
    await go("s", "setup");
    await page.click('.ws-list [data-act="new-ws"]');
    await page.fill("#f-client", "Regression Co");
    await page.fill('[data-bind="table-players"]', "Ana, Ben, Cy, Di");
    await go("l", "log");
    await pickCode("F1");
    await page.keyboard.type("SECRET-F1 the vendor in the payment dispute.");
    await page.keyboard.press("Alt+KeyC");
    await page.keyboard.press("Enter");
    reg.f1 = await last();
    assert.equal(reg.f1.confidential, true);
    await pickCode("W1");
    await page.keyboard.type("Requests arrive by fax.");
    await page.keyboard.press("Enter");
    await pickCode("F2");
    await page.keyboard.type("Clerks retype every request.");
    await page.keyboard.press("Enter");
    reg.f2 = await last();
    await pickCode("W3");
    await page.keyboard.type("Monday mornings are the deadline.");
    await page.keyboard.press("Enter");
    // The newest Friction answer is confidential, so it must not become the default link
    await pickCode("F3");
    await page.keyboard.type("SECRET-F3 the CFO blocks the budget.");
    await page.keyboard.press("Alt+KeyC");
    await page.keyboard.press("Enter");
    reg.f3 = await last();
    assert.equal(reg.f3.confidential, true);
    // Ask why defaults to the newest pain, not the newest answer and never the confidential note
    await page.click('[data-act="pick-action"][data-id="ask-why"]');
    assert.equal(await page.inputValue("#f-link"), reg.f2.id, "Ask why preselects the newest non-confidential Friction answer");
    await page.fill("#f-text", "Nobody owns the intake form.");
    await page.press("#f-text", "Enter");
    assert.equal((await last()).link, reg.f2.id);
    // Their side linked to the confidential note on purpose
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    assert.notEqual(await page.inputValue("#f-link"), reg.f1.id, "a confidential note is never the default link");
    await page.selectOption("#f-link", reg.f1.id);
    await page.fill("#f-text", "Suppliers wait for payment and call the help desk.");
    await page.press("#f-text", "Enter");
    assert.equal((await last()).link, reg.f1.id);
    const md = await gt(() => window.groundTruth.exportMarkdown());
    assert.ok(!md.includes("SECRET-F1") && !md.includes("SECRET-F3"), "Markdown does not quote a confidential note through a link");
    assert.ok(md.includes("responds to F1, a confidential note"), "Markdown names the link by code only");
    const csv = await gt(() => window.groundTruth.exportCsv());
    assert.ok(!csv.includes("SECRET-F1"), "CSV does not quote the confidential note in Responds to");
    assert.ok((await gt(() => window.groundTruth.exportMarkdown({ conf: true }))).includes("SECRET-F1"), "included when opted in");
    assert.ok((await gt(() => window.groundTruth.exportCsv({ conf: true }))).includes("SECRET-F1"), "CSV includes it when opted in");
    // Spotlight runs on a shared screen: the link list names the note without its text
    await go("p", "spotlight");
    await gt(() => window.groundTruth.stackSpotlight(["their-side", "park-it", "W2"]));
    await page.focus("#sp-draw");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => window.groundTruth.workshop().spotlight.current);
    const opts = await page.$$eval("#sp-link option", (os) => os.map((o) => o.textContent));
    assert.ok(opts.includes("F1: confidential note") && opts.includes("F3: confidential note"), "confidential options are labeled, not quoted");
    assert.ok(!opts.some((o) => o.includes("SECRET")), "no confidential text in the Spotlight link list");
    assert.ok(![reg.f1.id, reg.f3.id].includes(await page.inputValue("#sp-link")), "a confidential note is never the Spotlight default link");
  });

  await step("Regression: Spotlight names who really plays next, tags numbers, and +5 after Time adds time", async () => {
    const sp = async () => (await workshop()).spotlight;
    const draw = async () => {
      await page.focus("#sp-draw");
      await page.keyboard.press("Space");
      await page.waitForFunction(() => window.groundTruth.workshop().spotlight.current);
    };
    // Their side (Ana): after the move, play reverses, so Di is next, not Ben
    assert.equal((await page.textContent(".sp-player")).trim(), "Ana");
    assert.match(await page.textContent(".sp-next"), /Then Di/);
    await page.fill("#sp-text", "Suppliers see late payments.");
    await page.press("#sp-text", "Enter");
    assert.equal((await sp()).turn, 3);
    // Park it (Di): Cy is skipped, so Ben is next
    await draw();
    assert.equal((await page.textContent(".sp-player")).trim(), "Di");
    assert.match(await page.textContent(".sp-next"), /Then Ben/);
    assert.match(await page.textContent("#view-spotlight"), /Cy is skipped/);
    for (const sel of ['[data-act="sp-tag"]', 'label:has(#sp-conf)']) {
      const hs = await page.$$eval(sel, (els) => els.map((el) => el.getBoundingClientRect().height));
      assert.ok(hs.length && hs.every((h) => h >= 43.5), `${sel} is a 44px target`);
    }
    await page.fill("#sp-text", "Pay the disputed supplier first.");
    await page.press("#sp-text", "Alt+KeyC");
    assert.equal(await page.isChecked("#sp-conf"), true, "Alt+C marks a Spotlight note confidential");
    await page.press("#sp-text", "Enter");
    let e = await last();
    assert.equal(e.type, "parked");
    assert.equal(e.confidential, true);
    // W2 (Ben): time runs out, +5 gives the answer timer 5 more seconds; Alt+M tags the number
    await draw();
    assert.equal((await page.textContent(".sp-player")).trim(), "Ben");
    await page.press("#sp-text", "Alt+KeyS");
    for (let i = 0; i < 8; i++) await page.click('[data-act="sp-minus"]');
    await page.waitForFunction(() => window.groundTruth.workshop().spotlight.phase === "time", null, { timeout: 5000 });
    const ansBefore = (await sp()).answerSeconds;
    await page.click('[data-act="sp-plus"]');
    let s = await sp();
    assert.equal(s.phase, "answer", "+5 after Time restarts the answer timer");
    assert.equal(s.running, true);
    assert.equal(s.answerSeconds, ansBefore, "and leaves the default answer time alone");
    await page.fill("#sp-text", "About 300 requests a week.");
    await page.press("#sp-text", "Alt+KeyM");
    assert.equal(await page.getAttribute('[data-act="sp-tag"][data-id="measured"]', "aria-checked"), "true");
    await page.press("#sp-text", "Enter");
    e = await last();
    assert.equal(e.card, "W2");
    assert.equal(e.tag, "measured", "Spotlight answers carry the number tag");
    assert.equal(e.confidential, false, "Confidential resets for the next card");
  });

  await step("Regression: one Undo toast at a time, bound to its own change; a hovered selection stays readable", async () => {
    await go("l", "log");
    await pickCode("W4");
    await page.keyboard.type("A clerk keeps a private list of urgent requests.");
    await page.keyboard.press("Enter");
    const w4 = await last();
    await pickCode("W5");
    await page.keyboard.type("Two handoffs: intake to nurse, nurse to physician.");
    await page.keyboard.press("Enter");
    const w5 = await last();
    assert.equal(await page.locator(".toast.has-action").count(), 1, "older Undo toasts give way to the newest");
    assert.match(await page.textContent(".toast.has-action"), /W5/);
    await blur();
    await page.keyboard.press("Control+z");
    const es = await entries();
    assert.ok(!es.some((x) => x.id === w5.id) && es.some((x) => x.id === w4.id), "Ctrl+Z undoes W5 only");
    assert.equal(await page.locator(".toast.has-action").count(), 0, "the undone change's toast goes away, so it can't undo W4 next");
    await page.hover('#f-tag [aria-checked="true"]');
    const [color, bg] = await page.$eval('#f-tag [aria-checked="true"]', (b) => { const cs = getComputedStyle(b); return [cs.color, cs.backgroundColor]; });
    assert.equal(color, "rgb(255, 255, 255)");
    assert.notEqual(bg, "rgb(245, 245, 247)", "selected option keeps its dark fill on hover");
  });

  await step("Regression: at tablet width the Board scrolls inside its columns, not the page", async () => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await go("b", "board");
    await page.selectOption("#bf-session", "all");
    const [sw, cw] = await gt(() => [document.scrollingElement.scrollWidth, document.scrollingElement.clientWidth]);
    assert.ok(sw <= cw, `page is ${sw}px wide in a ${cw}px window`);
    await page.selectOption("#bf-session", "current");
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await step("Accessibility basics: labels, 44px targets, aria-live regions", async () => {
    assert.ok(await page.$('#sr-status[aria-live="polite"]'));
    assert.ok(await page.$('#sr-timer[aria-live="assertive"]'));
    const views = [["s", "setup"], ["l", "log"], ["p", "spotlight"], ["b", "board"], ["h", "harvest"]];
    const issues = [];
    for (const [k, v] of views) {
      await go(k, v);
      const found = await gt(() => {
        const out = [];
        const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden"; };
        document.querySelectorAll("input:not([type=hidden]):not([type=file]), select, textarea").forEach((el) => {
          if (!visible(el)) return;
          const named = (el.labels && el.labels.length) || el.getAttribute("aria-label") || el.getAttribute("aria-labelledby");
          if (!named) out.push(`unlabeled ${el.tagName.toLowerCase()}#${el.id || "?"}`);
        });
        document.querySelectorAll("button, summary, a[href]").forEach((el) => {
          if (!visible(el) || el.closest("dialog:not([open])")) return;
          const r = el.getBoundingClientRect();
          if (r.height < 43.5) out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent).trim().slice(0, 30)}" is ${Math.round(r.height)}px tall`);
          if (!(el.getAttribute("aria-label") || el.textContent.trim())) out.push(`${el.tagName.toLowerCase()} without a name`);
        });
        return out;
      });
      issues.push(...found.map((x) => `${v}: ${x}`));
    }
    assert.deepEqual(issues, []);
  });

  // ---------------------------------------------------------------- regressions (review fixes)
  // A controlled workshop for the fixes below, imported the way facilitators move a workshop.
  const fixture = (over = {}) => {
    const t0 = Date.parse("2026-01-05T09:00:00Z");
    const at = (i) => new Date(t0 + i * 60000).toISOString();
    const answers = Array.from({ length: 70 }, (_, i) => ({ id: `a${i}`, at: at(i), session: "current-state", table: "t1", card: `W${(i % 10) + 1}`, lens: "workflow", type: "answer", outcome: "answered", text: `Answer ${i}` }));
    return {
      format: "ground-truth-companion",
      workshop: {
        id: "wsfix", client: "Fixture Co", date: "2026-12-10", session: "current-state",
        tables: [{ id: "t1", name: "Table 1", players: ["Ana", "Ben", "Cy"] }],
        entries: [
          ...answers,
          { id: "p1", at: at(80), session: "current-state", table: "t1", card: "P1", lens: "people", type: "answer", outcome: "answered", text: "CONF-P1", confidential: true },
          { id: "p2", at: at(81), session: "current-state", table: "t1", card: "P2", lens: "people", type: "answer", outcome: "answered", text: "CONF-P2", confidential: true },
          { id: "pk1", at: at(82), session: "current-state", table: "t1", action: "park-it", type: "parked", outcome: "name-it", text: "PARKED-NAMEIT" },
          { id: "pk2", at: at(83), session: "current-state", table: "t1", action: "park-it", type: "parked", outcome: "answered", text: "PARKED-OK" },
          { id: "c1", at: at(90), session: "current-state", table: "t1", action: "ask-why", lens: "workflow", type: "cause", outcome: "answered", text: "Cause of the oldest answer", link: "a0" },
        ],
        ...over,
      },
    };
  };
  const section = (md, heading) => { const i = md.indexOf(`## ${heading}`); assert.ok(i >= 0, `${heading} section`); const j = md.indexOf("\n## ", i + 3); return md.slice(i, j < 0 ? undefined : j); };
  let fixId;

  await step("Regression: Markdown counts confidential answers before calling a lens thin; Name it parks stay out", async () => {
    fixId = await gt((t) => window.groundTruth.importJson(t), JSON.stringify(fixture()));
    assert.equal((await dbState()).activeId, fixId);
    const md = await gt(() => window.groundTruth.exportMarkdown({ session: "all", table: "all", conf: false }));
    const people = section(md, "People & trust");
    assert.ok(people.includes("2 confidential answers left out"), "says the confidential answers were left out");
    assert.ok(!people.includes("_No answers logged._") && !people.includes("**Thin lens:**"), "a lens answered in confidence is not thin");
    assert.ok(!people.includes("CONF-P"), "confidential text stays out");
    const parking = section(md, "Parking lot");
    assert.ok(parking.includes("PARKED-OK"), "an answered Park it note is in the Parking lot");
    assert.ok(!parking.includes("PARKED-NAMEIT"), "a Park it sent back with Name it is not");
  });

  await step("Regression: editing a linked note keeps its link, however old the parent", async () => {
    await go("l", "log");
    await page.click('#recent-list [data-act="edit"][data-id="c1"]');
    await page.waitForSelector("#drawer[open]");
    assert.equal(await page.inputValue("#ed-link"), "a0", "the oldest parent is still selected");
    await page.fill("#ed-text", "Cause of the oldest answer, reworded");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    const c1 = (await entries()).find((x) => x.id === "c1");
    assert.equal(c1.text, "Cause of the oldest answer, reworded");
    assert.equal(c1.link, "a0", "saving the text keeps the link");
  });

  await step("Regression: correcting a note's card code moves it to that card's lens", async () => {
    await pickCode("F4");
    await page.keyboard.type("MISPICKED-F4 answer that belongs to W4.");
    await page.keyboard.press("Enter");
    const e = await last();
    assert.equal(e.lens, "friction");
    await page.click(`#recent-list [data-act="edit"][data-id="${e.id}"]`);
    await page.waitForSelector("#drawer[open]");
    await page.fill("#ed-card", "W4");
    assert.equal(await page.inputValue("#ed-lens"), "workflow", "the lens follows the card code");
    await page.click('#edit-form button[type="submit"]');
    await page.waitForSelector("#drawer[open]", { state: "detached" });
    const saved = (await entries()).find((x) => x.id === e.id);
    assert.equal(saved.card, "W4");
    assert.equal(saved.lens, "workflow");
    const md = await gt(() => window.groundTruth.exportMarkdown({ session: "all", table: "all" }));
    assert.ok(!section(md, "Friction").includes("MISPICKED-F4"), "not under Friction");
    assert.ok(section(md, "Workflow").includes("MISPICKED-F4"), "under Workflow");
  });

  await step("Regression: starring or undoing an earlier note keeps the Log draft", async () => {
    await page.fill("#f-text", "A half-typed answer");
    await page.fill("#f-who", "Ben");
    await page.click('#recent-list [data-act="star"]');
    assert.equal(await page.inputValue("#f-text"), "A half-typed answer", "draft text survives a star");
    assert.equal(await page.inputValue("#f-who"), "Ben", "who survives a star");
    await page.fill("#f-text", "");
    await page.fill("#f-who", "");
  });

  await step("Regression: the Log's recent list names an action note once", async () => {
    const parent = await last();
    await page.click('[data-act="pick-action"][data-id="their-side"]');
    await page.selectOption("#f-link", parent.id);
    await page.fill("#f-text", "Buyers see the same invoice twice.");
    await page.press("#f-text", "Enter");
    const e = await last();
    assert.equal(e.type, "their-side");
    const btn = `#recent-list [data-act="edit"][data-id="${e.id}"]`;
    const label = await page.getAttribute(btn, "aria-label");
    assert.ok(!/Their side Their side/i.test(label), `aria-label repeats the action: ${label}`);
    const top = (await page.textContent(`${btn} .ri-top`)).replace(/\s+/g, " ");
    assert.ok(!/Their side\s*Their side/i.test(top), `row repeats the action: ${top}`);
    assert.equal(await page.getAttribute('[data-act="undo"]', "title"), "Undo: Their side (Ctrl+Z)", "the Undo label names it once");
  });

  await step("Regression: Ctrl+Z in another workshop keeps this workshop's undo", async () => {
    await pickCode("W3");
    await page.keyboard.type("UNDO-ACROSS answer.");
    await page.keyboard.press("Enter");
    const e = await last();
    const other = (await dbState()).workshops.find((w) => w.id !== fixId);
    await page.click("#ws-btn");
    await page.click(`#ws-menu [data-act="switch-ws"][data-id="${other.id}"]`);
    await blur();
    await page.keyboard.press("Control+z");
    assert.match(await page.textContent("#toasts"), /Nothing to undo in this workshop/);
    await page.click("#ws-btn");
    await page.click(`#ws-menu [data-act="switch-ws"][data-id="${fixId}"]`);
    await blur();
    await page.keyboard.press("Control+z");
    assert.ok(!(await entries()).some((x) => x.id === e.id), "the change is still undoable back in its own workshop");
  });

  await step("Regression: Build on it covers only the next card, even when that card is an action", async () => {
    await go("p", "spotlight");
    await gt(() => window.groundTruth.stackSpotlight(["build-on-it", "park-it", "W2"]));
    const draw = async () => {
      await page.focus("#sp-draw");
      await page.keyboard.press("Space");
      await page.waitForFunction(() => window.groundTruth.workshop().spotlight.current);
    };
    await draw();
    assert.equal((await workshop()).spotlight.phase, "action");
    await draw();
    assert.match((await workshop()).spotlight.current.key, /^park-it#/);
    await page.fill("#sp-text", "A pricing engine, later.");
    await page.press("#sp-text", "Enter");
    assert.equal((await workshop()).spotlight.buildOn, false, "Build on it is used up by the action card");
    await draw();
    assert.equal((await workshop()).spotlight.current.key, "W2");
    assert.ok(!/Build on it/.test(await page.textContent("#spc-h")), "the next player's card is not shown as Build on it");
    assert.equal(await page.$("#sp-link"), null, "no Builds on select");
    await page.fill("#sp-text", "Two systems hold the same supplier record.");
    await page.press("#sp-text", "Enter");
    const e = await last();
    assert.equal(e.card, "W2");
    assert.equal(e.action, null);
  });

  await step("Regression: Spotlight plays the Full game as Game 1, then Game 2", async () => {
    await go("s", "setup");
    await page.click('[data-act="session"][data-id="full"]');
    await go("p", "spotlight");
    const keys = async () => (await workshop()).spotlight.order;
    const numbered = (ks) => ks.filter((k) => !k.includes("#"));
    let ks = await keys();
    assert.equal(ks.length, 40, "Game 1 deck: 30 numbered cards and 10 actions");
    assert.ok(numbered(ks).every((k) => /^[WFD]\d+$/.test(k)), "Game 1 has Workflow, Friction, Data & systems only");
    assert.equal(ks.filter((k) => k.includes("#")).length, 10);
    assert.match(await page.textContent(".sp-deckline"), /Game 1/);
    if (!(await page.isVisible('[data-act="sp-next-game"]'))) await page.click('summary:has-text("Spotlight settings")');
    await page.click('[data-act="sp-next-game"]');
    ks = await keys();
    assert.equal(ks.length, 40);
    assert.ok(numbered(ks).every((k) => /^[PVO]\d+$/.test(k)), "Game 2 has People & trust, Value, Opportunity only");
    assert.equal((await workshop()).spotlight.game, 1);
    assert.match(await page.textContent(".sp-deckline"), /Game 2/);
    assert.equal(await page.$('[data-act="sp-next-game"]'), null, "no game after Game 2");
    await go("s", "setup");
    await page.click('[data-act="session"][data-id="current-state"]');
  });

  await step("Regression: an imported backup can't run script through ids or Spotlight settings", async () => {
    const bad = `x" onmouseover="window.__pwn=1" autofocus onfocus="window.__pwn=1`;
    const imgBad = `"><img src=x onerror="window.__pwn=1">`;
    const f = fixture({
      id: imgBad,
      tables: [{ id: bad, name: "Table 1", players: ["Ana", "Ben", "Cy"] }],
      spotlight: { session: "current-state", table: bad, seed: 1, order: ["W1", imgBad], pos: 0, turn: 0, dir: 1, current: null, phase: "idle", readSeconds: `15"><img src=x onerror="window.__pwn=1">`, answerSeconds: 45 },
    });
    f.workshop.entries = f.workshop.entries.slice(-5).map((e, i) => ({ ...e, id: i ? `${imgBad}${i}` : bad, table: bad, link: imgBad }));
    const id = await gt((t) => window.groundTruth.importJson(t), JSON.stringify(f));
    assert.match(id, /^[A-Za-z0-9_-]+$/, "workshop id is replaced");
    const w = await workshop();
    assert.ok(w.tables.every((t) => /^[A-Za-z0-9_-]+$/.test(t.id)), "table ids are replaced");
    assert.ok(w.entries.every((e) => /^[A-Za-z0-9_-]+$/.test(e.id) && (!e.link || /^[A-Za-z0-9_-]+$/.test(e.link))), "entry ids and links are replaced");
    assert.ok(w.entries.every((e) => e.table === w.tables[0].id), "entries keep a real table");
    for (const [k, v] of [["l", "log"], ["s", "setup"], ["b", "board"], ["h", "harvest"], ["p", "spotlight"]]) {
      await go(k, v);
      await page.mouse.move(10, 10);
      await page.mouse.move(700, 450);
    }
    await page.click('summary:has-text("Spotlight settings")');
    assert.equal(Number(await page.inputValue("#sp-read")), 15, "read time falls back to a number");
    await page.click("#ws-btn");
    await page.keyboard.press("Escape");
    assert.equal(await gt(() => window.__pwn), undefined, "no injected handler ran");
    assert.equal(await page.$("img[src='x']"), null, "no injected element");
  });

  await step("Regression: a second tab never overwrites newer notes with its old copy", async () => {
    await go("l", "log");
    const pageB = await context.newPage();
    pageB.on("pageerror", (e) => problems.push(`tab B pageerror: ${e.message}`));
    pageB.on("console", (m) => { if (m.type() === "error") problems.push(`tab B console: ${m.text()}`); });
    await pageB.goto(url);
    await pageB.waitForFunction(() => !!window.groundTruth);
    const stored = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), "ground-truth-companion:v1");
    const before = (await stored()).workshops.length;
    await pageB.evaluate((t) => window.groundTruth.importJson(t), JSON.stringify(fixture({ id: "wstabb", client: "Tab B Co" })));
    const afterB = (await stored()).workshops.length;
    assert.equal(afterB, before + 1, "tab B saved a new workshop");
    await page.waitForFunction(() => /another tab/.test(document.querySelector("#save-status").textContent));
    // Actions in the stale tab must not write its old copy back.
    await go("b", "board");
    await go("l", "log");
    assert.equal((await stored()).workshops.length, afterB, "the stale tab didn't overwrite tab B's save");
    await pageB.close();
    await page.reload();
    await page.waitForFunction(() => !!window.groundTruth);
    assert.equal((await dbState()).workshops.length, afterB, "reload shows tab B's workshop");
    assert.ok((await dbState()).workshops.some((w) => w.client === "Tab B Co"));
    await go("b", "board");
    assert.equal((await stored()).workshops.length, afterB, "after reload the tab saves normally, without losing anything");
  });

  await step("Regression: the Challenge preview fits a named client's wording as print does, and names lines that can't fit", async () => {
    await go("s", "setup");
    await page.click('.ws-list-actions [data-act="new-ws"]');
    await page.fill("#f-client", "Fabrikam Health Plans");
    assert.equal((await page.textContent('.ws-item[aria-current="true"] .t')).trim(), "Fabrikam Health Plans", "the workshop list follows the client name as it is typed");
    const fill = (line, v) => page.fill(`[data-bind="front"][data-line="${line}"][data-blank="0"]`, v);
    await fill(0, "the VP of utilization management");
    await fill(1, "prior-auth requests for MRI wait 6 days on average");
    assert.doesNotMatch(await page.textContent("#preview-front-note"), /too long/i, "short wording under a client name is not flagged");
    assert.deepEqual(await gt(() => window.groundTruth.measureCards()), [], "the fitted preview has no overflow");
    const long = "words ".repeat(300).trim();
    await fill(1, long);
    await fill(3, long.slice(0, 900));
    const note = await page.textContent("#preview-front-note");
    assert.match(note, /Too long to print/);
    assert.match(note, /\u201cToday\u201d/, "names the longest line");
    assert.match(note, /\u201cThat costs us\u201d/, "names the next longest line");
  });

  await step("No console errors and no network requests", async () => {
    assert.deepEqual(problems, []);
    const remote = requests.filter((u) => !/^(file|data|blob|about):/.test(u));
    assert.deepEqual(remote, [], "every request stays on this machine");
  });

  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`# ${passed} steps passed`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
  process.exit(1);
});
