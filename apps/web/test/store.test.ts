// @vitest-environment happy-dom
// The store seam, on LocalStore: the touch and absorb loop, coalesced change events, refused changes, the tables
// registry with its pending states, the live document, suggestions, and the workshops a store lists.

import { afterEach, describe, expect, it, vi } from "vitest";
import { newId, normalizeEntry, nowIso, type Entry } from "@gt/model";
import { ManualFrames } from "../src/store/emitter.ts";
import { LocalStore } from "../src/store/local-store.ts";
import { LocalWorkspace } from "../src/store/local-workspace.ts";
import { seedStates } from "../src/store/seed.ts";
import { StoreError } from "../src/store/types.ts";
import { LOCK_TEXT, REACTIVATED_TEXT } from "../src/companion/locks.ts";
import { RENDER } from "../src/companion/state.ts";
import { $, $$, T1, T2, T3, WID, click, fill, harness, settle, text, value, type Harness } from "./helpers.ts";

let h: Harness | null = null;
afterEach(() => {
  h?.destroy();
  h = null;
  vi.useRealTimers();
});

const note = (store: LocalStore, fields: Partial<Entry>): Entry => {
  const e = normalizeEntry({
    id: newId("e"),
    at: nowIso(store.serverNow()),
    session: store.workshop.session,
    table: T1,
    type: "answer",
    outcome: "answered",
    source: "log",
    card: "W1",
    lens: "workflow",
    text: "A note",
    ...fields,
  })!;
  store.workshop.entries.push(e);
  return e;
};

describe("touch and absorb", () => {
  it("writes local edits at once and announces remote ones once per frame", () => {
    h = harness();
    const a = h.device("facilitator", { id: "p_a" });
    const b = h.device("facilitator", { id: "p_b" });
    const changes = { a: 0, b: 0 };
    a.on("change", () => (changes.a += 1));
    b.on("change", () => (changes.b += 1));
    const e = note(a, { text: "One" });
    a.touch();
    note(a, { text: "Two" });
    a.touch();
    a.workshop.client = "Northwind Health Partners";
    a.touch();
    expect(b.workshop.entries.find((x) => x.id === e.id)?.text).toBe("One");
    expect(b.workshop.client).toBe("Northwind Health Partners");
    expect(changes).toEqual({ a: 0, b: 0 });
    expect(h.frames.pending).toBe(1);
    h.flush();
    expect(changes).toEqual({ a: 0, b: 1 });
  });

  it("keeps a local edit made after a remote one: nothing reverts", () => {
    h = harness();
    const a = h.device("facilitator", { id: "p_a" });
    const b = h.device("facilitator", { id: "p_b" });
    const fax = (s: LocalStore) => s.workshop.entries.find((x) => x.id === "e_sample_fax")!;
    fax(a).text = "From A";
    a.touch();
    fax(b).starred = true;
    b.touch();
    expect(fax(a)).toMatchObject({ text: "From A", starred: true });
    expect(fax(b)).toMatchObject({ text: "From A", starred: true });
  });

  it("reports a refused change and puts the workshop back in step", () => {
    h = harness();
    const scribe = h.device("scribe");
    const seen: string[] = [];
    scribe.on("rejected", (r) => seen.push(...r.map((x) => x.reason)));
    const claims = scribe.workshop.entries.find((x) => x.id === "e_sample_claims")!;
    claims.text = "Not mine to change";
    const result = scribe.touch();
    expect(result.rejected.map((r) => r.reason)).toEqual(seen);
    expect(seen.length).toBeGreaterThan(0);
    expect(scribe.workshop.entries.find((x) => x.id === "e_sample_claims")?.text).toBe(
      "Claims are checked by hand against each payer's rules.",
    );
    expect(h.frames.pending).toBe(1);
  });
});

describe("the tables registry", () => {
  it("shows an added table at once, as adding, and keeps it through remote changes until the registry has it", async () => {
    vi.useFakeTimers();
    const frames = new ManualFrames();
    const ws = new LocalWorkspace({ frames, registryLatencyMs: 500 });
    ws.seed("sample", WID, { tableIds: [T1, T2, T3] });
    const a = ws.open(
      WID,
      { role: "facilitator", tableIds: [], archived: false },
      { id: "p_a", name: "A", role: "facilitator", tableIds: [], tableId: null },
    );
    const b = ws.open(
      WID,
      { role: "facilitator", tableIds: [], archived: false },
      { id: "p_b", name: "B", role: "facilitator", tableIds: [], tableId: null },
    );
    const registry: string[] = [];
    a.on("registry", ({ tableId }) => registry.push(tableId));
    const added = a.addTable("Pharmacy");
    const id = a.workshop.tables.at(-1)!.id;
    expect(a.workshop.tables.at(-1)).toMatchObject({ name: "Pharmacy", position: 3 });
    expect(a.pendingTable(id)).toBe("adding");
    expect(registry).toEqual([id]);
    // A remote edit lands while the request is on its way: the pending table doesn't flicker away.
    note(b, { text: "Meanwhile" });
    b.touch();
    expect(a.workshop.tables.some((t) => t.id === id)).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    const table = await added;
    expect(table).toMatchObject({ id, name: "Pharmacy" });
    expect(a.pendingTable(id)).toBeNull();
    expect(b.workshop.tables.map((t) => t.name)).toEqual(["Front desk", "Billing", "Care team", "Pharmacy"]);
    ws.destroy();
  });

  it("sends the newest name when renamed on every keystroke", async () => {
    vi.useFakeTimers();
    const ws = new LocalWorkspace({ frames: new ManualFrames(), registryLatencyMs: 200 });
    ws.seed("sample", WID, { tableIds: [T1, T2, T3] });
    const a = ws.open(
      WID,
      { role: "facilitator", tableIds: [], archived: false },
      { id: "p_a", name: "A", role: "facilitator", tableIds: [], tableId: null },
    );
    const done = ["B", "Bi", "Bil", "Billing desk"].map((n) => a.renameTable(T2, n));
    expect(a.workshop.tables.find((t) => t.id === T2)?.name).toBe("Billing desk");
    expect(a.pendingTable(T2)).toBe("renaming");
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(done);
    expect(ws.copy(WID)!.workshop.tables.find((t) => t.id === T2)?.name).toBe("Billing desk");
    expect(a.pendingTable(T2)).toBeNull();
    ws.destroy();
  });

  it("moves, removes, and refuses to remove the last table", async () => {
    h = harness();
    const a = h.device("facilitator");
    await a.moveTable(T3, -1);
    expect(a.workshop.tables.map((t) => t.id)).toEqual([T3, T1, T2]);
    await a.removeTable(T2);
    expect(a.workshop.tables.map((t) => t.id)).toEqual([T3, T1]);
    expect(a.workshop.entries.some((e) => e.table === T2)).toBe(false);
    await a.removeTable(T3);
    await expect(a.removeTable(T1)).rejects.toMatchObject({ code: "last-table" });
  });

  it("is for facilitators only", async () => {
    h = harness();
    const scribe = h.device("scribe");
    await expect(scribe.addTable("Mine")).rejects.toBeInstanceOf(StoreError);
    await expect(scribe.renameTable(T1, "Mine")).rejects.toMatchObject({ code: "forbidden" });
    expect(scribe.workshop.tables.map((t) => t.name)).toEqual(["Front desk", "Billing", "Care team"]);
  });

  it("puts the table back when the registry refuses", async () => {
    h = harness();
    const a = h.device("facilitator");
    a.failRegistry = true;
    await expect(a.renameTable(T1, "Reception")).rejects.toMatchObject({ code: "failed" });
    expect(a.workshop.tables.find((t) => t.id === T1)?.name).toBe("Front desk");
    expect(a.pendingTable(T1)).toBeNull();
  });

  it("shows pending states in Setup without flicker", async () => {
    h = harness();
    const a = h.device("facilitator");
    h.mount(a, "setup");
    click('[data-act="add-table"]');
    const rows = $$(".trow");
    expect(rows).toHaveLength(4);
    expect(text(".trow:last-child .trow-status")).toBe("Adding the table…");
    expect(document.activeElement).toBe($('.trow:last-child [data-bind="table-name"]'));
    await settle();
    h.flush();
    expect($$(".trow")).toHaveLength(4);
    expect($$(".trow-status")).toHaveLength(0);
    const field = $(`#tn-${T2}`);
    fill(field, "Billing office");
    h.flush();
    expect(value(`#tn-${T2}`)).toBe("Billing office");
    expect(text(`.trow[data-table="${T2}"] .trow-status`)).toBe("Saving the name…");
    expect(document.activeElement).toBe(field);
    await settle();
    h.flush();
    expect($$(".trow-status")).toHaveLength(0);
    expect(document.activeElement, "the name field being typed in is never replaced").toBe(field);
    expect(value(`#tn-${T2}`)).toBe("Billing office");
    expect(h.workspace.copy(WID)!.workshop.tables.find((t) => t.id === T2)?.name).toBe("Billing office");
  });

  it("renders a table move or a typed name once per frame, not once per table or per answer", async () => {
    h = harness();
    const a = h.device("facilitator");
    h.mount(a, "setup");
    await settle();
    h.flush();
    const render = RENDER.setup!;
    let renders = 0;
    RENDER.setup = () => {
      renders += 1;
      render();
    };
    try {
      // Moving a table down renumbers two tables: one render for the click, one when the registry answers.
      click(`[data-act="move-table"][data-id="${T1}"][data-dir="1"]`);
      expect(renders).toBe(1);
      await settle();
      expect(renders).toBe(1);
      h.flush();
      expect(renders).toBe(2);
      expect(a.workshop.tables.map((t) => t.id)).toEqual([T2, T1, T3]);
      expect($$(".trow-status")).toHaveLength(0);
      // Typing a name renders on the next frame, however many keys were pressed.
      const field = $(`#tn-${T3}`);
      for (const name of ["C", "Ca", "Car", "Care"]) fill(field, name);
      expect(renders).toBe(2);
      h.flush();
      expect(renders).toBe(3);
      await settle();
      h.flush();
      expect(renders).toBe(4);
      expect(document.activeElement).toBe(field);
    } finally {
      RENDER.setup = render;
    }
  });
});

describe("the live document, suggestions, and workshops", () => {
  it("lets facilitators post a banner and set the clock; others follow", () => {
    h = harness();
    const fac = h.device("facilitator");
    const participant = h.device("participant");
    const seen: Array<string | null> = [];
    participant.on("live", (l) => seen.push(l.banner?.text ?? null));
    expect(fac.setBanner("Back in five minutes")).toBe(true);
    expect(participant.live.banner).toMatchObject({ text: "Back in five minutes", by: "Facilitator" });
    expect(seen).toEqual(["Back in five minutes"]);
    expect(participant.setBanner("Hello")).toBe(false);
    expect(participant.setClock({ ...participant.live.clock })).toBe(false);
    expect(fac.setBanner(null)).toBe(true);
    expect(participant.live.banner).toBeNull();
  });

  it("delivers a participant's question to the table and records the decision", async () => {
    h = harness();
    const fac = h.device("facilitator");
    const participant = h.device("participant");
    const tableSuggestions: string[] = [];
    fac.on("suggestions", ({ tableId }) => tableSuggestions.push(tableId));
    await participant.submitSuggestion(T2, "find-out", "Which payer rejects the most?");
    const s = fac.suggestions(T2).find((x) => x.text === "Which payer rejects the most?")!;
    expect(s).toMatchObject({ kind: "find-out", name: "Participant", status: "new" });
    expect(tableSuggestions).toContain(T2);
    expect(participant.suggestions(T2)).toEqual([]);
    expect(fac.decideSuggestion(T2, s.id, { status: "dismissed" })).toBe(true);
    expect(fac.suggestions(T2).find((x) => x.id === s.id)?.status).toBe("dismissed");
    await expect(participant.submitSuggestion(T2, "parked", "   ")).rejects.toMatchObject({ code: "invalid" });
  });

  it("lists its one workshop and resets it in place of deleting", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 3, 15, 14) });
    const store = new LocalStore({
      workshopId: WID,
      grant: { workshopId: WID, role: "facilitator", tableIds: [], archived: false },
      principal: { id: "p_solo", name: "Solo", role: "facilitator", tableIds: [], tableId: null },
      states: seedStates(WID, "sample", { tableIds: [T1, T2, T3] }),
      frames: new ManualFrames(),
    });
    expect(store.mode).toBe("local");
    expect(store.status).toBe("local");
    expect(store.capabilities).toEqual({ createWorkshops: false, deleteWorkshop: true });
    const list = await store.listWorkshops();
    expect(list).toEqual([
      expect.objectContaining({ id: WID, client: "Northwind Health", notes: 11, href: `/w/${WID}/setup` }),
    ]);
    await expect(store.createWorkshop()).rejects.toMatchObject({ code: "unsupported" });
    expect(await store.deleteWorkshop()).toEqual({ href: null });
    expect(store.workshop.client).toBe("");
    expect(store.workshop.entries).toEqual([]);
    expect(store.workshop.tables).toHaveLength(1);
    expect(store.presence()).toEqual([]);
    store.destroy();
    expect(store.touch()).toEqual({ rejected: [] });
  });

  it("shows each connection state in the words people see", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "board");
    const shown: string[] = [text("#save-status")];
    for (const s of ["connecting", "live", "reconnecting", "offline", "session-ended"] as const) {
      store.simulateStatus(s);
      shown.push(text("#save-status"));
    }
    expect(shown).toEqual([
      "This device only",
      "Connecting",
      "Live",
      "Reconnecting",
      "Offline: saved on this device. It syncs when you're back online.",
      "Sign in again to sync",
    ]);
    h.advance(50);
    expect(text("#sr-status")).toBe("Sign in again to sync");
  });

  it("gives every state that is not spelled out in bold an icon beside its words", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "board");
    const icons: Record<string, boolean> = {};
    const see = (): void => {
      const el = $("#save-status");
      icons[el.dataset.status ?? ""] = el.querySelector("svg[aria-hidden='true']") !== null;
      expect(el.hasAttribute("aria-label")).toBe(false);
      expect(el.querySelector("span")?.textContent).toBe(el.textContent);
    };
    see();
    for (const s of ["connecting", "live", "reconnecting", "offline", "session-ended"] as const) {
      store.simulateStatus(s);
      see();
    }
    store.simulateStatus("live");
    store.simulateArchived(true);
    see();
    expect(icons).toEqual({
      local: true,
      connecting: true,
      live: true,
      archived: true,
      reconnecting: false,
      offline: false,
      "session-ended": false,
    });
    // "This device only" and "Connecting" each have their own picture, not the check mark that says Live.
    store.simulateArchived(false);
    const pictures = new Set<string>();
    for (const s of ["local", "connecting", "live"] as const) {
      store.simulateStatus(s);
      pictures.add($("#save-status svg").innerHTML);
    }
    expect(pictures.size).toBe(3);
  });

  it("says an archived workshop can only be read, in place of Live, and reads the change out once", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "board");
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Live");
    h.advance(50);
    expect(text("#sr-status")).toBe("");

    // Archived while it is open: the server reconnects every device on the way.
    store.simulateStatus("reconnecting");
    store.simulateArchived(true);
    expect(text("#save-status")).toBe("Reconnecting");
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Archived: read only");
    expect($("#save-status").dataset.status).toBe("archived");
    h.advance(50);
    expect(text("#sr-status")).toBe(LOCK_TEXT.archived);

    // Nothing new is read out while it stays archived, on any view.
    $("#sr-status").textContent = "";
    click('[data-view="log"]');
    click('[data-view="harvest"]');
    expect(text("#save-status")).toBe("Archived: read only");
    h.advance(50);
    expect(text("#sr-status")).toBe("");

    // A connection problem or an ended session comes first, and its end is read out as the status.
    store.simulateStatus("offline");
    expect(text("#save-status")).toBe("Offline: saved on this device. It syncs when you're back online.");
    store.simulateStatus("live");
    h.advance(50);
    expect(text("#sr-status")).toBe("Archived: read only");
    store.simulateStatus("session-ended");
    expect(text("#save-status")).toBe("Sign in again to sync");
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Archived: read only");

    // Reactivated: Live again, and screen readers hear that it can be changed.
    store.simulateStatus("reconnecting");
    store.simulateArchived(false);
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Live");
    expect($("#save-status").dataset.status).toBe("live");
    h.advance(50);
    expect(text("#sr-status")).toBe(REACTIVATED_TEXT);
  });

  it("does not read out that a workshop is archived when it was archived as it opened", () => {
    h = harness();
    const store = h.workspace.open(
      WID,
      { role: "facilitator", tableIds: [], archived: true },
      { id: "p_late", name: "Late", role: "facilitator", tableIds: [], tableId: null },
    );
    h.mount(store, "board");
    expect(text("#save-status")).toBe("Archived: read only");
    store.simulateStatus("connecting");
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Archived: read only");
    h.advance(50);
    expect(text("#sr-status")).toBe("");
  });

  it("does not read out that a workshop is archived when the page opened before its connection did", () => {
    h = harness();
    const store = h.workspace.open(
      WID,
      { role: "facilitator", tableIds: [], archived: true },
      { id: "p_early", name: "Early", role: "facilitator", tableIds: [], tableId: null },
    );
    // Still connecting as the page draws: archived is the first state the line settles on, not a change.
    store.simulateStatus("connecting");
    h.mount(store, "board");
    expect($("#save-status").dataset.status).toBe("connecting");
    store.simulateStatus("live");
    expect(text("#save-status")).toBe("Archived: read only");
    h.advance(50);
    expect(text("#sr-status")).toBe("");
  });

  it("tells a guest scribe whose session ended how to get back in: guests have no sign-in", () => {
    h = harness();
    const guest = h.device("scribe", { tableId: T1 });
    h.mount(guest, "log");
    guest.simulateStatus("session-ended");
    expect(text("#save-status")).toBe("Your session has ended. Ask the facilitator for a new code.");
    // The words are the status's own text: an aria-label on a plain span names nothing.
    expect($("#save-status").hasAttribute("aria-label")).toBe(false);
    h.advance(50);
    expect(text("#sr-status")).toBe("Your session has ended. Ask the facilitator for a new code.");
    // A staff scribe signs in again.
    const staff = h.device("scribe", { tableId: null, id: "p_staff_scribe" });
    h.mount(staff, "log");
    staff.simulateStatus("session-ended");
    expect(text("#save-status")).toBe("Sign in again to sync");
  });
});
