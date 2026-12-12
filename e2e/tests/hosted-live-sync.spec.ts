// Live sync between two scribes at different tables and a facilitator, on the real server. A guest scribe of one
// table and a staff scribe of another log notes, a Find out question, a parking lot item, and a ground truth; each
// reaches the facilitator's Board and the table's control room tile within a couple of seconds, and so do edits and
// deletions. Each scribe follows the other table's public notes where the companion shows them (the Board), and
// logs only at their own table.

import { expect, test, type Device } from "../support/room.ts";
import {
  boardNote,
  deleteNote,
  editNote,
  logNote,
  openCompanion,
  openRoom,
  showView,
  type NoteInput,
} from "../support/views.ts";

/** How soon another device must show a change: "within a couple of seconds". */
const LIVE_MS = 2_000;

test("notes, questions, parked items, and ground truths reach the facilitator live, and so do edits and deletions", async ({
  room,
}) => {
  const { wid, tables, fac, facilitator } = await room.workshop(["Front desk", "Billing"]);
  const [front, billing] = [tables[0]!, tables[1]!];
  const codeA = await fac.createCode(wid, { kind: "scribe", tableId: front.id });
  const sam = room.person("sam", "Sam Scribe");
  await fac.addMember(wid, sam, "scribe", [billing.id]);

  const facDev = await room.signedIn("facilitator", facilitator);
  const scribeA = await room.joined("scribe A", codeA.code, "Ana Scribe");
  const scribeB = await room.signedIn("scribe B", sam);
  const board = facDev.page;
  const control = await facDev.newPage();
  await openCompanion(board, wid, "board");
  await openRoom(control, wid);
  await openCompanion(scribeA.page, wid, "log");
  await openCompanion(scribeB.page, wid, "log");

  const tileA = control.locator(`.rtile[data-table="${front.id}"]`);
  const tileB = control.locator(`.rtile[data-table="${billing.id}"]`);
  const zone = (tile: ReturnType<typeof control.locator>, name: string) =>
    tile.locator(".rtile-zones li", { hasText: name }).locator("b");
  const latencies: number[] = [];

  /** Log a note and time how long the facilitator's Board takes to show it. */
  const logged = async (scribe: Device, n: NoteInput): Promise<void> => {
    await logNote(scribe.page, n);
    const saved = Date.now();
    await expect(boardNote(board, n.text), "on the facilitator's Board").toBeVisible({ timeout: LIVE_MS });
    latencies.push(Date.now() - saved);
  };

  await test.step("each scribe logs at their own table only", async () => {
    for (const [d, own] of [
      [scribeA, front],
      [scribeB, billing],
    ] as const) {
      await expect(d.page.locator('[data-act="log-table"]'), "no other table to pick").toHaveCount(0);
      await expect(d.page.locator("#log-tables")).toContainText(own.name);
    }
  });

  const a = {
    answer: room.text("Invoices arrive by fax"),
    question: room.text("How many invoices fail the match"),
    parked: room.text("A supplier portal for invoice status"),
    truth: room.text("One invoice in five fails the match"),
  };
  const b = { answer: room.text("Billing retypes every credit note") };

  await test.step("an answer reaches the Board and the table's tile", async () => {
    await logged(scribeA, { text: a.answer, card: "W1" });
    await expect(tileA.locator(".rnote", { hasText: a.answer }), "newest note on the tile").toBeVisible({
      timeout: LIVE_MS,
    });
    await expect(board.locator("section.col:has(#col-workflow) .note", { hasText: a.answer })).toBeVisible();
  });

  await test.step("a Find out question, a parked item, and a ground truth reach their zones and counts", async () => {
    await logged(scribeA, { text: a.question, kind: "find-out", card: "F4", ask: "Accounts payable lead" });
    await expect(zone(tileA, "Find out")).toHaveText("1", { timeout: LIVE_MS });
    await logged(scribeA, { text: a.parked, kind: "parked" });
    await expect(zone(tileA, "Parking lot")).toHaveText("1", { timeout: LIVE_MS });
    await logged(scribeA, { text: a.truth, kind: "ground-truth", how: "Monthly exceptions report" });
    await expect(zone(tileA, "Ground truth")).toHaveText("1", { timeout: LIVE_MS });
    await expect(board.locator("section.col:has(#col-findOut) .note", { hasText: a.question })).toBeVisible();
    await expect(board.locator("section.col:has(#col-parkingLot) .note", { hasText: a.parked })).toBeVisible();
    await expect(board.locator("section.col:has(#col-groundTruths) .note", { hasText: a.truth })).toBeVisible();
    await expect(tileA.locator(".rnote"), "the three newest notes").toHaveCount(3);
    await expect(zone(tileB, "Find out"), "the other table's tile is untouched").toHaveText("0");
  });

  await test.step("the other table's scribe logs too, and each scribe follows the other table on the Board", async () => {
    await logged(scribeB, { text: b.answer, card: "W2" });
    await expect(tileB.locator(".rnote", { hasText: b.answer })).toBeVisible({ timeout: LIVE_MS });
    await showView(scribeA.page, "board");
    await showView(scribeB.page, "board");
    await expect(boardNote(scribeA.page, b.answer), "scribe A sees Billing's public note").toBeVisible();
    await expect(boardNote(scribeB.page, a.answer), "scribe B sees Front desk's public note").toBeVisible();
    // Only their own table's notes can be changed.
    await expect(boardNote(scribeA.page, b.answer).locator('[data-act="edit"]')).toHaveCount(0);
    await expect(boardNote(scribeA.page, a.answer).locator('[data-act="edit"]')).toHaveCount(1);
    // The Log's latest list is the scribe's own table.
    await showView(scribeA.page, "log");
    await expect(scribeA.page.locator("#recent-list")).toContainText(a.truth);
    await expect(scribeA.page.locator("#recent-list")).not.toContainText(b.answer);
  });

  const edited = room.text("One invoice in four fails the match");
  await test.step("an edit follows on every device", async () => {
    await showView(scribeA.page, "board");
    await editNote(scribeA.page, a.truth, { text: edited, who: "Priya" });
    const saved = Date.now();
    await expect(boardNote(board, edited)).toBeVisible({ timeout: LIVE_MS });
    latencies.push(Date.now() - saved);
    await expect(boardNote(board, edited)).toContainText("Priya");
    await expect(boardNote(board, a.truth), "the old text is gone").toHaveCount(0);
    await expect(tileA.locator(".rnote", { hasText: edited }), "the newest note on the tile").toBeVisible({
      timeout: LIVE_MS,
    });
    await expect(boardNote(scribeB.page, edited), "the other table's scribe follows").toBeVisible({ timeout: LIVE_MS });
  });

  await test.step("a deletion follows on every device", async () => {
    await deleteNote(scribeA.page, a.parked);
    const saved = Date.now();
    await expect(boardNote(board, a.parked)).toHaveCount(0, { timeout: LIVE_MS });
    latencies.push(Date.now() - saved);
    await expect(zone(tileA, "Parking lot")).toHaveText("0", { timeout: LIVE_MS });
    await expect(boardNote(scribeB.page, a.parked)).toHaveCount(0, { timeout: LIVE_MS });
  });

  await test.step("the server holds what every device shows", async () => {
    const backup = await fac.exportJson(wid);
    const texts = backup.workshop.entries.map((e) => e.text);
    expect(texts.filter((t) => t.includes(room.tag)).sort()).toEqual([a.answer, a.question, edited, b.answer].sort());
  });

  const latency = `facilitator saw changes after ${latencies.join(", ")} ms`;
  test.info().annotations.push({ type: "latency", description: latency });
});
