// @vitest-environment happy-dom
// Another device's change re-renders this one without disturbing it: the field being typed in stays the same
// field, nothing already on screen is read out again, and open notes and scrolled columns stay as they were.

import { afterEach, describe, expect, it } from "vitest";
import { newId, normalizeEntry, nowIso, type Entry } from "@gt/model";
import { refreshWorkshops } from "../src/companion/shell.ts";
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

  it("keeps focus on the view's heading, where opening the view put it", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    h.mount(facilitator, "log");
    const views = [
      ["setup", "setup-h"],
      ["board", "board-h"],
      ["harvest", "harvest-h"],
      ["spotlight", "spot-h"],
      ["log", "log-h"],
    ] as const;
    for (const [view, heading] of views) {
      click(`.tab[data-view="${view}"]`);
      expect(document.activeElement?.id, view).toBe(heading);
      remoteNote(other);
      h.flush();
      expect(document.activeElement?.id, `${view} after another device's change`).toBe(heading);
      // In a browser a heading holds focus only with a tabindex.
      expect(document.activeElement?.getAttribute("tabindex"), view).toBe("-1");
    }

    // A view that says why some things can't be changed keeps focus on its heading too.
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    click('.tab[data-view="setup"]');
    expect($$("#view-setup .reason").length).toBeGreaterThan(0);
    expect(document.activeElement?.id).toBe("setup-h");
    remoteNote(other);
    h.flush();
    expect(document.activeElement?.id).toBe("setup-h");
    expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
  });

  it("keeps focus on whichever control had it, in every view", () => {
    // What a re-render finds the control again by: its focus key, else its id.
    const keyOf = (el: Element | null): string =>
      el instanceof HTMLElement && el !== document.body
        ? (el.dataset.fk ?? (el.id || `${el.tagName.toLowerCase()} "${el.textContent?.trim().slice(0, 40) ?? ""}"`))
        : "nothing";
    // One control of each kind: the Log's card buttons, say, or each note's Star on the Board, are one kind.
    const kindOf = (el: HTMLElement): string =>
      el.dataset.act
        ? `act:${el.dataset.act}:${el.dataset.view ?? ""}`
        : el.dataset.bind
          ? `bind:${el.dataset.bind}`
          : `key:${keyOf(el)}`;
    const FOCUSABLE =
      "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex]:not([tabindex='-1']):not([disabled])";
    const lost: string[] = [];
    const cases = [
      ...(["facilitator", "scribe"] as const).flatMap((role) =>
        (["setup", "log", "spotlight", "board", "harvest"] as const).map((view) => ({ role, view, draw: false })),
      ),
      // With a card out, Spotlight offers more.
      { role: "facilitator", view: "spotlight", draw: true } as const,
      { role: "scribe", view: "spotlight", draw: true } as const,
    ];
    for (const { role, view, draw } of cases) {
      h?.destroy();
      h = harness();
      const other = h.device("facilitator", { id: "p_other" });
      h.mount(h.device(role), view);
      if (draw) click("#sp-draw");
      const label = `${role} ${view}${draw ? " with a card out" : ""}`;
      let redrawn = 0;
      const host = $(`#view-${view}`);
      const onScreen = (): HTMLElement[] =>
        [...host.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (el) => !el.closest("[hidden]") && !el.closest("details:not([open]) > :not(summary)"),
        );
      const kinds = [...new Set(onScreen().map(kindOf))];
      for (const kind of kinds) {
        // The control of this kind as it is on screen now: the view may have been drawn again since.
        const el = onScreen().find((x) => kindOf(x) === kind);
        if (!el) continue;
        el.focus();
        // A control that is turned off (a scribe's session decks) takes no focus.
        if (document.activeElement !== el) continue;
        const before = keyOf(el);
        // Another device edits a note at each of two tables: the view is drawn again, and nothing comes or goes.
        for (const table of [T1, T2]) {
          const note = other.workshop.entries.find((e) => e.table === table)!;
          note.text = note.text.endsWith(" (edited)") ? note.text.slice(0, -9) : `${note.text} (edited)`;
        }
        other.touch();
        h.flush();
        if (!el.isConnected) redrawn++;
        const after = keyOf(document.activeElement);
        if (after !== before) lost.push(`${label}: ${before} -> ${after}`);
      }
      expect(kinds.length, label).toBeGreaterThan(0);
      // The Log draws again only the parts that changed; every other view is drawn again whole.
      if (view !== "log") expect(redrawn, `${label}: another device's change draws the view again`).toBeGreaterThan(0);
    }
    expect(lost).toEqual([]);
  });

  it("moves focus to the view's heading when the change takes the focused control away", async () => {
    h = harness();
    h.workspace.seed("sample", "ws_second", { tableIds: [T1, T2], now: h.clock.t });
    const scribe = h.device("scribe");
    h.mount(scribe, "setup");
    await refreshWorkshops();
    // A scribe's Setup says why some things can't be changed, but nothing about the list of workshops.
    expect($$("#view-setup .reason").length).toBeGreaterThan(0);
    $('[data-act="switch-ws"][data-id="ws_second"]').focus();

    // The other workshop is deleted on another device.
    h.workspace.remove("ws_second");
    await refreshWorkshops();
    expect($$('[data-act="switch-ws"][data-id="ws_second"]')).toEqual([]);
    expect(document.activeElement?.id).toBe("setup-h");
  });
});
