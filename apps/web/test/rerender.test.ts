// @vitest-environment happy-dom
// Another device's change re-renders this one without disturbing it: the field being typed in stays the same
// field, nothing already on screen is read out again, and open notes and scrolled columns stay as they were.

import { afterEach, describe, expect, it } from "vitest";
import { newId, normalizeEntry, nowIso, type Entry } from "@gt/model";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $$, T1, T2, click, fill, harness, text, value, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

/** A note logged on another device. */
function remoteNote(store: LocalStore, fields: Partial<Entry> = {}): Entry {
  const e = normalizeEntry({
    id: newId("e"),
    at: nowIso(h.clock.t),
    session: store.workshop.session,
    table: T2,
    card: "W4",
    lens: "workflow",
    type: "answer",
    outcome: "answered",
    source: "log",
    text: "Billing rekeys every claim.",
    ...fields,
  })!;
  store.workshop.entries.push(e);
  store.touch();
  return e;
}

/** Type into a field and check that a remote change leaves that very element in place, focused, with the text. */
function typeThroughRemoteChange(selector: string, typed: string, other: LocalStore, note?: Partial<Entry>): void {
  const field = $(selector) as HTMLInputElement | HTMLTextAreaElement;
  fill(field, typed);
  field.setSelectionRange(2, 4);
  remoteNote(other, note);
  h.flush();
  expect($(selector), `${selector} is the same element after the re-render`).toBe(field);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe(typed);
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4]);
}

const LIVE = '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"]';

/** What a screen reader would read out while `run` goes: text added to a live region, or inside one. */
function readOut(run: () => void): string[] {
  const observer = new MutationObserver(() => undefined);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  run();
  const said: string[] = [];
  for (const r of observer.takeRecords()) {
    const at = r.target instanceof Element ? r.target : r.target.parentElement;
    const region = at?.closest(LIVE);
    if (r.type === "characterData") {
      if (region && r.target.textContent?.trim()) said.push(r.target.textContent.trim());
      continue;
    }
    r.addedNodes.forEach((n) => {
      if (!n.textContent?.trim()) return;
      if (region) said.push(n.textContent.trim());
      else if (n instanceof Element)
        [n, ...n.querySelectorAll(LIVE)]
          .filter((el) => el.matches(LIVE) && el.textContent?.trim())
          .forEach((el) => said.push(el.textContent!.trim()));
    });
  }
  observer.disconnect();
  return said;
}

describe("another device's change", () => {
  it("leaves the field being typed in in place on every view", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    const scribe = h.device("scribe");

    h.mount(scribe, "log");
    click('[data-act="pick-lens"][data-id="friction"]');
    click('[data-act="pick-card"][data-id="F2"]');
    typeThroughRemoteChange("#f-text", "Typing in a referral takes", facilitator, {
      table: T1,
      text: "Faxes pile up on Mondays.",
    });
    expect(text("#recent-list")).toContain("Faxes pile up on Mondays.");

    h.mount(facilitator, "setup");
    typeThroughRemoteChange("#f-client", "Northwind Health Partners", other);
    other.workshop.date = "2026-04-16";
    other.touch();
    h.flush();
    expect(value("#f-date")).toBe("2026-04-16");
    expect(document.activeElement).toBe($("#f-client"));

    h.mount(facilitator, "board");
    typeThroughRemoteChange("#bf-q", "claim", other);
    expect(text(".board")).toContain("Billing rekeys every claim.");

    h.mount(facilitator, "harvest");
    typeThroughRemoteChange('[data-bind="reg-owner"]', "Operations manager", other);

    const handle = h.mount(facilitator, "spotlight");
    handle.api.stackSpotlight(["W1"]);
    click("#sp-draw");
    typeThroughRemoteChange("#sp-text", "Claims wait for a second check", other);
  });

  it("reads nothing out again: the banner, the Challenge card's note, and Spotlight's messages", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    expect(facilitator.setBanner("Back at 2:15")).toBe(true);
    h.mount(facilitator, "setup");
    expect(text("#banner")).toContain("Back at 2:15");
    expect(text("#preview-front-note")).toContain("printed card");
    const change = (): void => {
      remoteNote(other);
      h.flush();
      h.advance(40);
    };
    expect(readOut(change)).toEqual([]);

    // The first table's deck runs out on another device.
    const sp = other.workshop.spotlights[T1]!;
    other.workshop.spotlights[T1] = { ...sp, pos: sp.order.length, drawn: sp.order.length, current: null };
    other.touch();
    h.flush();
    click('.tab[data-view="spotlight"]');
    h.advance(40);
    expect(text("#view-spotlight .error")).toContain("The deck is empty.");
    expect(text("#sr-timer"), "the message is read out once, when it shows").toContain("The deck is empty.");
    expect(readOut(change)).toEqual([]);
    expect(text("#view-spotlight .error")).toContain("The deck is empty.");
  });

  it("keeps each Board column where it was scrolled", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    h.mount(facilitator, "board");
    const before = $$(".col-notes");
    before.forEach((col, i) => (col.scrollTop = 40 * (i + 1)));
    remoteNote(other);
    h.flush();
    const after = $$(".col-notes");
    expect(after[0]).not.toBe(before[0]);
    expect(after.map((col) => col.scrollTop)).toEqual(before.map((_, i) => 40 * (i + 1)));
  });

  it("keeps the Find out register's note on the three groups open", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    h.mount(facilitator, "harvest");
    const how = $("details.reg-how") as HTMLDetailsElement;
    how.open = true;
    how.dispatchEvent(new Event("toggle"));
    remoteNote(other);
    h.flush();
    expect(($("details.reg-how") as HTMLDetailsElement).open).toBe(true);
    const again = $("details.reg-how") as HTMLDetailsElement;
    again.open = false;
    again.dispatchEvent(new Event("toggle"));
    remoteNote(other);
    h.flush();
    expect(($("details.reg-how") as HTMLDetailsElement).open).toBe(false);
  });
});
