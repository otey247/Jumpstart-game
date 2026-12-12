// @vitest-environment happy-dom
// The participant view (/w/:wid/p): a participant's own page. Companion addresses send them here; they pick or
// change their table; four tabs show the Challenge card, their table's Spotlight followed live, the board
// without confidential notes, and a way to ask their table, with the banner and the room clock on every tab.

import { afterEach, describe, expect, it, vi } from "vitest";
import { spotlightDraw, startClock, type Role } from "@gt/model";
import { signOut } from "../src/app/session.ts";
import { registerRoutes } from "../src/app/pages.ts";
import { Router } from "../src/app/router.ts";
import { registerStoreProvider } from "../src/app/store-factory.ts";
import { currentCompanion } from "../src/companion/index.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $$, $maybe, T1, T2, T3, WID, choose, click, fill, harness, settle, submit, text } from "./helpers.ts";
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

let h: Harness | null = null;
let router: Router | null = null;
const cleanups: Array<() => void> = [];

afterEach(() => {
  router?.stop();
  router = null;
  cleanups.splice(0).forEach((fn) => fn());
  h?.destroy();
  h = null;
  vi.mocked(signOut).mockClear();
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

async function open(store: LocalStore, path = `/w/${WID}/p`): Promise<void> {
  cleanups.push(
    registerStoreProvider({ acquire: (wid) => (wid === WID ? { store, release: () => undefined } : null) }),
  );
  history.replaceState(null, "", path);
  router = registerRoutes(new Router(document.getElementById("app")!));
  router.start();
  await settle();
}

const shown = (): string[] =>
  $$(".pv-panel, .pv-pick")
    .filter((p) => !p.hidden)
    .map((p) => p.id);

describe("getting to the participant view", () => {
  it("sends a participant from a companion address to their own view, in place of that entry", async () => {
    h = harness();
    const before = history.length;
    await open(person("participant", "Hana Ito"), `/w/${WID}/log`);
    await settle();
    expect(location.pathname).toBe(`/w/${WID}/p`);
    expect(location.search).toBe("?tab=challenge");
    expect(history.length).toBe(before);
    expect(currentCompanion()).toBeNull();
    expect($maybe("#pv-tabs")).not.toBeNull();
    expect(document.title).toBe("Your view · Ground Truth");
  });

  it("is for participants: others get a link to their own view", async () => {
    h = harness();
    await open(person("scribe", "Rosa Diaz"));
    expect(text("h1")).toBe("This page is for participants");
    expect($("main a").getAttribute("href")).toBe(`/w/${WID}`);
  });
});

describe("your table", () => {
  it("asks a participant without a table to pick one first", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const ivo = person("participant", "Ivo Petrov", { tableId: null });
    await open(ivo);
    expect(shown()).toEqual(["pv-pick"]);
    expect(text("#pick-h")).toBe("Which table are you at?");
    expect($$(".pv-tab").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect($$(".pv-choice").map((b) => b.textContent)).toEqual(["Front desk", "Billing", "Care team"]);

    click(`[data-pick="${T2}"]`);
    await settle();
    expect(ivo.principal.tableId).toBe(T2);
    expect(sam.presence().find((p) => p.id === "p_ivo_petrov")?.tableId).toBe(T2);
    expect(shown()).toEqual(["pv-challenge"]);
    expect(text(".pv-table b")).toBe("Billing");
    expect($$(".pv-tab").some((b) => (b as HTMLButtonElement).disabled)).toBe(false);
    h!.advance(100);
    expect(text("#sr-status")).toBe("You're at Billing.");
  });

  it("changes the table, or keeps it", async () => {
    h = harness();
    const hana = person("participant", "Hana Ito");
    await open(hana);
    click("#pv-change");
    expect(shown()).toEqual(["pv-pick"]);
    expect(text("#pick-h")).toBe("Change your table");
    expect($(`[data-pick="${T1}"]`).getAttribute("aria-pressed")).toBe("true");
    click("#pick-cancel");
    expect(shown()).toEqual(["pv-challenge"]);
    expect(hana.principal.tableId).toBe(T1);

    click("#pv-change");
    click(`[data-pick="${T3}"]`);
    await settle();
    expect(hana.principal.tableId).toBe(T3);
    expect(text(".pv-table b")).toBe("Care team");
  });
});

describe("the four tabs", () => {
  it("switches tabs at the bottom, records the tab in the address, and keeps the banner and clock on every tab", async () => {
    h = harness();
    const sam = person("facilitator", "Sam Okafor");
    const hana = person("participant", "Hana Ito");
    await open(hana);
    expect($$(".pv-tab").map((b) => b.textContent?.trim())).toEqual(["Challenge", "Live", "Board", "Ask"]);
    expect($("#pv-tab-challenge").getAttribute("aria-current")).toBe("page");
    for (const tab of ["live", "board", "ask", "challenge"]) {
      click(`#pv-tab-${tab}`);
      expect(shown()).toEqual([`pv-${tab}`]);
      expect($(`#pv-tab-${tab}`).getAttribute("aria-current")).toBe("page");
      expect($$('.pv-tab[aria-current="page"]')).toHaveLength(1);
      expect(location.search).toBe(`?tab=${tab}`);
      expect(document.activeElement?.id).toBe(`pv-${tab}-h`);
    }

    expect(text("#pv-clock-time")).toBe("25:00");
    expect(text("#pv-clock-phase")).toBe("Not started");
    sam.setClock(startClock(sam.live.clock, h.clock.t));
    h.advance(1000);
    expect(text("#pv-clock-time")).toBe("24:59");
    expect(text("#pv-clock-phase")).toBe("Round 1");
    expect($("#banner").hidden).toBe(true);
    sam.setBanner("Back in the main room at 2:40.");
    expect($("#banner").hidden).toBe(false);
    expect(text("#banner")).toContain("Back in the main room at 2:40.");
  });

  it("shows the Challenge card, both sides, with the words for screen readers", async () => {
    h = harness();
    await open(person("participant", "Hana Ito"));
    expect($("#pv-card").textContent).toContain("Northwind Health");
    expect(text("#pv-card-text")).toContain("a referral waits about a week before anyone calls the patient");
    expect($('[data-side="front"]').getAttribute("aria-checked")).toBe("true");
    click('[data-side="back"]');
    expect($('[data-side="back"]').getAttribute("aria-checked")).toBe("true");
    expect(text("#pv-card-text")).toContain("sorting referrals as they arrive");
  });

  it("follows the table's Spotlight live, and is calm between turns", async () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz");
    await open(person("participant", "Hana Ito"), `/w/${WID}/p?tab=live`);
    expect(text("#pv-live-h")).toBe("Spotlight at Front desk");
    expect(text(".pv-calm-t")).toBe("No card on the stage right now.");
    expect(text(".pv-calm-s")).toBe("Ana draws next.");
    expect($maybe("#pv-sp-timer")).toBeNull();

    const drawn = spotlightDraw(rosa.workshop.spotlights[T1]!, { players: 4, now: h.clock.t });
    if (!drawn.ok) throw new Error(drawn.reason);
    rosa.workshop.spotlights[T1] = drawn.spotlight;
    rosa.touch();
    h.flush();
    expect(text("#pv-who")).toBe("Ana's turn");
    expect($maybe(".pv-stage .card, .pv-stage .cardzoom")).not.toBeNull();
    expect(text("#pv-sp-phase")).toBe("Read");
    expect(text("#pv-sp-time")).toMatch(/^0:\d\d$/);
    expect($('.pv-steps [aria-current="step"]').textContent).toBe("Read");
    h.advance(drawn.spotlight.readSeconds * 1000 + 400);
    expect(text("#pv-sp-phase")).toBe("Answer");
    expect($('.pv-steps [aria-current="step"]').textContent).toBe("Answer");
    expect(text("#sr-timer")).toBe("Answer.");
  });

  it("shows the board by lens for their table, never a confidential note, and every table on request", async () => {
    h = harness();
    const hana = person("participant", "Hana Ito");
    await open(hana, `/w/${WID}/p?tab=board`);
    const board = (): string => $("#pv-board").textContent ?? "";
    expect(text("#pv-board-h")).toBe("The board");
    expect(board()).toContain("Referring clinics see the fax as the fastest way to reach us.");
    expect(board()).not.toContain("Two schedulers are covering a vacant role");
    expect(board()).not.toContain("Claims are checked by hand");
    expect(hana.workshop.entries.some((e) => e.confidential)).toBe(false);

    choose("#pv-board-table", "all");
    expect(board()).toContain("Claims are checked by hand against each payer's rules.");
    expect(board()).not.toContain("One payer rejects about a third of first submissions.");
    expect(board()).toContain("Billing");
  });
});

describe("asking the table", () => {
  it("sends a question or an idea to the table's scribe, and says plainly what happened", async () => {
    h = harness();
    const rosa = person("scribe", "Rosa Diaz");
    const hana = person("participant", "Hana Ito");
    await open(hana, `/w/${WID}/p?tab=ask`);
    expect(text("#ask-send")).toBe("Send to Front desk");
    submit("#ask-form");
    await settle();
    expect(text("#ask-error")).toBe("Type your question first.");

    fill("#ask-text", "Who approves changes to the intake form?");
    submit("#ask-form");
    await settle();
    expect(text("#ask-sent")).toBe("Sent to Front desk. Its scribe sees it now.");
    expect(($("#ask-text") as HTMLTextAreaElement).value).toBe("");
    expect(rosa.suggestions(T1).map((s) => [s.kind, s.text, s.name])).toContainEqual([
      "find-out",
      "Who approves changes to the intake form?",
      "Hana Ito",
    ]);

    click('input[name="ask-kind"][value="parked"]');
    $('input[name="ask-kind"][value="parked"]').dispatchEvent(new Event("change", { bubbles: true }));
    expect(text('label[for="ask-text"]')).toBe("Your idea");
    fill("#ask-text", "A shared calendar for every clinic.");
    submit("#ask-form");
    await settle();
    expect(rosa.suggestions(T1).find((sg) => sg.text === "A shared calendar for every clinic.")?.kind).toBe("parked");
  });

  it("says when too many were sent in a minute, and sends again after it", async () => {
    h = harness();
    const hana = person("participant", "Hana Ito");
    await open(hana, `/w/${WID}/p?tab=ask`);
    for (let i = 1; i <= 10; i += 1) {
      fill("#ask-text", `Question ${i}?`);
      submit("#ask-form");
      await settle();
      expect(text("#ask-sent")).toBe("Sent to Front desk. Its scribe sees it now.");
    }
    fill("#ask-text", "One more?");
    submit("#ask-form");
    await settle();
    expect(text("#ask-error")).toBe("You've sent a lot in the last minute. Wait a minute and try again.");
    expect(($("#ask-text") as HTMLTextAreaElement).value).toBe("One more?");
    h.advance(60_000);
    submit("#ask-form");
    await settle();
    expect(text("#ask-sent")).toBe("Sent to Front desk. Its scribe sees it now.");
  });
});

describe("leaving", () => {
  it("lets a participant leave the workshop from the account control", async () => {
    h = harness();
    await open(person("participant", "Hana Ito"));
    expect($("#acct-btn").getAttribute("aria-label")).toBe("You: Hana Ito, Participant");
    click("#acct-btn");
    expect(text("#acct-h")).toBe("Hana Ito");
    expect(text(".acct-role")).toBe("Participant · Front desk");
    expect(text('#acct-panel [data-act="sign-out"]')).toBe("Leave the workshop");
    click('#acct-panel [data-act="sign-out"]');
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe("when the session ends", () => {
  it("says so in place of the view, stops following the room, and offers the way back in", async () => {
    h = harness();
    const store = person("participant", "Hana Ito");
    await open(store, `/w/${WID}/p?tab=live`);
    expect($maybe("#pv-tabs")).not.toBeNull();
    store.simulateStatus("session-ended");
    await settle();
    expect(document.title).toBe("Your session has ended · Ground Truth");
    expect(text("#page-h")).toBe("Your session has ended");
    expect(text("#main p")).toBe("Ask the facilitator for a new code to join again.");
    const back = $("#main a");
    expect(back.textContent).toBe("Join again");
    expect(back.getAttribute("href")).toBe("/join");
    expect($maybe("#pv-tabs")).toBeNull();
    expect($maybe("#pv-clock")).toBeNull();
    expect(document.activeElement).toBe($("#main"));
    h.advance(50);
    expect(text("#sr-status")).toBe("Your session has ended. Ask the facilitator for a new code to join again.");
    // A change still on its way changes nothing on the page.
    store.workshop.client = "Renamed";
    store.touch();
    h.flush();
    expect(text("#page-h")).toBe("Your session has ended");
    expect(store.presence()[0]?.view).toBeNull();
  });

  it("says so at once when the session had already ended", async () => {
    h = harness();
    const store = person("participant", "Hana Ito");
    store.simulateStatus("session-ended");
    await open(store);
    expect(text("#page-h")).toBe("Your session has ended");
    expect($maybe("#pv-tabs")).toBeNull();
  });
});
