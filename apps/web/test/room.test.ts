// @vitest-environment happy-dom
// The control room (/w/:wid/room): facilitators run the room clock, post a message to every screen, see every
// table at a glance, export them all, and open a table in the Log from its tile. Everyone else gets a plain
// page with a link to their own view.

import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveClock, spotlightDraw, type Role } from "@gt/model";
import { registerRoutes } from "../src/app/pages.ts";
import { Router } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { currentCompanion } from "../src/companion/index.ts";
import { LOCK_TEXT } from "../src/companion/locks.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import {
  $,
  $$,
  $maybe,
  T1,
  T2,
  T3,
  WID,
  check,
  click,
  fill,
  harness,
  press,
  settle,
  submit,
  text,
  value,
} from "./helpers.ts";
import type { Harness } from "./helpers.ts";
import { SHOWN, X, directionFindings, injected } from "./hostile.ts";

// Signing out ends a hosted session; here it only records the call. (The real module is not loaded: it and the
// companion import each other.)
vi.mock("../src/app/session.ts", () => ({
  SIGNED_OUT_PATH: "/signed-out",
  signOut: vi.fn(() => Promise.resolve()),
  hostedHub: vi.fn(),
  hostedStores: vi.fn(),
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

/** Open an address in the app, with this store serving the test workshop. */
async function open(store: LocalStore, path = `/w/${WID}/room`): Promise<void> {
  cleanups.push(
    registerStoreProvider({ acquire: (wid) => (wid === WID ? { store, release: () => undefined } : null) }),
  );
  history.replaceState(null, "", path);
  router = registerRoutes(new Router(document.getElementById("app")!));
  router.start();
  await settle();
}

const inner = (el: Element, selector: string): string =>
  (el.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
const tile = (tableId: string): HTMLElement => $(`.rtile[data-table="${tableId}"]`);
const actions = (): string[] => $$("#rc-actions button").map((b) => b.id);

describe("who the control room is for", () => {
  it("sends a scribe to the companion", async () => {
    h = harness();
    await open(person("scribe", "Rosa Diaz"));
    expect(text("h1")).toBe("This page is for facilitators");
    expect($("main a").getAttribute("href")).toBe(`/w/${WID}`);
    expect($maybe("#rclock")).toBeNull();
  });

  it("sends a participant to the participant view", async () => {
    h = harness();
    await open(person("participant", "Hana Ito"));
    expect(text("h1")).toBe("This page is for facilitators");
    expect($("main a").getAttribute("href")).toBe(`/w/${WID}/p`);
  });
});

describe("the room clock", () => {
  it("starts, pauses, resumes, adds a minute, calls time, ends, and resets the round for every screen", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    await open(sam);
    expect(document.title).toBe("Control room · Ground Truth");
    expect(text("#rc-time")).toBe("25:00");
    expect(text("#rc-phase")).toBe("Not started");
    expect(text("#rc-round")).toBe("Standard round · 25 minutes · time called at minute 18");
    expect($("#rc-face").getAttribute("role")).toBe("timer");
    expect(actions()).toEqual(["rc-start"]);
    expect($("#rc-start").classList.contains("btn-accent")).toBe(true);

    click("#rc-start");
    expect(rosa.live.clock.status).toBe("running");
    expect(actions()).toEqual(["rc-call", "rc-pause", "rc-minute", "rc-end", "rc-reset"]);
    h.advance(100);
    expect(text("#sr-status")).toBe("The round has started.");
    h.advance(1000);
    expect(text("#rc-time")).toBe("24:59");
    expect(text("#rc-detail")).toBe("Time call in 17:59.");

    click("#rc-pause");
    expect(rosa.live.clock.status).toBe("paused");
    expect(text("#rc-phase")).toBe("Paused");
    expect(actions()).toEqual(["rc-resume", "rc-minute", "rc-call", "rc-end", "rc-reset"]);
    h.advance(5000);
    expect(text("#rc-time")).toBe("24:59");

    click("#rc-resume");
    expect(rosa.live.clock.status).toBe("running");
    click("#rc-minute");
    expect(rosa.live.clock.durationMs).toBe(26 * MIN);
    click("#rc-call");
    expect(deriveClock(rosa.live.clock, h.clock.t).called).toBe(true);
    expect(text("#rc-phase")).toBe("Final lap");
    expect(actions()).toEqual(["rc-end", "rc-pause", "rc-minute", "rc-reset"]);
    h.advance(100);
    expect(text("#sr-timer")).toBe("Time is called. Final lap.");

    click("#rc-end");
    expect(rosa.live.clock.status).toBe("ended");
    expect(text("#rc-phase")).toBe("Time's up");
    expect(text("#rc-time")).toBe("0:00");
    expect(actions()).toEqual(["rc-start", "rc-reset"]);
    expect(text("#rc-start")).toBe("Start round 2");

    click("#rc-reset");
    expect(rosa.live.clock).toMatchObject({ status: "idle", durationMs: 25 * MIN });
    expect(text("#rc-phase")).toBe("Not started");
  });

  it("changes the round between rounds: a preset, by arrow keys, or a custom length", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam);
    const radios = (): string[] =>
      $$('#rcp-group [role="radio"]').map((b) => `${b.dataset.preset}:${b.getAttribute("aria-checked")}`);
    expect(radios()).toEqual([
      "standard:true",
      "shortened:false",
      "full-game:false",
      "lightning:false",
      "custom:false",
    ]);

    click("#rcp-lightning");
    expect(sam.live.clock).toMatchObject({ preset: "lightning", durationMs: 10 * MIN, callAtMs: 8 * MIN });
    expect(text("#rc-round")).toBe("Lightning round · 10 minutes · time called at minute 8");
    expect(text("#rc-time")).toBe("10:00");
    expect(document.activeElement?.id).toBe("rcp-lightning");
    press("ArrowLeft");
    expect(sam.live.clock.preset).toBe("full-game");
    expect(document.activeElement?.id).toBe("rcp-full-game");
    press("End");
    expect(document.activeElement?.id).toBe("rcp-custom");
    expect(radios().at(-1)).toBe("custom:true");

    fill("#rc-len", "0");
    submit("#rc-custom");
    expect(text("#rc-custom-error")).toBe("Enter a round length from 1 to 180 minutes.");
    expect(document.activeElement?.id).toBe("rc-len");
    fill("#rc-len", "40");
    fill("#rc-at", "50");
    submit("#rc-custom");
    expect(text("#rc-custom-error")).toBe("Call time at a minute from 0 to 40.");
    fill("#rc-at", "30");
    submit("#rc-custom");
    expect(text("#rc-custom-error")).toBe("");
    expect(sam.live.clock).toMatchObject({ preset: "custom", durationMs: 40 * MIN, callAtMs: 30 * MIN });
    expect(text("#rc-round")).toBe("Custom round · 40 minutes · time called at minute 30");

    // A round in progress keeps its length.
    click("#rc-start");
    expect($$('#rcp-group [role="radio"]').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(text("#rcp-hint")).toBe("You can change the round between rounds.");
    expect($maybe("#rc-custom")).toBeNull();
  });
});

describe("the broadcast", () => {
  it("posts a message to every screen, replaces it, and takes it down", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz");
    const kim = person("facilitator", "Kim Lee");
    await open(sam);
    expect(text("#bc-now .eyebrow")).toBe("On every screen now");
    expect(text("#bc-now .rbc-none")).toBe("Nothing. Screens show no message.");
    expect($("#bc-text").getAttribute("maxlength")).toBe("280");
    expect(text("#bc-left")).toBe("280 characters left");

    submit("#bc-form");
    expect(text("#bc-error")).toBe("Type the message first.");
    fill("#bc-text", "Back in the main room at 2:40.");
    expect(text("#bc-left")).toBe("250 characters left");
    expect(text("#bc-error")).toBe("");
    submit("#bc-form");
    expect(rosa.live.banner).toMatchObject({ text: "Back in the main room at 2:40.", by: "Sam Okafor" });
    expect($("#banner").hidden).toBe(false);
    expect(text("#banner")).toContain("Back in the main room at 2:40.");
    expect(text("#bc-now .rbc-text")).toBe("Back in the main room at 2:40.");
    expect(text("#bc-now .rbc-by")).toBe("Posted by Sam Okafor");
    expect(text("#toasts")).toContain("Posted to every screen");
    expect(text("#bc-post")).toBe("Replace the message");
    expect(document.activeElement?.id).toBe("bc-text");
    expect(value("#bc-text"), "the box is empty for the next message").toBe("");
    expect(text("#bc-left")).toBe("280 characters left");

    // Enter posts; the message is one line.
    fill("#bc-text", "Lunch is here.");
    press("Enter");
    expect(rosa.live.banner?.text).toBe("Lunch is here.");
    expect(value("#bc-text")).toBe("");
    expect(document.activeElement?.id).toBe("bc-text");

    // Another facilitator's message shows here as it is posted.
    kim.setBanner("Five more minutes.");
    expect(text("#bc-now .rbc-text")).toBe("Five more minutes.");
    expect(text("#bc-now .rbc-by")).toBe("Posted by Kim Lee");

    click("#bc-down");
    expect(rosa.live.banner).toBeNull();
    expect($("#banner").hidden).toBe(true);
    expect(text("#toasts")).toContain("Message taken down");
    expect(text("#bc-now .rbc-none")).toBe("Nothing. Screens show no message.");
  });
});

describe("the tables", () => {
  it("shows each table's people, Spotlight, answers by lens with thin lenses named, notes, and questions", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const rosa = person("scribe", "Rosa Diaz", { tableId: T1 });
    person("participant", "Hana Ito", { tableId: T1 });
    person("participant", "Ivo Petrov", { tableId: T1 });
    const lea = person("participant", "Lea Novak", { tableId: T2 });
    await open(sam);
    expect($$(".rtile").map((t) => t.dataset.table)).toEqual([T1, T2, T3]);
    expect(text("#tables-sub")).toBe("Current state · counts for this session · 3 tables");

    const front = tile(T1);
    expect(inner(front, "h3")).toBe("Front desk");
    expect(inner(front, ".rtile-people")).toBe("RDHIIP1 scribe · 2 participants");
    expect(inner(front, ".rtile-sp-text")).toBe("Ready · Ana draws next");
    const lenses = (el: HTMLElement): string[] =>
      $$(".rtile-lenses li", el).map(
        (li) =>
          `${inner(li, ".rl-name")} ${li.querySelector(".rl-n")?.firstChild?.textContent}${li.classList.contains("is-thin") ? " thin" : ""}`,
      );
    expect(lenses(front)).toEqual(["Workflow 1 thin", "Friction 2", "Data & systems 0 thin"]);
    // Thin is said in words and marked with an icon, never by color alone.
    expect($$(".rl-thin", front).map((el) => el.textContent)).toEqual(["Thin", "Thin"]);
    expect($$(".rl-thin svg", front)).toHaveLength(2);
    expect(inner(front, ".rtile-thin-note")).toBe("Thin: fewer than two answers in Workflow, Data & systems.");
    expect($$(".rtile-zones li", front).map((li) => li.textContent?.trim())).toEqual([
      "Find out1",
      "Parking lot1",
      "Ground truth1",
    ]);
    const notes = $$(".rnote", front);
    expect(notes).toHaveLength(3);
    expect(inner(notes[0]!, ".rnote-text")).toBe(
      "Their side Referring clinics see the fax as the fastest way to reach us.",
    );
    const conf = notes.find((n) => n.querySelector(".rnote-conf"));
    expect(conf && inner(conf, ".rnote-text")).toContain("Two schedulers are covering a vacant role");
    expect(conf && inner(conf, ".rnote-conf")).toBe("Confidential");
    expect(inner(front, ".rq")).toBe(
      "2 new · newest for the parking lot: “Could the portal send referrals straight to scheduling?” from Ivo",
    );
    expect($(".rtile-open", front).getAttribute("href")).toBe(`/w/${WID}/log?table=${T1}`);

    const billing = tile(T2);
    expect(inner(billing, ".rtile-people")).toBe("LN1 participant · no scribe");
    expect(inner(billing, ".rtile-sp-text")).toBe("Not started");
    expect(lenses(billing)).toEqual(["Workflow 1 thin", "Friction 1 thin", "Data & systems 1 thin"]);
    expect(inner(billing, ".rq")).toBe("");
    expect(inner(billing, ".rtile-sec:last-child .muted")).toBe("None waiting.");

    const care = tile(T3);
    expect(inner(care, ".rtile-people")).toBe("No one here yet");
    expect(inner(care, ".rnotes")).toBe("");
    expect(inner(care, ".rtile-sec .muted")).toBe("No notes yet this session.");

    // Someone arrives at a table.
    person("participant", "Omar Haddad", { tableId: T3 });
    expect(inner(tile(T3), ".rtile-people")).toBe("OH1 participant · no scribe");

    // A question arrives at a table.
    await lea.submitSuggestion(T2, "find-out", "Who signs off on payer rule changes?");
    expect(inner(tile(T2), ".rq")).toBe(
      "1 new · newest to find out: “Who signs off on payer rule changes?” from Lea Novak",
    );

    // The scribe draws a card: the tile follows the turn as its timer runs.
    const sp = rosa.workshop.spotlights[T1]!;
    const drawn = spotlightDraw(sp, { players: 4, now: h.clock.t });
    if (!drawn.ok) throw new Error(drawn.reason);
    rosa.workshop.spotlights[T1] = drawn.spotlight;
    rosa.touch();
    h.flush();
    expect(inner(tile(T1), ".rtile-sp-text")).toMatch(/^Read · Ana · 0:\d\d$/);
    h.advance(drawn.spotlight.readSeconds * 1000 + 600);
    expect(inner(tile(T1), ".rtile-sp-text")).toMatch(/^Answer · Ana · \d+:\d\d$/);
  });

  it("opens a table in the Log from its tile", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam);
    click($(".rtile-open", tile(T2)));
    await settle();
    expect(currentCompanion()?.view).toBe("log");
    expect($('[data-act="log-table"][aria-checked="true"]').dataset.id).toBe(T2);
    expect(location.pathname + location.search).toBe(`/w/${WID}/log`);
    // And back: the companion header links facilitators to the control room.
    click("#room-link");
    await settle();
    expect(location.pathname).toBe(`/w/${WID}/room`);
    expect($maybe("#rclock")).not.toBeNull();
  });

  it("exports every table as Markdown and CSV, with confidential notes only when asked", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam);
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      blobs.push(b as Blob);
      return "blob:export";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });

    click("#ex-md");
    expect(names[0]).toMatch(/^ground-truth-northwind-health-.*\.md$/);
    const md = await blobs[0]!.text();
    expect(md).toContain("Front desk");
    expect(md).toContain("Billing");
    expect(md).not.toContain("Two schedulers are covering a vacant role");

    check("#ex-conf", true);
    click("#ex-csv");
    expect(names[1]).toMatch(/\.csv$/);
    const csv = await blobs[1]!.text();
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain("Two schedulers are covering a vacant role");
    expect(text("#toasts")).toContain("Downloaded ground-truth-northwind-health");
  });
});

describe("an archived workshop", () => {
  it("says so in the status, and locks the clock and the broadcast, as soon as it is archived", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    await open(sam);
    sam.simulateStatus("live");
    expect(text("#save-status")).toBe("Live");
    expect($maybe("#rc-why")).toBeNull();

    sam.simulateStatus("reconnecting");
    sam.simulateArchived(true);
    sam.simulateStatus("live");
    await settle();
    expect(text("#save-status")).toBe("Archived: read only");
    expect($("#save-status").dataset.status).toBe("archived");
    expect($("#save-status").hasAttribute("aria-label")).toBe(false);
    expect(text("#rc-why")).toBe("This workshop is archived. The clock can't change.");
    expect(text("#bc-why")).toBe("This workshop is archived. The broadcast can't change.");
    expect(actions()).toEqual([]);
    h.advance(50);
    expect(text("#sr-status")).toBe(LOCK_TEXT.archived);

    sam.simulateStatus("reconnecting");
    sam.simulateArchived(false);
    sam.simulateStatus("live");
    await settle();
    expect(text("#save-status")).toBe("Live");
    expect($maybe("#rc-why")).toBeNull();
    expect($maybe("#bc-why")).toBeNull();
    expect(actions()).not.toEqual([]);
  });
});

describe("text people typed, in the control room", () => {
  it("is shown as text, and never turns the room's own words around", async () => {
    h = harness();
    const sam = person("facilitator", `Sam ${X}`);
    const hana = person("participant", `Hana ${X}`, { tableId: T1 });
    const w = sam.workshop;
    w.client = `Client ${X}`;
    w.tables.find((t) => t.id === T1)!.players = [`Ana ${X}`, "Ben"];
    for (const e of w.entries.filter((x) => x.table === T1)) {
      e.text = `Note ${X}`;
      e.who = `Who ${X}`;
    }
    sam.touch();
    await sam.renameTable(T1, `Table ${X}`);
    await hana.submitSuggestion(T1, "find-out", `Question ${X}`);
    sam.setBanner(`Banner ${X}`);
    await open(sam);
    h.flush();

    // Everything is there, as text.
    expect(text("#rm-client")).toBe(`Client ${SHOWN}`);
    expect(text("#banner")).toContain(`Banner ${SHOWN}`);
    const front = tile(T1);
    expect(inner(front, "h3")).toBe(`Table ${SHOWN}`);
    expect(inner(front, ".rtile-sp-text")).toBe(`Ready · Ana ${SHOWN} draws next`);
    expect(inner(front, ".rnote-text")).toContain(`Note ${SHOWN}`.slice(0, 40));
    expect(inner(front, ".rq")).toContain(`from Hana ${SHOWN}`);
    expect(text("#rc-banner .rbc-text, .rbc-text")).toBe(`Banner ${SHOWN}`);
    expect(text(".rbc-by")).toBe(`Posted by Sam ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);

    // The people here, and the person's own panel.
    click("#people-btn");
    expect(text("#people-panel")).toContain(`Hana ${SHOWN}`);
    click("#acct-btn");
    expect(text("#acct-panel")).toContain(`Sam ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);

    // A card on the stage at the table, and what the room is told.
    const drawn = spotlightDraw(sam.workshop.spotlights[T1]!, { players: 2, now: h.clock.t });
    if (!drawn.ok) throw new Error(drawn.reason);
    sam.workshop.spotlights[T1] = drawn.spotlight;
    sam.touch();
    h.flush();
    expect(inner(tile(T1), ".rtile-sp-text")).toContain(`Ana ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);
    expect(document.title).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });
});
