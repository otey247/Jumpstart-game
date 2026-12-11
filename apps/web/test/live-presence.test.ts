// @vitest-environment happy-dom
// Who is here: linked devices see each other in presence(), one entry per person, with their role, table, and
// open view; the companion header shows them by initials with a list behind them, Setup counts them per table,
// and the account control names the person and signs them out (or lets a guest leave).

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@gt/model";
import { signOut } from "../src/app/session.ts";
import { initials, roleCounts, sortPeople } from "../src/companion/people.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { StoreError, type PresenceEntry } from "../src/store/types.ts";
import { $, $$, T1, T2, T3, WID, click, harness, press, settle, text, type Harness } from "./helpers.ts";

// Signing out ends a hosted session; here it only records the call. (The real module is not loaded: it and the
// companion import each other.)
vi.mock("../src/app/session.ts", () => ({
  SIGNED_OUT_PATH: "/signed-out",
  signOut: vi.fn(() => Promise.resolve()),
  hostedHub: vi.fn(),
  hostedStores: vi.fn(),
  unsyncedStores: vi.fn(() => []),
  downloadUnsynced: vi.fn(),
  confirmLeavingUnsynced: vi.fn(() => Promise.resolve(true)),
  clearDevice: vi.fn(() => Promise.resolve()),
}));

let h: Harness;
afterEach(() => {
  h.destroy();
  vi.mocked(signOut).mockClear();
});

/** Open a device for a named person. Scribes write the table given (the first by default). */
function person(
  role: Role,
  name: string,
  opts: { id?: string; tableId?: string | null; tableIds?: string[]; deviceId?: string } = {},
): LocalStore {
  const tableIds = opts.tableIds ?? (role === "scribe" ? [opts.tableId ?? T1] : []);
  const tableId = opts.tableId !== undefined ? opts.tableId : role === "participant" ? T1 : null;
  return h.workspace.open(
    WID,
    { role, tableIds, archived: false },
    { id: opts.id ?? `p_${name.toLowerCase().replace(/[^a-z]+/g, "_")}`, name, role, tableIds, tableId },
    opts.deviceId ? { deviceId: opts.deviceId } : {},
  );
}

const ids = (list: PresenceEntry[]): string[] => list.map((p) => p.id).sort();

describe("who is here, across linked devices", () => {
  it("lists each person once with their role, table, and open view, and tells everyone when it changes", () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    expect(sam.presence()).toEqual([
      { id: "p_sam_okafor", name: "Sam Okafor", role: "facilitator", tableId: null, view: null },
    ]);
    const events: PresenceEntry[][] = [];
    sam.on("presence", (list) => events.push(list));

    const rosa = person("scribe", "Rosa Diaz");
    expect(events).toHaveLength(1);
    const hana = person("participant", "Hana Ito", { tableId: T2 });
    hana.setPresenceView("participant");
    rosa.setPresenceView("log");
    expect(ids(sam.presence())).toEqual(["p_hana_ito", "p_rosa_diaz", "p_sam_okafor"]);
    expect(sam.presence().find((p) => p.id === "p_hana_ito")).toEqual({
      id: "p_hana_ito",
      name: "Hana Ito",
      role: "participant",
      tableId: T2,
      view: "participant",
    });
    expect(sam.presence().find((p) => p.id === "p_rosa_diaz")).toMatchObject({ tableId: T1, view: "log" });
    expect(ids(hana.presence())).toEqual(ids(sam.presence()));

    // The same person on a second device is still one person.
    const again = person("scribe", "Rosa Diaz");
    expect(sam.presence().filter((p) => p.id === "p_rosa_diaz")).toHaveLength(1);
    again.destroy();

    const before = events.length;
    hana.destroy();
    expect(events.length).toBe(before + 1);
    expect(ids(sam.presence())).toEqual(["p_rosa_diaz", "p_sam_okafor"]);
    // Nothing changed, nothing to say.
    rosa.setPresenceView("log");
    expect(events.length).toBe(before + 1);
  });

  it("lets a participant pick their table, and no one else", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const ivo = person("participant", "Ivo Petrov", { tableId: null });
    expect(sam.presence().find((p) => p.id === "p_ivo_petrov")?.tableId).toBeNull();
    await ivo.setMyTable(T3);
    expect(ivo.principal.tableId).toBe(T3);
    expect(sam.presence().find((p) => p.id === "p_ivo_petrov")?.tableId).toBe(T3);
    await expect(ivo.setMyTable("t_nowhere")).rejects.toMatchObject({ code: "missing" });
    await expect(sam.setMyTable(T1)).rejects.toBeInstanceOf(StoreError);
  });
});

describe("people in words", () => {
  const list: PresenceEntry[] = [
    { id: "p_c", name: "Omar Haddad", role: "participant", tableId: T3, view: null },
    { id: "p_b", name: "Rosa Diaz", role: "scribe", tableId: T1, view: null },
    { id: "p_a", name: "Ana Lima", role: "participant", tableId: T1, view: null },
    { id: "p_me", name: "Sam Okafor", role: "facilitator", tableId: null, view: null },
  ];

  it("puts you first, then facilitators, scribes, and participants by name", () => {
    expect(sortPeople(list, "p_me").map((p) => p.name)).toEqual(["Sam Okafor", "Rosa Diaz", "Ana Lima", "Omar Haddad"]);
  });

  it("uses first and last initials, and counts roles without zeros", () => {
    expect(initials("Mary Ann van der Berg")).toBe("MB");
    expect(initials("Cher")).toBe("C");
    expect(initials("  ")).toBe("?");
    expect(roleCounts(list.slice(0, 3))).toBe("1 scribe · 2 participants");
    expect(roleCounts([list[0]!])).toBe("1 participant · no scribe");
  });
});

describe("the companion header", () => {
  function room(): LocalStore {
    const sam = person("facilitator", "Sam Okafor");
    h.mount(sam, "log");
    person("scribe", "Rosa Diaz", { tableId: T1 }).setPresenceView("log");
    person("scribe", "Kenji Mori", { tableId: T2 }).setPresenceView("spotlight");
    person("participant", "Ana Lima", { tableId: T1 });
    person("participant", "Hana Ito", { tableId: T1 });
    person("participant", "Ivo Petrov", { tableId: T2 });
    person("participant", "Lea Novak", { tableId: T2 });
    person("participant", "Omar Haddad", { tableId: T3 });
    return sam;
  }

  it("shows who is here by initials, six at most, with the full list behind them", () => {
    h = harness();
    // A device that cannot see the room shows no one.
    h.mount(h.workspace.copy(WID)!, "log");
    expect($("#people-btn").hidden).toBe(true);
    h.destroy();

    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    h.mount(sam, "log");
    expect($("#people-btn").getAttribute("aria-label")).toBe("1 person here. Show who");
    h.destroy();

    h = harness();
    room();
    const btn = $("#people-btn");
    expect(btn.hidden).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("8 people here. Show who");
    expect($$(".avs-wide .av", btn).map((a) => a.textContent)).toEqual(["SO", "KM", "RD", "AL", "HI", "+3"]);
    expect($$(".avs-narrow .av", btn).map((a) => a.textContent)).toEqual(["SO", "KM", "+6"]);

    click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const panel = $("#people-panel");
    expect(panel.hidden).toBe(false);
    expect(text("#people-h")).toBe("Here now 8 people");
    expect($$(".people-list .people-text", panel).map((li) => li.textContent?.replace(/\s+/g, " "))).toEqual([
      "Sam Okafor (you) Facilitator",
      "Kenji Mori Scribe · Billing",
      "Rosa Diaz Scribe · Front desk",
      "Ana Lima Participant · Front desk",
      "Hana Ito Participant · Front desk",
      "Ivo Petrov Participant · Billing",
      "Lea Novak Participant · Billing",
      "Omar Haddad Participant · Care team",
    ]);
    expect(document.activeElement).toBe(panel);
    press("Escape");
    expect(panel.hidden).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(btn);
  });

  it("follows people arriving and leaving, and counts them on Setup's table rows", () => {
    h = harness();
    const sam = room();
    click('.tab[data-view="setup"]');
    expect($$(".trow-here").map((el) => el.textContent?.trim())).toEqual([
      "3 people here: 1 scribe · 2 participants",
      "3 people here: 1 scribe · 2 participants",
      "1 person here: 1 participant · no scribe",
    ]);
    const late = person("participant", "Zoe Quinn", { tableId: T3 });
    expect($("#people-btn").getAttribute("aria-label")).toBe("9 people here. Show who");
    expect($$(".trow-here")[2]?.textContent?.trim()).toBe("2 people here: 2 participants · no scribe");
    late.destroy();
    expect($("#people-btn").getAttribute("aria-label")).toBe("8 people here. Show who");
    // The header tells the room which view this device has open.
    expect(sam.presence().find((p) => p.id === "p_sam_okafor")?.view).toBe("setup");
    click('.tab[data-view="board"]');
    expect(sam.presence().find((p) => p.id === "p_sam_okafor")?.view).toBe("board");
  });
});

describe("the account control", () => {
  it("names the person, links facilitators to the control room, and signs staff out", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    h.mount(sam, "log");
    expect($("#room-link").hidden).toBe(false);
    expect($("#room-link").getAttribute("href")).toBe(`/w/${WID}/room`);
    const btn = $("#acct-btn");
    expect(btn.getAttribute("aria-label")).toBe("You: Sam Okafor, Facilitator");
    click(btn);
    expect(text("#acct-h")).toBe("Sam Okafor");
    expect(text("#acct-panel")).toContain("Facilitator");
    expect($(".acct-room").getAttribute("href")).toBe(`/w/${WID}/room`);
    const out = $('#acct-panel [data-act="sign-out"]');
    expect(out.textContent?.trim()).toBe("Sign out");
    click(out);
    expect(signOut).toHaveBeenCalledTimes(1);

    vi.mocked(signOut).mockRejectedValueOnce(new Error("You can't sign out while offline. Connect, then try again."));
    click(btn);
    click('#acct-panel [data-act="sign-out"]');
    await settle();
    expect(text("#toasts")).toContain("You can't sign out while offline. Connect, then try again.");
  });

  it("lets a scribe who joined with a code leave the workshop, and hides the control room link", () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz", { tableId: T2, tableIds: [T2] });
    h.mount(rosa, "log");
    expect($("#room-link").hidden).toBe(true);
    click("#acct-btn");
    expect(text("#acct-panel")).toContain("Scribe · Billing");
    expect(text('#acct-panel [data-act="sign-out"]')).toBe("Leave the workshop");
    click('#acct-panel [data-act="sign-out"]');
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});
