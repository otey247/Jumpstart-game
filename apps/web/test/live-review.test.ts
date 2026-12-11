// @vitest-environment happy-dom
// The live room views under the conditions a workshop brings: a round that runs out with nobody at the controls,
// Name it attempts at a table, a table removed while someone sits at it, and other people's changes arriving
// while someone works the page from the keyboard.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveClock,
  newId,
  normalizeEntry,
  nowIso,
  pauseClock,
  setClockPreset,
  setCustomClock,
  startClock,
  type Entry,
  type Role,
} from "@gt/model";
import { registerRoutes } from "../src/app/pages.ts";
import { Router } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $$, $maybe, T1, T2, T3, WID, click, fill, harness, settle, submit, text } from "./helpers.ts";
import type { Harness } from "./helpers.ts";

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

const MIN = 60_000;

let h: Harness | null = null;
let router: Router | null = null;
const cleanups: Array<() => void> = [];

afterEach(() => {
  router?.stop();
  router = null;
  cleanups.splice(0).forEach((fn) => fn());
  h?.destroy();
  h = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.title = "";
  history.replaceState(null, "", "/");
});

function person(role: Role, name: string, opts: { tableId?: string | null } = {}): LocalStore {
  const tableIds = role === "scribe" ? [opts.tableId ?? T1] : [];
  const tableId = opts.tableId !== undefined ? opts.tableId : role === "participant" ? T1 : null;
  return h!.workspace.open(
    WID,
    { role, tableIds, archived: false },
    { id: `p_${name.toLowerCase().replace(/[^a-z]+/g, "_")}`, name, role, tableIds, tableId },
  );
}

async function open(store: LocalStore, path: string): Promise<void> {
  cleanups.push(
    registerStoreProvider({ acquire: (wid) => (wid === WID ? { store, release: () => undefined } : null) }),
  );
  history.replaceState(null, "", path);
  router = registerRoutes(new Router(document.getElementById("app")!));
  router.start();
  await settle();
}

/** A note a scribe logs on their own device. */
function logNote(store: LocalStore, fields: Partial<Entry>): Entry {
  const e = normalizeEntry({
    id: newId("e"),
    at: nowIso(h!.clock.t),
    session: store.workshop.session,
    table: T1,
    type: "answer",
    outcome: "answered",
    source: "log",
    text: "A note.",
    ...fields,
  })!;
  store.workshop.entries.push(e);
  store.touch();
  return e;
}

const inner = (el: Element, selector: string): string =>
  (el.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
const tile = (tableId: string): HTMLElement => $(`.rtile[data-table="${tableId}"]`);
const actions = (): string[] => $$("#rc-actions button").map((b) => b.id);
const presetsOff = (): boolean[] => $$('#rcp-group [role="radio"]').map((b) => (b as HTMLButtonElement).disabled);
const focused = (): string => {
  const a = document.activeElement as HTMLElement | null;
  return a && a !== document.body ? a.id || a.dataset.act || a.tagName : "body";
};
const shown = (): string[] =>
  $$(".pv-panel, .pv-pick")
    .filter((p) => !p.hidden)
    .map((p) => p.id);

/** Everything written into a live region from now on, in order: a later message can hide an earlier one. */
function heard(id: string): string[] {
  const box = document.getElementById(id)!;
  let proto: object | null = box;
  let desc: PropertyDescriptor | undefined;
  while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, "textContent"))) proto = Object.getPrototypeOf(proto);
  const said: string[] = [];
  Object.defineProperty(box, "textContent", {
    configurable: true,
    get(this: Node) {
      return desc!.get!.call(this) as string;
    },
    set(this: Node, v: string) {
      if (v) said.push(v);
      desc!.set!.call(this, v);
    },
  });
  return said;
}

describe("a round that runs out on its own", () => {
  it("starts the next round from Time's up", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    await open(sam, `/w/${WID}/room`);
    // Started 26 minutes ago and never ended by hand: the 25-minute round is over.
    sam.setClock(startClock(sam.live.clock, h.clock.t - 26 * MIN));
    h.advance(300);
    expect(text("#rc-phase")).toBe("Time's up");
    expect(actions()[0]).toBe("rc-start");
    expect(text("#rc-start")).toBe("Start round 2");

    click("#rc-start");
    expect(rosa.live.clock).toMatchObject({ status: "running", round: 2 });
    expect(text("#rc-phase")).toBe("Round 2");
    expect(text("#rc-time")).toBe("25:00");
    h.advance(100);
    expect(text("#sr-status")).toBe("The round has started.");
  });

  it("lets the round change between rounds, without bringing the last one back", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    await open(sam, `/w/${WID}/room`);
    // A lightning round started 11 minutes ago has run its 10 minutes.
    sam.setClock(startClock(setClockPreset(sam.live.clock, "lightning"), h.clock.t - 11 * MIN));
    h.advance(300);
    expect(text("#rc-phase")).toBe("Time's up");
    expect(presetsOff().every((off) => !off)).toBe(true);
    expect($maybe("#rcp-hint")).toBeNull();

    // The standard round is 25 minutes: the lightning round that just ended stays over.
    click("#rcp-standard");
    expect(rosa.live.clock.preset).toBe("standard");
    expect(deriveClock(rosa.live.clock, h.clock.t).ended).toBe(true);
    expect(text("#rc-phase")).toBe("Time's up");
    h.advance(1000);
    expect(text("#rc-phase")).toBe("Time's up");

    click("#rc-start");
    expect(rosa.live.clock).toMatchObject({ status: "running", round: 2, durationMs: 25 * MIN });
    expect(text("#rc-time")).toBe("25:00");
  });

  it("takes a custom length between rounds, without bringing the last one back", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    await open(sam, `/w/${WID}/room`);
    sam.setClock(startClock(setClockPreset(sam.live.clock, "lightning"), h.clock.t - 11 * MIN));
    h.advance(300);
    expect(text("#rc-phase")).toBe("Time's up");

    click("#rcp-custom");
    fill("#rc-len", "40");
    fill("#rc-at", "30");
    submit("#rc-custom");
    expect(rosa.live.clock).toMatchObject({ durationMs: 40 * MIN, callAtMs: 30 * MIN });
    expect(deriveClock(rosa.live.clock, h.clock.t).ended).toBe(true);
    h.advance(1000);
    expect(text("#rc-phase")).toBe("Time's up");

    click("#rc-start");
    expect(rosa.live.clock).toMatchObject({ status: "running", round: 2, durationMs: 40 * MIN });
    expect(text("#rc-time")).toBe("40:00");
  });

  it("offers one more minute after time runs out, and counts it down", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam, `/w/${WID}/room`);
    sam.setClock(startClock(sam.live.clock, h.clock.t - 25 * MIN - 5000));
    h.advance(300);
    expect(text("#rc-phase")).toBe("Time's up");
    expect(actions()).toEqual(["rc-start", "rc-minute", "rc-reset"]);
    click("#rc-minute");
    expect(text("#rc-phase")).toBe("Final lap");
    expect(text("#rc-time")).toBe("1:00");

    // A round ended by hand is over: there is nothing to add to.
    click("#rc-end");
    expect(actions()).toEqual(["rc-start", "rc-reset"]);
  });
});

describe("a round whose time is called from its first minute", () => {
  it("says the time call once, as the round starts", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    const said = heard("sr-timer");
    sam.setClock(startClock(setCustomClock(sam.live.clock, { durationMs: 10 * MIN, callAtMs: 0 }), h.clock.t));
    h.advance(300);
    expect(text("#pv-clock-phase")).toBe("Final lap");
    expect(said).toEqual(["Time is called. Final lap."]);
    h.advance(5000);
    expect(said).toEqual(["Time is called. Final lap."]);
  });
});

describe("the control room counts what the board counts", () => {
  it("leaves Name it attempts out of a table's counts and newest notes", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz", { tableId: T1 });
    await open(sam, `/w/${WID}/room`);
    const zones = (): string[] => $$(".rtile-zones li", tile(T1)).map((li) => li.textContent?.trim() ?? "");
    expect(zones()).toEqual(["Find out1", "Parking lot1", "Ground truth1"]);

    // Three answers sent back to hand with Name it.
    logNote(rosa, { type: "ground-truth", outcome: "name-it", text: "Name it attempt: a ground truth" });
    logNote(rosa, { type: "parked", outcome: "name-it", text: "Name it attempt: an idea" });
    logNote(rosa, { type: "answer", card: "W4", outcome: "name-it", text: "Name it attempt: an answer" });
    h.flush();
    expect(zones()).toEqual(["Find out1", "Parking lot1", "Ground truth1"]);
    expect($$(".rnote", tile(T1)).map((n) => inner(n, ".rnote-text"))).not.toContainEqual(
      expect.stringContaining("Name it attempt"),
    );

    // A note that is answered counts at once.
    logNote(rosa, { type: "ground-truth", outcome: "answered", text: "Referrals arrive by fax." });
    h.flush();
    expect(zones()).toEqual(["Find out1", "Parking lot1", "Ground truth2"]);
    expect(inner($$(".rnote", tile(T1))[0]!, ".rnote-text")).toContain("Referrals arrive by fax.");
  });
});

describe("the participant's board", () => {
  it("shows the notes on the board, not the answers sent back with Name it", async () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz", { tableId: T1 });
    const hana = person("participant", "Hana Ito");
    await open(hana, `/w/${WID}/p?tab=board`);
    const count = (zone: string): string => (inner($(`#pz-${zone}`).closest("section")!, ".pv-zone-n") ?? "").trim();
    const before = count("groundTruths");
    logNote(rosa, { type: "ground-truth", outcome: "name-it", text: "Name it attempt: a ground truth" });
    logNote(rosa, { type: "answer", card: "W4", outcome: "name-it", text: "Name it attempt: an answer" });
    h.flush();
    expect($("#pv-board").textContent).not.toContain("Name it attempt");
    expect(count("groundTruths")).toBe(before);
  });
});

describe("a participant whose table is removed", () => {
  it("picks another table, and is told why", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const hana = person("participant", "Hana Ito", { tableId: T1 });
    await open(hana, `/w/${WID}/p?tab=ask`);
    expect(shown()).toEqual(["pv-ask"]);

    await sam.removeTable(T1);
    await settle();
    h.flush();
    expect(shown()).toEqual(["pv-pick"]);
    expect(text("#pick-h")).toBe("Which table are you at?");
    expect(text("#pick-gone")).toBe("Your table is no longer in the workshop. Pick the table you're at now.");
    expect($$(".pv-choice").map((b) => b.textContent)).toEqual(["Billing", "Care team"]);
    expect($maybe("#pick-cancel")).toBeNull();
    expect($$(".pv-tab").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(focused()).toBe("pick-h");
    h.advance(100);
    expect(text("#sr-status")).toBe("Your table is no longer in the workshop. Pick the table you're at now.");

    click(`[data-pick="${T3}"]`);
    await settle();
    expect(hana.principal.tableId).toBe(T3);
    expect(shown()).toEqual(["pv-ask"]);
    expect(text(".pv-table b")).toBe("Care team");
    expect(text("#ask-send")).toBe("Send to Care team");
  });
});

describe("a double click on a clock control", () => {
  /** A click as a mouse makes it: the second click of a double click counts 2. */
  const press = (id: string, count: number): void => {
    $(`#${id}`).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: count }));
  };

  it("presses the control once, not the key control that takes its place", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    await open(sam, `/w/${WID}/room`);

    // Start round, then Call time in its place.
    press("rc-start", 1);
    expect(actions()[0]).toBe("rc-call");
    press("rc-call", 2);
    expect(deriveClock(rosa.live.clock, h.clock.t).called, "time is not called by the second click").toBe(false);
    expect(text("#rc-phase")).toBe("Round 1");

    // Call time, then End round in its place.
    press("rc-call", 1);
    expect(actions()[0]).toBe("rc-end");
    press("rc-end", 2);
    expect(rosa.live.clock.status, "the round goes on into its final lap").toBe("running");
    expect(text("#rc-phase")).toBe("Final lap");

    // End round, then Start round 2 in its place.
    press("rc-end", 1);
    expect(actions()[0]).toBe("rc-start");
    press("rc-start", 2);
    expect(rosa.live.clock).toMatchObject({ status: "ended", round: 1 });

    // A single click and the keyboard (a click that counts 0) still press it.
    press("rc-start", 0);
    expect(rosa.live.clock).toMatchObject({ status: "running", round: 2 });
  });
});

describe("keeping the person's place while the room changes", () => {
  it("keeps the participant's account menu open and focused through a change elsewhere", async () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz", { tableId: T2 });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    click("#acct-btn");
    expect(focused()).toBe("sign-out");
    logNote(rosa, { table: T2, card: "W4" });
    h.flush();
    expect($("#acct-panel").hidden).toBe(false);
    expect(focused()).toBe("sign-out");
  });

  it("keeps focus on the Live tab's heading through a change at another table", async () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz", { tableId: T2 });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    click("#pv-tab-live");
    expect(focused()).toBe("pv-live-h");
    const heading = $("#pv-live-h");
    logNote(rosa, { table: T2, card: "W4" });
    h.flush();
    expect(focused()).toBe("pv-live-h");
    expect($("#pv-live-h"), "nothing at this table changed, so nothing is drawn again").toBe(heading);
  });

  it("hands focus to the key clock control when the focused one goes away on its own", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const kim = person("facilitator", "Kim Lee");
    await open(sam, `/w/${WID}/room`);
    // Time is called at minute 18: Call time goes away under the keyboard.
    sam.setClock(startClock(sam.live.clock, h.clock.t - (18 * MIN - 1000)));
    h.advance(300);
    $("#rc-call").focus();
    expect(focused()).toBe("rc-call");
    h.advance(1000);
    expect(text("#rc-phase")).toBe("Final lap");
    expect(focused()).toBe("rc-end");

    // Another facilitator pauses: Pause becomes Resume.
    $("#rc-pause").focus();
    kim.setClock(pauseClock(kim.live.clock, h.clock.t));
    expect(text("#rc-phase")).toBe("Paused");
    expect(focused()).toBe("rc-resume");
  });

  it("hands focus to the clock controls when a round started elsewhere locks the round choice", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const kim = person("facilitator", "Kim Lee");
    await open(sam, `/w/${WID}/room`);
    $("#rcp-standard").focus();
    kim.setClock(startClock(kim.live.clock, h.clock.t));
    expect(presetsOff().every(Boolean)).toBe(true);
    expect(focused()).toBe("rc-call");
  });
});

describe("what a change redraws", () => {
  it("redraws only the tile of the table that changed", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const lea = person("scribe", "Lea Novak", { tableId: T2 });
    await open(sam, `/w/${WID}/room`);
    const [front, billing, care] = [tile(T1), tile(T2), tile(T3)];
    $(".rtile-open", front).focus();
    logNote(lea, { table: T2, card: "W4", text: "Billing rekeys every claim." });
    h.flush();
    expect(tile(T1), "Front desk did not change").toBe(front);
    expect(tile(T3), "Care team did not change").toBe(care);
    expect(tile(T2)).not.toBe(billing);
    expect(inner($$(".rnote", tile(T2))[0]!, ".rnote-text")).toContain("Billing rekeys every claim.");
    expect(document.activeElement).toBe($(".rtile-open", front));
    expect(inner(tile(T1), ".rtile-sp-text")).toBe("Ready · Ana draws next");
    expect(inner(tile(T2), ".rtile-sp-text")).toBe("Not started");

    // A table added, removed, or moved draws every tile again, in the new order.
    await sam.removeTable(T3);
    await settle();
    h.flush();
    expect($$(".rtile").map((t) => t.dataset.table)).toEqual([T1, T2]);
  });

  it("leaves the participant's board alone when another table changes, and shows a change at theirs", async () => {
    h = harness();
    const lea = person("scribe", "Lea Novak", { tableId: T2 });
    const rosa = person("scribe", "Rosa Diaz", { tableId: T1 });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p?tab=board`);
    const first = $(".pv-note");
    logNote(lea, { table: T2, card: "W4", text: "Billing rekeys every claim." });
    h.flush();
    expect($(".pv-note"), "nothing at Front desk changed").toBe(first);
    logNote(rosa, { table: T1, card: "W4", text: "Intake rekeys every referral." });
    h.flush();
    expect($("#pv-board").textContent).toContain("Intake rekeys every referral.");
  });
});

describe("a phone turned on its side", () => {
  it("fits the Challenge card to the new width", async () => {
    h = harness();
    let width = 692;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.id === "pv-challenge" || this.id === "pv-card" ? width : 0;
    });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    const zoom = (): number =>
      Number(/zoom:\s*([\d.]+)/.exec($("#pv-card .cardzoom").getAttribute("style") ?? "")?.[1]);
    // Landscape: the card at its widest.
    expect(zoom()).toBeCloseTo(560 / 480, 2);
    // Portrait: the card fits the narrower screen.
    width = 362;
    window.dispatchEvent(new Event("resize"));
    expect(zoom()).toBeCloseTo(362 / 480, 2);
  });
});

describe("what the clock's tick redraws", () => {
  it("leaves the tables and the broadcast alone while the clock runs", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam, `/w/${WID}/room`);
    click("#rc-start");
    const first = $(".rtile");
    const form = $("#bc-form");
    const face = $("#rc-face");
    h.advance(5000);
    expect(text("#rc-time")).toBe("24:55");
    expect($(".rtile")).toBe(first);
    expect($("#bc-form")).toBe(form);
    expect($("#rc-face")).toBe(face);
  });

  it("leaves the participant's Challenge card alone through changes that don't touch it", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz", { tableId: T2 });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    const card = $("#pv-card .cardzoom");
    sam.setClock(startClock(sam.live.clock, h.clock.t));
    h.advance(1000);
    logNote(rosa, { table: T2, card: "W4" });
    h.flush();
    expect($("#pv-card .cardzoom")).toBe(card);
  });
});

describe("the broadcast, read out", () => {
  it("reads a new message out once on a participant's phone, and not again for other changes", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const lea = person("scribe", "Lea Novak", { tableId: T2 });
    await open(person("participant", "Hana Ito"), `/w/${WID}/p`);
    expect($("#banner").hasAttribute("aria-live"), "the banner itself is not read out as it appears").toBe(false);
    sam.setBanner("Back in the main room at 2:40.");
    h.advance(100);
    expect(text("#banner")).toContain("Back in the main room at 2:40.");
    expect(text("#sr-status")).toBe("Message for the room: Back in the main room at 2:40.");
    $("#sr-status").textContent = "";
    logNote(lea, { table: T2, card: "W4" });
    h.flush();
    h.advance(100);
    expect(text("#sr-status")).toBe("");
    sam.setBanner(null);
    h.advance(100);
    expect(text("#sr-status")).toBe("");
  });

  it("reads another facilitator's message out in the control room, not the one just posted here", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const kim = person("facilitator", "Kim Lee");
    await open(sam, `/w/${WID}/room`);
    expect($("#banner").hasAttribute("aria-live")).toBe(false);
    const said = heard("sr-status");
    fill("#bc-text", "Lunch is here.");
    submit("#bc-form");
    h.advance(100);
    expect(said, "the message just posted here is confirmed, not read back").toEqual(["Posted to every screen"]);
    kim.setBanner("Five more minutes.");
    h.advance(100);
    expect(said).toEqual(["Posted to every screen", "Message for the room: Five more minutes."]);
  });

  it("reads a new message out once in the companion", () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    h.mount(rosa, "log");
    expect($("#banner").hasAttribute("aria-live")).toBe(false);
    sam.setBanner("Back at 2:15.");
    h.advance(100);
    expect(text("#banner")).toContain("Back at 2:15.");
    expect(text("#sr-status")).toBe("Message for the room: Back at 2:15.");
  });
});
