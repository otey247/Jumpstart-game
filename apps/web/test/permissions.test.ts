// @vitest-environment happy-dom
// What each person can see and change. A scribe reads every table's shared notes but only their own table's
// confidential ones, and writes only their table. A participant reads no confidential note and writes nothing.

import { afterEach, describe, expect, it } from "vitest";
import { toOfflineBackup } from "@gt/model";
import { $, $$, $maybe, T1, T2, T3, click, entryOf, harness, press, text, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

const CONF_T1 = "e_sample_overtime";
const CONF_T2 = "e_sample_rejects";
const disabled = (sel: string): boolean => ($(sel) as HTMLInputElement | HTMLButtonElement).disabled;

describe("a scribe", () => {
  it("receives the other tables' shared notes but not their confidential ones", () => {
    h = harness();
    const scribe = h.device("scribe");
    expect(entryOf(scribe.workshop, CONF_T1)?.confidential).toBe(true);
    expect(entryOf(scribe.workshop, CONF_T2)).toBeUndefined();
    expect(entryOf(scribe.workshop, "e_sample_claims")?.table).toBe(T2);
    h.mount(scribe, "board");
    expect(text("#view-board")).toContain("the overtime can't last");
    expect(text("#view-board")).not.toContain("rejects about a third");
    expect(text("#board-h + .lead")).toContain("10 notes");
    // Exports and the backup carry only what this device has.
    const json = JSON.stringify(toOfflineBackup(scribe.workshop, { name: "Ground Truth", version: "1" }, h.clock.t));
    expect(json).not.toContain("rejects about a third");
  });

  it("can only write their own table: other tables' controls are hidden or disabled, with the reason", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "setup");
    expect(disabled("#f-client")).toBe(true);
    expect(disabled("#f-date")).toBe(true);
    expect($$('#view-setup [data-act="session"]').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(text("#view-setup")).toContain("Only facilitators can change the client and date.");
    expect(text("#view-setup")).toContain("You can change the players at your table.");
    expect(disabled(`#tn-${T1}`)).toBe(true);
    expect(disabled(`#tp-${T1}`)).toBe(false);
    expect(disabled(`#tp-${T2}`)).toBe(true);
    expect($maybe('[data-act="add-table"]')).toBeNull();
    expect($maybe('[data-act="remove-table"]')).toBeNull();
    expect($maybe('[data-act="move-table"]')).toBeNull();
    expect($maybe('[data-act="del-ws"]')).toBeNull();
    expect(($$('[data-bind="front"]') as HTMLInputElement[]).every((i) => i.disabled)).toBe(true);

    click('.tab[data-view="log"]');
    expect($$('[data-act="log-table"]')).toHaveLength(0);
    expect(text("#log-tables")).toContain("Front desk");

    click('.tab[data-view="board"]');
    expect($$('.note[data-id="e_sample_fax"] > .note-top [data-act="edit"]')).toHaveLength(1);
    expect($$('.note[data-id="e_sample_claims"] [data-act="edit"]')).toHaveLength(0);
    expect($$('.note[data-id="e_sample_claims"] [data-act="star"]')).toHaveLength(0);
  });

  it("cannot change another table even when the change is made directly", () => {
    h = harness();
    const scribe = h.device("scribe");
    const rejected: string[] = [];
    scribe.on("rejected", (r) => rejected.push(...r.map((x) => x.reason)));
    h.mount(scribe, "board");
    entryOf(scribe.workshop, "e_sample_claims")!.text = "Changed where it shouldn't be";
    const result = scribe.touch();
    expect(result.rejected.length).toBeGreaterThan(0);
    expect(rejected.length).toBeGreaterThan(0);
    expect(entryOf(scribe.workshop, "e_sample_claims")?.text).toBe(
      "Claims are checked by hand against each payer's rules.",
    );
    expect(text("#toasts")).toMatch(/^Not saved: /);
    expect(text("#toasts")).not.toContain("Changed where it shouldn't be");
  });

  it("disables another table's Find out register fields in Harvest", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    const e = facilitator.workshop.entries.find((x) => x.id === "e_sample_rules")!;
    e.type = "find-out";
    facilitator.touch();
    h.mount(scribe, "harvest");
    expect(($(`#ro-e_sample_volume`) as HTMLInputElement).disabled).toBe(false);
    expect(($(`#ro-e_sample_rules`) as HTMLInputElement).disabled).toBe(true);
    expect(text("#view-harvest .reason")).toContain(
      "A table’s scribe or a facilitator fills in that table’s questions.",
    );
  });

  it("is told the backup holds the notes they can see, not the full workshop", () => {
    h = harness();
    const backupNote = (): string => text(".export .stack:last-child .export-note");
    h.mount(h.device("facilitator"), "harvest");
    expect(backupNote()).toBe(
      "The full workshop, confidential notes included, for another device or a lead facilitator.",
    );
    h.mount(h.device("scribe"), "harvest");
    expect(backupNote()).toBe(
      "Every note you can see, your tables’ confidential notes included, for another device or a lead facilitator.",
    );
    expect($maybe('[data-act="dl-json"]')).not.toBeNull();
  });
});

describe("a participant", () => {
  it("reads the harvest but has no export or backup, and is told who does", () => {
    h = harness();
    h.mount(h.device("participant"), "harvest");
    for (const act of ["dl-md", "copy-md", "dl-csv", "print", "dl-json", "import"])
      expect($maybe(`#view-harvest [data-act="${act}"]`), act).toBeNull();
    expect($maybe("#hv-conf")).toBeNull();
    expect(text("#view-harvest .export .reason")).toBe(
      "Facilitators and scribes export the harvest and download backups.",
    );
    expect(text("#harvest-doc")).toContain("Northwind Health");
  });

  it("receives no confidential note and no suggestions", () => {
    h = harness();
    const participant = h.device("participant");
    expect(participant.workshop.entries.some((e) => e.confidential)).toBe(false);
    expect(participant.workshop.entries).toHaveLength(9);
    expect(participant.suggestions(T1)).toEqual([]);
    h.mount(participant, "board");
    expect($$(".note-conf")).toHaveLength(0);
    expect($$('#view-board [data-act="edit"], #view-board [data-act="star"]')).toHaveLength(0);
    expect($$(".note-star")).toHaveLength(1);
  });

  it("can read every view but change nothing", () => {
    h = harness();
    const participant = h.device("participant");
    const handle = h.mount(participant, "log");
    expect(text("#log-locked-h")).toBe("Logging is for the table’s scribe");
    expect($maybe("#compose-form")).toBeNull();

    click('.tab[data-view="setup"]');
    expect(disabled("#f-client")).toBe(true);
    expect($$("#view-setup input").every((i) => (i as HTMLInputElement).disabled)).toBe(true);
    expect($maybe('[data-act="import"]')).toBeNull();
    expect($maybe('[data-act="new-ws"]')).toBeNull();

    click('.tab[data-view="spotlight"]');
    expect($maybe("#sp-draw")).toBeNull();
    press(" ");
    expect(participant.workshop.spotlights[T1]?.current ?? null).toBeNull();

    click('.tab[data-view="harvest"]');
    expect($maybe('[data-act="import"]')).toBeNull();
    expect(handle.api.exportMarkdown({ conf: true })).not.toContain("overtime");
    expect(handle.api.exportCsv({ conf: true })).not.toContain("rejects about a third");
    expect(participant.workshop.tables.map((t) => t.id)).toEqual([T1, T2, T3]);
  });
});
