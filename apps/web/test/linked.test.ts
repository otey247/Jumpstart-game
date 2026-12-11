// @vitest-environment happy-dom
// Two devices on one workshop: a facilitator and the first table's scribe, linked through the workspace the
// way the server relays their updates. The scribe's companion is mounted; the facilitator's device edits.

import { afterEach, describe, expect, it } from "vitest";
import { newId, normalizeEntry, nowIso, type Entry } from "@gt/model";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $$, T1, T2, click, entryOf, fill, harness, text, value, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

function remoteNote(store: LocalStore, fields: Partial<Entry>): Entry {
  const e = normalizeEntry({
    id: newId("e"),
    at: nowIso(h.clock.t),
    session: store.workshop.session,
    table: T1,
    type: "answer",
    outcome: "answered",
    source: "log",
    ...fields,
  })!;
  store.workshop.entries.push(e);
  store.touch();
  return e;
}

describe("a change from another device", () => {
  it("re-renders the Log once per frame without losing the focused draft, its selection, or the card", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    let renders = 0;
    scribe.on("change", () => (renders += 1));
    h.mount(scribe, "log");
    click('[data-act="pick-lens"][data-id="friction"]');
    click('[data-act="pick-card"][data-id="F2"]');
    fill("#f-text", "Typing in a referral takes twelve minutes");
    fill("#f-who", "Ben");
    const ta = $("#f-text") as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(10, 18);

    // Three edits arrive in one frame.
    const a = remoteNote(facilitator, { card: "W1", lens: "workflow", text: "Faxes pile up on Mondays." });
    const b = remoteNote(facilitator, { card: "W2", lens: "workflow", text: "Two people check each fax." });
    entryOf(facilitator.workshop, "e_sample_fax")!.text = "Referrals arrive by fax, most of them on Monday.";
    facilitator.touch();
    expect(entryOf(scribe.workshop, a.id)).toBeDefined();
    expect(renders).toBe(0);
    h.flush();
    expect(renders).toBe(1);

    expect(text("#recent-list")).toContain("Faxes pile up on Mondays.");
    expect(text("#recent-list")).toContain("Two people check each fax.");
    expect(text("#recent-list")).toContain("most of them on Monday");
    expect(entryOf(scribe.workshop, b.id)?.text).toBe("Two people check each fax.");
    const after = $("#f-text") as HTMLTextAreaElement;
    expect(after.value).toBe("Typing in a referral takes twelve minutes");
    expect(document.activeElement).toBe(after);
    expect([after.selectionStart, after.selectionEnd]).toEqual([10, 18]);
    expect(value("#f-who")).toBe("Ben");
    expect(text("#compose-title")).toContain("F2");
  });

  it("keeps an open note editor and what was typed in it", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    h.mount(scribe, "board");
    click('.note[data-id="e_sample_fax"] [data-act="edit"]');
    fill("#ed-text", "A new wording, half typed");
    remoteNote(facilitator, { card: "W5", lens: "workflow", text: "Handoffs happen twice." });
    h.flush();
    expect(($("#drawer") as HTMLDialogElement).open).toBe(true);
    expect(value("#ed-text")).toBe("A new wording, half typed");
    expect(text("#view-board")).toContain("Handoffs happen twice.");
  });

  it("closes nothing and loses nothing when a note being edited is deleted elsewhere, then says so on save", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    h.mount(scribe, "board");
    click('.note[data-id="e_sample_fax"] [data-act="edit"]');
    const i = facilitator.workshop.entries.findIndex((e) => e.id === "e_sample_fax");
    facilitator.workshop.entries.splice(i, 1);
    facilitator.touch();
    h.flush();
    expect(($("#drawer") as HTMLDialogElement).open).toBe(true);
    click('#edit-form button[type="submit"]');
    expect(text("#toasts")).toContain("That note is no longer in the workshop");
    expect(entryOf(scribe.workshop, "e_sample_fax")).toBeUndefined();
  });

  it("shows table changes from the facilitator on the scribe's Setup", async () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    h.mount(scribe, "setup");
    await facilitator.renameTable(T2, "Billing office");
    h.flush();
    expect(value(`#tn-${T2}`)).toBe("Billing office");
    expect(($(`#tn-${T2}`) as HTMLInputElement).disabled).toBe(true);
  });

  it("sends the scribe's notes to the facilitator", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    click('[data-act="pick-card"][data-id="W2"]');
    fill("#f-text", "Two systems hold the same patient record.");
    $("#f-text").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const e = scribe.workshop.entries.at(-1)!;
    expect(entryOf(facilitator.workshop, e.id)?.text).toBe("Two systems hold the same patient record.");
    expect($$("#recent-list .ri")).toHaveLength(9);
  });
});
