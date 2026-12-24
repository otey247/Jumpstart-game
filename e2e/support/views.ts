// Opening the hosted views and driving them as people do: the companion (Log, Board, Spotlight, Harvest), the
// control room, and the participant view. Only what a scenario is about goes through the UI; the rest is seeded
// through the REST API (room.ts).

import { expect, type Locator, type Page } from "@playwright/test";

export type CompanionView = "setup" | "log" | "spotlight" | "board" | "harvest";
export type ParticipantTab = "challenge" | "live" | "board" | "ask";

/** The companion's or the control room's connection status, as it reads. */
export const status = (page: Page): Locator => page.locator("#save-status");

export const STATUS = Object.freeze({
  live: "Live",
  reconnecting: "Reconnecting",
  offline: "Offline: saved on this device. It syncs when you're back online.",
  ended: "Sign in again to sync",
  guestEnded: "Your session has ended. Ask the facilitator for a new code.",
});

export async function expectLive(page: Page): Promise<void> {
  await expect(status(page)).toHaveText(STATUS.live);
}

/** Open a companion view of a workshop and wait until the device is live. */
export async function openCompanion(page: Page, wid: string, view: CompanionView = "log", query = ""): Promise<void> {
  await page.goto(`/w/${wid}/${view}${query}`);
  await expect(page.locator(`#view-${view}`)).toBeVisible();
  await expectLive(page);
}

/** Switch companion views the way people do, with the tabs. */
export async function showView(page: Page, view: CompanionView): Promise<void> {
  await page.click(`.tabs [data-view="${view}"]`);
  await expect(page.locator(`#view-${view}`)).toBeVisible();
}

/** Open the control room and wait until it is live. */
export async function openRoom(page: Page, wid: string): Promise<void> {
  await page.goto(`/w/${wid}/room`);
  await expect(page.locator("#rtiles")).toBeVisible();
  await expectLive(page);
}

/** Open the participant view on a tab, once the workshop is open. */
export async function openParticipant(page: Page, wid: string, tab: ParticipantTab = "board"): Promise<void> {
  await page.goto(`/w/${wid}/p?tab=${tab}`);
  await expect(page.locator(".pv-client")).toBeVisible();
  await expect(page.locator(`#pv-${tab}`)).toBeVisible();
}

export async function participantTab(page: Page, tab: ParticipantTab): Promise<void> {
  await page.click(`#pv-tab-${tab}`);
  await expect(page.locator(`#pv-${tab}`)).toBeVisible();
}

// ---------------------------------------------------------------- what a screen shows, over time

type Shown = Array<[number, string]>;

/**
 * Record each change of what some elements show, with the moment it showed: their texts, joined by "|". A clock
 * or a timer recorded this way on several devices tells how far apart they turn.
 */
export async function recordShown(page: Page, name: string, selectors: readonly string[]): Promise<void> {
  await page.evaluate(
    ({ name, selectors }) => {
      const w = window as unknown as { __e2eShown?: Record<string, Array<[number, string]>> };
      const all = (w.__e2eShown ??= Object.create(null) as Record<string, Array<[number, string]>>);
      const shown: Array<[number, string]> = (all[name] = []);
      const read = (): string => selectors.map((s) => document.querySelector(s)?.textContent ?? "").join("|");
      let last = read();
      new MutationObserver(() => {
        const now = read();
        if (now === last) return;
        last = now;
        shown.push([Date.now(), now]);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    { name, selectors },
  );
}

export const recordedShown = (page: Page, name: string): Promise<Shown> =>
  page.evaluate((n) => (window as unknown as { __e2eShown?: Record<string, Shown> }).__e2eShown?.[n] ?? [], name);

/** Values every recording showed, of those `counts` keeps. */
export function shownByAll(recordings: readonly Shown[], counts: (value: string) => boolean): string[] {
  const first = recordings[0] ?? [];
  return [...new Set(first.map(([, v]) => v))].filter(
    (v) => counts(v) && recordings.every((r) => r.some(([, x]) => x === v)),
  );
}

/** For each value, how far apart the recordings first showed it, in milliseconds. */
export function spreads(recordings: readonly Shown[], values: readonly string[]): number[] {
  return values.map((v) => {
    const at = recordings.map((r) => r.find(([, x]) => x === v)![0]);
    return Math.max(...at) - Math.min(...at);
  });
}

// ---------------------------------------------------------------- the Log

export type NoteKind = "answer" | "find-out" | "parked" | "ground-truth";

export interface NoteInput {
  text: string;
  kind?: NoteKind;
  /** The numbered card for an answer or a Find out question. */
  card?: string;
  confidential?: boolean;
  /** Who would know, for a Find out question. */
  ask?: string;
  /** How the table knows, for a ground truth. */
  how?: string;
}

/** Log one note at the Log's current table, as a scribe does with the keyboard. */
export async function logNote(page: Page, n: NoteInput): Promise<void> {
  const kind = n.kind ?? "answer";
  if (kind === "parked") {
    await page.click('[data-act="pick-action"][data-id="park-it"]');
  } else {
    await page.fill("#card-q", kind === "ground-truth" ? "ground" : (n.card ?? "W1"));
    await page.press("#card-q", "Enter");
    await expect(page.locator("#f-text")).toBeFocused();
  }
  await page.fill("#f-text", n.text);
  if (n.confidential) await page.check("#f-conf");
  let last = "#f-text";
  if (kind === "find-out") {
    await page.press("#f-text", "Alt+Digit3");
    await page.fill("#f-ask", n.ask ?? "Warehouse lead");
    last = "#f-ask";
  } else if (kind === "ground-truth") {
    await page.fill("#f-how", n.how ?? "Monthly exceptions report");
    last = "#f-how";
  }
  await page.press(last, "Enter");
  await expect(page.locator("#recent-list"), "the note is saved on this device").toContainText(n.text);
}

// ---------------------------------------------------------------- the Board

/** A note on the Board, by its text. */
export const boardNote = (page: Page, text: string): Locator => page.locator(".board .note", { hasText: text });

export interface NoteChange {
  text?: string;
  confidential?: boolean;
  who?: string;
  /** The id of the table to move it to. */
  table?: string;
}

/** Change a note in the Board's editor. */
export async function editNote(page: Page, text: string, change: NoteChange): Promise<void> {
  await boardNote(page, text).locator('[data-act="edit"]').click();
  const drawer = page.locator("#drawer");
  await expect(drawer).toBeVisible();
  if (change.text !== undefined) await drawer.locator("#ed-text").fill(change.text);
  if (change.who !== undefined) await drawer.locator("#ed-who").fill(change.who);
  if (change.table !== undefined) await drawer.locator("#ed-table").selectOption(change.table);
  if (change.confidential !== undefined) await drawer.locator("#ed-conf").setChecked(change.confidential);
  await drawer.locator('#edit-form button[type="submit"]').click();
  await expect(drawer).toBeHidden();
}

export async function deleteNote(page: Page, text: string): Promise<void> {
  await boardNote(page, text).locator('[data-act="edit"]').click();
  const drawer = page.locator("#drawer");
  await expect(drawer).toBeVisible();
  await drawer.locator('[data-act="delete-entry"]').click();
  await expect(drawer).toBeHidden();
  await expect(boardNote(page, text)).toHaveCount(0);
}

// ---------------------------------------------------------------- downloads

/** Click something that downloads a file, and read the file. */
export async function download(page: Page, target: string | Locator): Promise<{ name: string; text: string }> {
  const click = typeof target === "string" ? page.click(target) : target.click();
  const [dl] = await Promise.all([page.waitForEvent("download"), click]);
  const chunks: Buffer[] = [];
  for await (const chunk of await dl.createReadStream()) chunks.push(chunk as Buffer);
  return { name: dl.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
}
