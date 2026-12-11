// @vitest-environment happy-dom
// Notes in Log and on the Board: add, edit, move between tables and in and out of confidence, delete, and undo.

import { afterEach, describe, expect, it } from "vitest";
import {
  $,
  $$,
  $maybe,
  T1,
  T2,
  WID,
  check,
  choose,
  click,
  entryOf,
  fill,
  harness,
  logAnswer,
  press,
  submit,
  text,
  value,
  type Harness,
} from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

const server = () => h.workspace.copy(WID)!.workshop;

describe("logging notes", () => {
  it("adds an answer by card code with the number tag and confidential flag, and syncs it", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    click('[data-act="pick-lens"][data-id="friction"]');
    click('[data-act="pick-card"][data-id="F3"]');
    expect(document.activeElement?.id).toBe("f-text");
    expect(text("#compose-title")).toContain("F3");
    fill("#f-text", "Twelve referrals a day arrive without a diagnosis code.");
    fill("#f-who", "Ben");
    press("m", { code: "KeyM", altKey: true });
    press("c", { code: "KeyC", altKey: true });
    expect($('#f-tag [aria-checked="true"]').dataset.id).toBe("measured");
    press("Enter");
    const e = store.workshop.entries.at(-1)!;
    expect(e).toMatchObject({
      table: T1,
      card: "F3",
      lens: "friction",
      type: "answer",
      outcome: "answered",
      who: "Ben",
      tag: "measured",
      confidential: true,
      source: "log",
      session: "current-state",
    });
    expect(text("#toasts")).toContain("F3 saved to Friction");
    // The form is ready for the next turn, and the note reached the server's copy.
    expect(value("#f-text")).toBe("");
    expect(document.activeElement?.id).toBe("card-q");
    expect(entryOf(server(), e.id)?.text).toBe("Twelve referrals a day arrive without a diagnosis code.");
  });

  it("types a code in the card box and picks it with Enter", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    ($("#card-q") as HTMLInputElement).focus();
    fill("#card-q", "W4");
    expect($$("#card-list .opt")[0]?.dataset.key).toBe("W4");
    press("Enter");
    expect(document.activeElement?.id).toBe("f-text");
    fill("#f-text", "Two handoffs before the patient is called.");
    press("Enter");
    expect(store.workshop.entries.at(-1)).toMatchObject({ card: "W4", lens: "workflow" });
  });

  it("asks for the text before saving, and logs a Find out with who would know", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    const before = store.workshop.entries.length;
    click('[data-act="pick-lens"][data-id="data"]');
    click('[data-act="pick-card"][data-id="D1"]');
    press("Enter");
    expect(store.workshop.entries).toHaveLength(before);
    expect(text("#f-error")).toMatch(/^Type the answer/);
    click('[data-act="outcome"][data-id="find-out"]');
    expect($("#f-ask-wrap").hidden).toBe(false);
    fill("#f-text", "Which system holds the referral source?");
    fill("#f-ask", "IT lead");
    press("Enter");
    expect(store.workshop.entries.at(-1)).toMatchObject({
      card: "D1",
      type: "find-out",
      fromType: "answer",
      askWho: "IT lead",
      outcome: "answered",
    });
  });

  it("logs an Ask why cause linked to the newest pain, never a confidential note by default", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    const secret = logAnswer(store, "F1", "SECRET the vendor in the dispute.", { conf: true });
    expect(secret.confidential).toBe(true);
    click('[data-act="pick-action"][data-id="ask-why"]');
    expect(value("#f-link")).toBe("e_sample_rekey");
    fill("#f-text", "Nobody owns the intake form.");
    press("Enter");
    expect(store.workshop.entries.at(-1)).toMatchObject({
      type: "cause",
      action: "ask-why",
      link: "e_sample_rekey",
      lens: "friction",
    });
  });
});

describe("editing, moving, and deleting notes", () => {
  it("edits a note in the drawer and keeps its link", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    click('#recent-list [data-act="edit"][data-id="e_sample_portal"]');
    const drawer = $("#drawer") as HTMLDialogElement;
    expect(drawer.open).toBe(true);
    expect(value("#ed-link")).toBe("e_sample_rekey");
    fill("#ed-text", "The referral portal and scheduling don't talk to each other.");
    submit("#edit-form");
    expect(drawer.open).toBe(false);
    const e = entryOf(store.workshop, "e_sample_portal")!;
    expect(e.text).toBe("The referral portal and scheduling don't talk to each other.");
    expect(e.link).toBe("e_sample_rekey");
    expect(entryOf(server(), "e_sample_portal")?.text).toBe(e.text);
    expect(text("#toasts")).toContain("Note updated");
  });

  it("corrects a card code and the lens follows it", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    const e = logAnswer(store, "F4", "Belongs to W4.");
    click(`#recent-list [data-act="edit"][data-id="${e.id}"]`);
    fill("#ed-card", "W4");
    expect(value("#ed-lens")).toBe("workflow");
    submit("#edit-form");
    expect(entryOf(store.workshop, e.id)).toMatchObject({ card: "W4", lens: "workflow" });
  });

  it("moves a note to another table and into confidence, and back out", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "board");
    const id = "e_sample_fax";
    click(`.note[data-id="${id}"] [data-act="edit"]`);
    choose("#ed-table", T2);
    check("#ed-conf", true);
    submit("#edit-form");
    expect(entryOf(store.workshop, id)).toMatchObject({ table: T2, confidential: true });
    expect(entryOf(server(), id)).toMatchObject({ table: T2, confidential: true });
    // A participant never receives it now, and a scribe at the first table no longer sees it.
    const participant = h.device("participant");
    const scribe = h.device("scribe");
    expect(entryOf(participant.workshop, id)).toBeUndefined();
    expect(entryOf(scribe.workshop, id)).toBeUndefined();
    // Out of confidence, back at the first table: everyone sees it again.
    click(`.note[data-id="${id}"] [data-act="edit"]`);
    choose("#ed-table", T1);
    check("#ed-conf", false);
    submit("#edit-form");
    expect(entryOf(participant.workshop, id)).toMatchObject({ table: T1, confidential: false });
    expect(entryOf(scribe.workshop, id)?.text).toBe(
      "Referrals arrive by fax and get typed into the scheduling system by hand.",
    );
  });

  it("deletes a note from the drawer and brings it back with Undo", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "board");
    const id = "e_sample_clinics";
    click(`.note[data-id="${id}"] [data-act="edit"]`);
    click('#drawer [data-act="delete-entry"]');
    expect(entryOf(store.workshop, id)).toBeUndefined();
    expect(entryOf(server(), id)).toBeUndefined();
    expect($maybe(`.note[data-id="${id}"]`)).toBeNull();
    expect(text(".toast.has-action")).toContain("Deleted Their side note");
    click(".toast.has-action button");
    expect(entryOf(store.workshop, id)?.link).toBe("e_sample_fax");
    expect(entryOf(server(), id)).toBeDefined();
    expect($maybe(`.note[data-id="${id}"]`)).not.toBeNull();
  });

  it("stars a note from the Board and from the Log without losing the draft", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    fill("#f-text", "A half-typed answer");
    fill("#f-who", "Ben");
    click('#recent-list [data-act="star"][data-id="e_sample_fax"]');
    expect(entryOf(store.workshop, "e_sample_fax")?.starred).toBe(true);
    expect(value("#f-text")).toBe("A half-typed answer");
    expect(value("#f-who")).toBe("Ben");
    click('.tab[data-view="board"]');
    click('.note[data-id="e_sample_fax"] [data-act="star"]');
    expect(entryOf(store.workshop, "e_sample_fax")?.starred).toBe(false);
  });
});

describe("undo on this device", () => {
  it("undoes the newest change with Ctrl+Z, one Undo toast at a time", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "log");
    const w4 = logAnswer(store, "W4", "A clerk keeps a private list of urgent requests.");
    const w5 = logAnswer(store, "W5", "Two handoffs: intake to nurse, nurse to physician.");
    expect($$(".toast.has-action")).toHaveLength(1);
    expect(text(".toast.has-action")).toContain("W5");
    expect($('[data-act="undo"]').title).toBe("Undo: W5 answer (Ctrl+Z)");
    (document.activeElement as HTMLElement).blur();
    press("z", { ctrlKey: true });
    expect(entryOf(store.workshop, w5.id)).toBeUndefined();
    expect(entryOf(store.workshop, w4.id)).toBeDefined();
    expect(entryOf(server(), w5.id)).toBeUndefined();
    expect($$(".toast.has-action")).toHaveLength(0);
    expect(text("#toasts")).toContain("Undone: W5 answer");
  });

  it("looks notes up by id when it runs: a note someone else deleted stays deleted", () => {
    h = harness();
    const store = h.device("facilitator");
    const other = h.device("facilitator", { id: "p_other" });
    h.mount(store, "log");
    const e = logAnswer(store, "W2", "Two systems hold the same supplier record.");
    click(`#recent-list [data-act="star"][data-id="${e.id}"]`);
    // Another device deletes the note, then this device undoes the star.
    const i = other.workshop.entries.findIndex((x) => x.id === e.id);
    other.workshop.entries.splice(i, 1);
    other.touch();
    h.flush();
    expect(entryOf(store.workshop, e.id)).toBeUndefined();
    (document.activeElement as HTMLElement).blur();
    press("z", { ctrlKey: true });
    // The undo of the add found nothing to remove, and nothing came back.
    expect(entryOf(store.workshop, e.id)).toBeUndefined();
    expect(entryOf(server(), e.id)).toBeUndefined();
  });

  it("says when there is nothing to undo", () => {
    h = harness();
    h.mount(h.device("facilitator"), "board");
    press("z", { ctrlKey: true });
    expect(text("#toasts")).toContain("Nothing to undo");
  });

  it("keeps this workshop's undo while another workshop, or another person, is on screen", () => {
    h = harness();
    h.workspace.seed("blank", "ws_other", { tableIds: ["t_other"] });
    const here = h.device("facilitator");
    h.mount(here, "log");
    const e = logAnswer(here, "W3", "Monday mornings are the deadline.");
    h.mount(h.device("facilitator", { workshopId: "ws_other" }), "log");
    expect(($('[data-act="undo"]') as HTMLButtonElement).disabled).toBe(true);
    press("z", { ctrlKey: true });
    expect(text("#toasts")).toContain("Nothing to undo in this workshop");
    h.mount(h.device("scribe"), "log");
    press("z", { ctrlKey: true });
    expect(entryOf(server(), e.id)).toBeDefined();
    h.mount(here, "log");
    expect($('[data-act="undo"]').getAttribute("title")).toBe("Undo: W3 answer (Ctrl+Z)");
    press("z", { ctrlKey: true });
    expect(entryOf(here.workshop, e.id)).toBeUndefined();
    expect(entryOf(server(), e.id)).toBeUndefined();
  });
});
