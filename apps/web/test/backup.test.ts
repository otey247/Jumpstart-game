// @vitest-environment happy-dom
// The offline companion's backup format: download, round trip, import as a new workshop, and merge.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_LIMITS,
  BACKUP_MAX_BYTES,
  BACKUP_MESSAGES,
  fromOfflineBackup,
  toOfflineBackup,
  type OfflineWorkshop,
} from "@gt/model";
import { GAME } from "@gt/content";
import { LocalStore } from "../src/store/local-store.ts";
import { seedDocs } from "../src/store/seed.ts";
import { isolated, plain, sentenceHtml } from "../src/companion/basics.ts";
import { handleImportText, mergeMessage } from "../src/companion/importer.ts";
import { $, WID, click, harness, settle, text, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => {
  h.destroy();
  vi.restoreAllMocks();
});

const GAME_ID = { name: GAME.game.name, version: GAME.game.version };

/** A backup with one table more than the format allows. */
const TOO_MANY_TABLES = JSON.stringify({
  entries: [],
  tables: Array.from({ length: BACKUP_LIMITS.tables + 1 }, () => ({})),
});

/** Strip what a round trip may legitimately renumber or restamp. */
const core = (w: OfflineWorkshop) => ({
  client: w.client,
  date: w.date,
  session: w.session,
  challenge: w.challenge,
  tables: w.tables.map((t) => ({ id: t.id, name: t.name, players: t.players, useCase: t.useCase })),
  entries: [...w.entries].sort((a, b) => (a.id < b.id ? -1 : 1)),
});

describe("backups", () => {
  it("round-trips a workshop through toOfflineBackup and fromOfflineBackup", () => {
    h = harness();
    const store = h.device("facilitator");
    const backup = toOfflineBackup(store.workshop, GAME_ID, h.clock.t);
    expect(backup).toMatchObject({ format: "ground-truth-companion", version: 1, game: GAME_ID });
    const back = fromOfflineBackup(JSON.stringify(backup));
    expect(core(back)).toEqual(core(backup.workshop));
    expect(back.entries).toHaveLength(11);
    expect(back.spotlight?.table).toBe(store.workshop.tables[0]?.id);

    // Loaded the way the server stores a workshop, it materializes to the same workshop.
    const again = new LocalStore({
      workshopId: "ws_again",
      grant: { workshopId: "ws_again", role: "facilitator", tableIds: [], archived: false },
      principal: { id: "p_again", name: "", role: "facilitator", tableIds: [], tableId: null },
      states: seedDocs("ws_again", { ...back, id: "ws_again" }),
    });
    expect(core(toOfflineBackup(again.workshop, GAME_ID, h.clock.t).workshop)).toEqual(core(backup.workshop));
    again.destroy();
  });

  it("downloads the backup from Harvest", async () => {
    h = harness();
    const store = h.device("facilitator");
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blobs.push(b as Blob);
      return "blob:backup";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clicks: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    });
    h.mount(store, "harvest");
    click('[data-act="dl-json"]');
    expect(clicks).toEqual([`ground-truth-northwind-health-${store.workshop.date}-backup.json`]);
    const back = fromOfflineBackup(await blobs[0]!.text());
    expect(core(back)).toEqual(core(toOfflineBackup(store.workshop, GAME_ID, h.clock.t).workshop));
    expect(text("#toasts")).toContain("Downloaded ground-truth-northwind-health");
  });

  it("imports a backup as a new workshop and opens it", async () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "harvest");
    const backup = toOfflineBackup({ ...store.workshop, client: "Fabrikam Clinics" }, GAME_ID, h.clock.t);
    const done = handleImportText(JSON.stringify(backup));
    await settle();
    expect(($("#modal") as HTMLDialogElement).open).toBe(true);
    click('#modal [data-choice="new"]');
    await done;
    expect(h.navigations).toHaveLength(1);
    const id = /^\/w\/([^/]+)\/setup$/.exec(h.navigations[0]!)?.[1];
    expect(id).toBeTruthy();
    expect(id).not.toBe(WID);
    const imported = h.workspace.copy(id!)!.workshop;
    expect(imported.client).toBe("Fabrikam Clinics");
    expect(imported.entries).toHaveLength(11);
  });

  it("merges a backup into this workshop, adding only notes it doesn't have", async () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "harvest");
    const other = toOfflineBackup(store.workshop, GAME_ID, h.clock.t);
    other.workshop.entries = [
      ...other.workshop.entries.slice(0, 2),
      { ...other.workshop.entries[0]!, id: "e_from_other_device", text: "Logged on the other laptop." },
    ];
    const done = handleImportText(JSON.stringify(other));
    await settle();
    click('#modal [data-choice="merge"]');
    await done;
    h.flush();
    expect(store.workshop.entries).toHaveLength(12);
    expect(store.workshop.entries.find((e) => e.id === "e_from_other_device")?.text).toBe(
      "Logged on the other laptop.",
    );
    expect(text("#toasts")).toContain("Merged 1 note into Northwind Health");
  });

  it("says which notes in the file the workshop already had, and that they weren't changed", async () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "harvest");
    // A file of changes a scribe's device couldn't save: an edit to a note the workshop has, and a new player.
    const file = toOfflineBackup(store.workshop, GAME_ID, h.clock.t);
    const edited = { ...file.workshop.entries[0]!, text: "Edited on the scribe's laptop while it was offline." };
    file.workshop.entries = [edited];
    file.workshop.tables = file.workshop.tables.map((t, i) =>
      i === 0 ? { ...t, players: [...t.players, "Noor"] } : t,
    );
    const before = store.workshop.entries.find((e) => e.id === edited.id)!.text;
    const done = handleImportText(JSON.stringify(file));
    await settle();
    click('#modal [data-choice="merge"]');
    await done;
    h.flush();
    expect(store.workshop.entries.find((e) => e.id === edited.id)?.text, "a merge only adds").toBe(before);
    const said = text("#toasts");
    expect(said).not.toContain("Merged 0 notes");
    expect(said).toBe(
      "No notes were added to Northwind Health. 1 note in the file is already in this workshop and wasn't changed. " +
        "It differs from the file: make that change again by hand. Players in the file weren't applied.",
    );
    // Four sentences take longer to read than the three seconds a short toast stays: this one is still there
    // after ten, and gone within half a minute.
    h.advance(10_000);
    expect(text("#toasts")).toBe(said);
    h.advance(20_000);
    expect(text("#toasts")).toBe("");
  });

  it("words the result of a merge for what was added, left alone, and not applied", () => {
    h = harness();
    const here = h.device("facilitator").workshop;
    const same = toOfflineBackup(here, GAME_ID, h.clock.t).workshop;
    // The words, as a person reads them. The sentence itself marks the workshop's name as a typed value, so the
    // toast shows it in its own direction.
    const say = (r: { added: number; skipped: number }, file: OfflineWorkshop = same): string =>
      plain(mergeMessage({ ...r, tables: 0 }, file, here));
    expect(mergeMessage({ added: 2, skipped: 0, tables: 0 }, same, here)).toBe(
      `Merged 2 notes into ${isolated("Northwind Health")}.`,
    );
    expect(sentenceHtml(mergeMessage({ added: 2, skipped: 0, tables: 0 }, same, here))).toBe(
      "Merged 2 notes into <bdi>Northwind Health</bdi>.",
    );
    expect(say({ added: 2, skipped: 0 })).toBe("Merged 2 notes into Northwind Health.");
    expect(say({ added: 1, skipped: 2 })).toBe(
      "Merged 1 note into Northwind Health. 2 notes in the file are already in this workshop and weren't changed.",
    );
    // The same file merged twice: nothing differs, so nothing is left to do by hand.
    expect(say({ added: 0, skipped: 11 })).toBe(
      "No notes were added to Northwind Health. 11 notes in the file are already in this workshop and weren't changed.",
    );
    const two = same.entries.slice(0, 2).map((e) => ({ ...e, text: `${e.text} (edited)` }));
    expect(say({ added: 0, skipped: 2 }, { ...same, entries: two })).toBe(
      "No notes were added to Northwind Health. 2 notes in the file are already in this workshop and weren't changed. " +
        "They differ from the file: make those changes again by hand.",
    );
    const table = { ...same.tables[0]!, useCase: [["Intake"], ["A different use case"]] };
    expect(say({ added: 1, skipped: 0 }, { ...same, client: "Renamed", tables: [table] })).toBe(
      "Merged 1 note into Northwind Health. Use cases and workshop details in the file weren't applied.",
    );
    // A table the merge added brings its players and use case: nothing of it is left out.
    const added = { id: "t_new", name: "Loading dock", players: ["Ari"], useCase: [["Receiving"]] };
    expect(say({ added: 1, skipped: 0 }, { ...same, tables: [...same.tables, added] })).toBe(
      "Merged 1 note into Northwind Health.",
    );
    expect(mergeMessage({ added: 1, skipped: 0, tables: 0 }, { ...same, client: "" }, { ...here, client: "" })).toBe(
      "Merged 1 note into this workshop.",
    );
  });

  it("refuses a file that isn't a backup, without importing anything", async () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "harvest");
    await handleImportText("{ not json");
    expect(text("#toasts")).toContain(BACKUP_MESSAGES.notJson);
    await handleImportText(JSON.stringify({ hello: "world" }));
    expect(text("#toasts")).toContain(BACKUP_MESSAGES.notBackup);
    expect(h.workspace.list()).toHaveLength(1);
    expect(($("#modal") as HTMLDialogElement).open).toBe(false);
  });

  it("offers a scribe neither import choice", async () => {
    h = harness();
    const store = h.device("scribe");
    h.mount(store, "harvest");
    await handleImportText(JSON.stringify(toOfflineBackup(store.workshop, GAME_ID, h.clock.t)));
    expect(($("#modal") as HTMLDialogElement).open).toBe(false);
    expect(h.workspace.list()).toHaveLength(1);
  });

  it("refuses a backup too large to import with what a workshop on this device can hold", async () => {
    h = harness();
    h.mount(h.device("facilitator"), "harvest");
    await handleImportText(TOO_MANY_TABLES);
    expect(text("#toasts")).toContain(BACKUP_MESSAGES.tooLarge);
    expect(h.workspace.list()).toHaveLength(1);
  });

  it("refuses a backup too large to import with what a workshop on the server can hold, in a hosted view", async () => {
    h = harness();
    const store = h.device("facilitator");
    Object.defineProperty(store, "mode", { value: "hosted" });
    h.mount(store, "harvest");
    const hosted = "That backup is too large to import. A workshop can have up to 50 tables and 15,000 notes.";
    await handleImportText(TOO_MANY_TABLES);
    expect(text("#toasts")).toContain(hosted);
    expect(text("#toasts")).not.toContain("200 tables");

    // A file larger than any import reads is refused before it is read, with the same limits.
    $("#toasts").replaceChildren();
    let read = false;
    const file = { size: BACKUP_MAX_BYTES + 1, text: async () => ((read = true), "{}") };
    const input = $("#import-file") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(read).toBe(false);
    expect(text("#toasts")).toContain(hosted);
    expect(text("#toasts")).not.toContain("200 tables");
    expect(h.workspace.list()).toHaveLength(1);
  });
});
