// @vitest-environment happy-dom
// Every companion view, rendered from a seeded in-memory workshop.

import { afterEach, describe, expect, it } from "vitest";
import { suggestionEntryId } from "../src/companion/inbox.ts";
import { $, $$, $maybe, T1, click, harness, press, settle, text, value, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

describe("the companion views render from a seeded store", () => {
  it("shows the frame: workshop name, tabs, and the device-only status", () => {
    h = harness();
    h.mount(h.device("facilitator"), "setup");
    expect(text("#ws-name")).toBe("Northwind Health");
    expect(text("#ws-sub")).toContain("Current state");
    expect($$(".tab").map((b) => b.textContent)).toEqual(["Setup", "Log", "Spotlight", "Board", "Harvest"]);
    expect($('.tab[data-view="setup"]').getAttribute("aria-current")).toBe("page");
    expect(text("#save-status")).toBe("This device only");
    expect($("#sr-status").getAttribute("aria-live")).toBe("polite");
    expect($("#sr-timer").getAttribute("aria-live")).toBe("assertive");
  });

  it("Setup: client, deck, Challenge card, and tables", () => {
    h = harness();
    h.mount(h.device("facilitator"), "setup");
    expect($("#view-setup").hidden).toBe(false);
    expect(value("#f-client")).toBe("Northwind Health");
    expect($('[data-act="session"][aria-checked="true"]').dataset.id).toBe("current-state");
    expect($$('[data-bind="table-name"]').map((el) => (el as HTMLInputElement).value)).toEqual([
      "Front desk",
      "Billing",
      "Care team",
    ]);
    expect(value(`#tp-${T1}`)).toBe("Ana, Ben, Cy, Dee");
    expect(value('[data-bind="front"][data-line="0"][data-blank="0"]')).toBe("our operations director");
    expect($("#preview-front").innerHTML).toContain("our operations director");
    expect($maybe('[data-act="add-table"]')).not.toBeNull();
    expect($maybe('[data-act="del-ws"]')).not.toBeNull();
    expect($$("#view-setup .reason")).toHaveLength(0);
  });

  it("Log: the picker, the compose form, the table's latest notes, and the inbox", () => {
    h = harness();
    h.mount(h.device("facilitator"), "log");
    expect($("#view-log").hidden).toBe(false);
    expect($$('[data-act="pick-lens"]').map((b) => b.dataset.id)).toEqual(["workflow", "friction", "data"]);
    expect($$('[data-act="log-table"]').map((b) => b.textContent)).toEqual(["Front desk", "Billing", "Care team"]);
    expect(text("#recent-h")).toBe("Front desk: latest");
    expect($$("#recent-list .ri")).toHaveLength(8);
    expect(text("#recent-list")).toContain("Typing in one referral takes about 12 minutes.");
    expect(text("#log-inbox")).toContain("Who approves changes to the referral form?");
    expect(text("#log-inbox")).toContain("Could the portal send referrals straight to scheduling?");
    expect($$('#log-inbox [data-act="sg-log"]')).toHaveLength(2);
  });

  it("keeps shortcut keys and the card back out of what a screen reader reads", () => {
    h = harness();
    h.mount(h.device("facilitator"), "log");
    // No card picked: the card back is decoration, and the line under it says what to do.
    expect($("#compose-card .cardzoom").getAttribute("aria-hidden")).toBe("true");
    expect(text("#compose-card .compose-cap")).toBe("Pick a card, or type its code.");
    // A key shown in a button is hidden from its name, and the button says which key works it.
    const spoken = (): string[] =>
      $$("button kbd")
        .filter(
          (k) => k.getAttribute("aria-hidden") !== "true" || !k.closest("button")?.getAttribute("aria-keyshortcuts"),
        )
        .map((k) => k.closest("button")?.id ?? "");
    expect($$("button kbd").length).toBeGreaterThan(3);
    expect(spoken()).toEqual([]);
    expect($("#f-save").getAttribute("aria-keyshortcuts")).toBe("Enter");
    // A picked card is content: its face is read.
    click('[data-act="pick-card"]');
    expect($("#compose-card .cardzoom").hasAttribute("aria-hidden")).toBe(false);
    expect($('[data-act="clear-card"]').getAttribute("aria-keyshortcuts")).toBe("Escape");

    h.mount(h.device("facilitator"), "spotlight");
    expect($("#sp-stage .cardzoom").getAttribute("aria-hidden")).toBe("true");
    expect($$("button kbd").length).toBeGreaterThan(0);
    expect(spoken()).toEqual([]);
    expect($("#sp-draw").getAttribute("aria-keyshortcuts")).toBe("Space");
  });

  it("logs a suggestion as one note however many devices log it, and again after an undo", () => {
    h = harness();
    const fac = h.device("facilitator");
    const question = "Who approves changes to the referral form?";
    const sid = fac.suggestions(T1).find((s) => s.text === question)!.id;
    const notes = (): string[] => fac.workshop.entries.filter((e) => e.text === question).map((e) => e.id);
    const logIt = (): void => click(`[data-act="sg-log"][data-id="${sid}"]`);

    // The note's id comes from the suggestion's, so every device that logs it writes the same note.
    expect(suggestionEntryId(sid)).toBe(suggestionEntryId(sid));
    expect(suggestionEntryId(sid)).not.toBe(suggestionEntryId("sg_another"));
    expect(suggestionEntryId("x".repeat(64))).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    h.mount(fac, "log");
    logIt();
    expect(notes()).toEqual([suggestionEntryId(sid)]);
    expect(fac.suggestions(T1).find((s) => s.id === sid)).toMatchObject({ status: "logged", entryId: notes()[0] });

    // The scribe's device has the note but not yet the decision: the suggestion still waits in its inbox.
    const scribe = h.device("scribe");
    scribe.decideSuggestion(T1, sid, { status: "new" });
    h.mount(scribe, "log");
    logIt();
    expect(notes()).toEqual([suggestionEntryId(sid)]);
    expect(scribe.suggestions(T1).find((s) => s.id === sid)?.status).toBe("logged");

    // Undo takes the note away and puts the suggestion back; logging it again brings back one note.
    click('[data-act="undo"]');
    expect(notes()).toEqual([]);
    expect(scribe.suggestions(T1).find((s) => s.id === sid)?.status).toBe("new");
    logIt();
    expect(notes()).toEqual([suggestionEntryId(sid)]);
  });

  it("Spotlight: the deck, the turn order, the timer, and the tally", () => {
    h = harness();
    h.mount(h.device("facilitator"), "spotlight");
    expect($("#view-spotlight").hidden).toBe(false);
    expect(text(".sp-deckline")).toMatch(/^\d+ of \d+ cards left · Current state deck$/);
    expect(text(".sp-player")).toBe("Ana");
    expect(text(".sp-next")).toBe("Then Ben");
    expect($$(".sp-order li").map((li) => li.textContent)).toEqual(["Ana", "Ben", "Cy", "Dee"]);
    expect(text("#sp-phase")).toBe("Ready");
    expect(text("#sp-clock")).toBe("0:15");
    expect(($("#sp-draw") as HTMLButtonElement).disabled).toBe(false);
    expect($$(".tally li")).toHaveLength(3);
    expect(text(".chal-text")).toContain("our operations director");
  });

  it("Board: every zone, nested responses, and the host checklist", () => {
    h = harness();
    h.mount(h.device("facilitator"), "board");
    expect($("#view-board").hidden).toBe(false);
    expect(text("#board-h + .lead")).toContain("11 notes");
    const cols = $$(".col h2").map((x) => x.textContent);
    expect(cols).toEqual(expect.arrayContaining(["Workflow", "Friction", "Data & systems", "Find out", "Parking lot"]));
    // The cause nests under the note it explains.
    const parent = $('.note[data-id="e_sample_rekey"]');
    expect(text('.note[data-id="e_sample_rekey"] .note-kids')).toContain("The referral portal doesn't connect");
    expect(parent.querySelector(".note-kids")).not.toBeNull();
    expect($$(".anchor").length).toBeGreaterThan(0);
    expect($$(".note-conf")).toHaveLength(2);
  });

  it("Harvest: the Find out register, the export options, and the preview", () => {
    h = harness();
    h.mount(h.device("facilitator"), "harvest");
    expect($("#view-harvest").hidden).toBe(false);
    expect($$(".reg-item")).toHaveLength(1);
    expect(text(".reg-item")).toContain("How many referrals arrive each week?");
    expect(text(".export-note")).toContain("2 confidential notes left out of Markdown and CSV.");
    expect($("#harvest-doc").innerHTML).toContain("<h1>");
    expect(text("#harvest-doc")).toContain("Northwind Health");
    expect(text("#harvest-doc")).not.toContain("overtime can't last");
  });

  it("moves between views with the tabs and the G chords, and tells the host", () => {
    h = harness();
    const handle = h.mount(h.device("facilitator"), "log");
    click('.tab[data-view="board"]');
    expect(handle.view).toBe("board");
    expect($("#view-board").hidden).toBe(false);
    expect(document.activeElement?.id).toBe("board-h");
    (document.activeElement as HTMLElement).blur();
    press("g");
    press("h");
    expect(handle.view).toBe("harvest");
    expect($("#view-harvest").hidden).toBe(false);
  });

  it("opens Log for people who write and the Board for those who only read", () => {
    h = harness();
    expect(h.mount(h.device("scribe"), null).view).toBe("log");
    expect(h.mount(h.device("participant"), null).view).toBe("board");
  });

  it("says which workshop opened after switching to it, as the companion does", async () => {
    h = harness();
    h.workspace.seed("blank", "ws_other");
    const there = h.device("facilitator", { workshopId: "ws_other" });
    there.workshop.client = "Fabrikam Clinics";
    there.touch();
    h.mount(h.device("facilitator"), "setup");
    await settle();
    click('.ws-item[data-id="ws_other"]');
    expect(h.navigations).toEqual(["/w/ws_other/setup"]);
    h.mount(there, "setup");
    expect(text("#toasts")).toBe("Opened Fabrikam Clinics");
  });

  it("speaks of tables as the room's, not this device's, on a hosted workshop", () => {
    h = harness();
    const local = h.device("facilitator");
    h.mount(local, "setup");
    expect(text("#tables-h + .sub")).toBe("One scribe usually logs one table. Add every table you log on this device.");
    const hosted = h.device("facilitator", { id: "p_hosted" });
    Object.defineProperty(hosted, "mode", { value: "hosted" });
    h.mount(hosted, "setup");
    expect(text("#tables-h + .sub")).toBe("One scribe usually logs one table. Add a table for each group in the room.");
  });

  it("marks whose turn it is in Spotlight's turn order for screen readers too", () => {
    h = harness();
    const handle = h.mount(h.device("facilitator"), "spotlight");
    const marked = (): string[] => $$('.sp-order [aria-current="true"]').map((li) => li.textContent ?? "");
    expect(marked()).toEqual(["Ana"]);
    expect($$(".sp-order .is-now").map((li) => li.textContent)).toEqual(["Ana"]);
    handle.api.stackSpotlight(["W1"]);
    click("#sp-draw");
    click('[data-act="sp-outcome"][data-id="name-it"]');
    expect(marked()).toEqual([text(".sp-player")]);
    expect(marked()).toEqual(["Ben"]);
  });
});
