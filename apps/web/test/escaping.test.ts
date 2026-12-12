// @vitest-environment happy-dom
// Hostile text from a backup, a participant, or another device is shown as text in every view: it never
// becomes markup, an element, or an event handler attribute, and it never turns the words beside it around. The
// control room, the participant view, People and the join page have the same test in their own files.

import { afterEach, describe, expect, it } from "vitest";
import { fromOfflineBackup } from "@gt/model";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, click, harness, press, text, type Harness } from "./helpers.ts";
import { SHOWN, X, directionFindings, injected } from "./hostile.ts";

let h: Harness;
afterEach(() => h.destroy());

const BAD_ID = `x" onmouseover="window.__pwn=3" autofocus onfocus="window.__pwn=4`;
const at = (i: number): string => new Date(Date.UTC(2026, 3, 15, 13, i)).toISOString();

function hostileWorkshop(): { store: LocalStore; participant: LocalStore } {
  const backup = {
    format: "ground-truth-companion",
    workshop: {
      id: BAD_ID,
      client: `Client ${X}`,
      date: "2026-04-15",
      session: "deep-dive",
      challenge: { front: [[X], [X], [X, X], [X], [X], [X], [X]] },
      tables: [
        {
          id: BAD_ID,
          name: `Table ${X}`,
          players: [`Ana ${X}`, "Ben"],
          useCase: [[X], [X], [X, X], [X, X], [X], [X], [X]],
        },
        { id: "t_two", name: "Second", players: [] },
      ],
      entries: [
        {
          id: BAD_ID,
          at: at(0),
          session: "deep-dive",
          table: BAD_ID,
          card: "D1",
          lens: "data",
          type: "answer",
          outcome: "answered",
          text: `Answer ${X}`,
          who: `Who ${X}`,
          tag: "measured",
          starred: true,
        },
        {
          id: `${BAD_ID}2`,
          at: at(1),
          session: "deep-dive",
          table: BAD_ID,
          action: "ask-why",
          lens: "data",
          type: "cause",
          outcome: "answered",
          text: `Cause ${X}`,
          link: BAD_ID,
        },
        {
          id: "f1",
          at: at(2),
          session: "deep-dive",
          table: BAD_ID,
          card: "D2",
          lens: "data",
          type: "find-out",
          outcome: "answered",
          text: `Question ${X}`,
          askWho: `Ask ${X}`,
          owner: `Owner ${X}`,
          due: `Due ${X}`,
          how: `How ${X}`,
          result: `Result ${X}`,
          group: "tonight",
        },
        {
          id: "g1",
          at: at(3),
          session: "deep-dive",
          table: BAD_ID,
          type: "ground-truth",
          outcome: "answered",
          text: `Truth ${X}`,
          how: `Known ${X}`,
        },
        {
          id: "p1",
          at: at(4),
          session: "deep-dive",
          table: BAD_ID,
          action: "park-it",
          type: "parked",
          outcome: "answered",
          text: `Parked ${X}`,
        },
        {
          id: "c1",
          at: at(5),
          session: "deep-dive",
          table: BAD_ID,
          card: "P2",
          lens: "people",
          type: "answer",
          outcome: "answered",
          text: `Secret ${X}`,
          confidential: true,
        },
      ],
      spotlight: {
        session: "deep-dive",
        table: BAD_ID,
        seed: 1,
        order: ["D1", X],
        pos: 0,
        turn: 0,
        dir: 1,
        current: null,
        phase: "idle",
        readSeconds: `15"><img src=x>`,
        answerSeconds: 45,
      },
    },
  };
  const offline = fromOfflineBackup(JSON.stringify(backup));
  const { id } = h.workspace.importAsNew(offline);
  const store = h.device("facilitator", { workshopId: id });
  const participant = h.device("participant", { workshopId: id });
  return { store, participant };
}

describe("hostile text is escaped", () => {
  it("replaces ids that aren't plain ids before anything renders them", () => {
    h = harness();
    const { store } = hostileWorkshop();
    const ok = /^[A-Za-z0-9_-]+$/;
    expect(ok.test(store.workshopId)).toBe(true);
    expect(store.workshop.tables.every((t) => ok.test(t.id))).toBe(true);
    expect(store.workshop.entries.every((e) => ok.test(e.id) && (!e.link || ok.test(e.link)))).toBe(true);
  });

  it("in every view, the menus, the editor, the inbox, the banner, and help", async () => {
    h = harness();
    const { store, participant } = hostileWorkshop();
    const tableId = store.workshop.tables[0]!.id;
    await participant.submitSuggestion(tableId, "find-out", `Suggestion ${X}`);
    store.setBanner(`Banner ${X}`);
    const handle = h.mount(store, "setup");
    h.flush();
    expect(text("#ws-name")).toBe(`Client ${SHOWN}`);
    expect(text("#banner")).toContain(`Banner ${SHOWN}`);
    expect(injected()).toEqual([]);

    for (const view of ["log", "spotlight", "board", "harvest"] as const) {
      handle.setView(view);
      expect(injected(), view).toEqual([]);
    }
    handle.setView("log");
    expect(text("#log-inbox")).toContain(`Suggestion ${SHOWN}`);
    expect(text("#recent-list")).toContain(`Answer ${SHOWN}`);

    handle.setView("spotlight");
    handle.api.stackSpotlight(["D1"]);
    click("#sp-draw");
    expect(text(".sp-player")).toBe(`Ana ${SHOWN}`);
    expect(injected()).toEqual([]);
    expect(($("#sp-read") as HTMLInputElement).value).toBe("15");

    handle.setView("board");
    click(`.note [data-act="edit"]`);
    expect(($("#drawer") as HTMLDialogElement).open).toBe(true);
    expect(injected()).toEqual([]);
    click('#drawer [data-act="close-drawer"]');

    click("#ws-btn");
    expect(text("#ws-menu")).toContain(`Client ${SHOWN}`);
    expect(injected()).toEqual([]);
    press("Escape");

    handle.setView("harvest");
    // The preview shows the notes without the direction controls; the file keeps what was typed.
    expect(text("#harvest-doc")).toContain(`Answer ${SHOWN.slice(0, 12)}`);
    expect(handle.api.exportMarkdown()).toContain(`Answer ${X.slice(0, 5)}\\<img src=x`);
    press("?");
    expect(($("#help") as HTMLDialogElement).open).toBe(true);
    expect(injected()).toEqual([]);
  });

  it("keeps a name that forces a direction from turning the words beside it around", () => {
    h = harness();
    const store = h.device("facilitator");
    const first = store.workshop.entries.find((e) => e.table === store.workshop.tables[0]!.id)!;
    first.who = "Ana\u202e";
    first.tag = "measured";
    store.touch();
    h.mount(store, "log");
    h.flush();
    const meta = $(`#recent-list .ri-main[data-id="${first.id}"] .ri-meta`);
    expect([...meta.querySelectorAll("bdi")].map((b) => b.textContent)).toContain("Ana");
    expect(meta.textContent).not.toContain("\u202e");
    // The app's own word stands outside the name's isolate, in the line's own direction.
    const own = [...meta.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue);
    expect(own.join("")).toContain("Measured");
    expect(directionFindings()).toEqual([]);
  });

  it("isolates every typed value in every view, the menus, the editor, the inbox, the banner, and what it says", async () => {
    h = harness();
    const { store, participant } = hostileWorkshop();
    const tableId = store.workshop.tables[0]!.id;
    await participant.submitSuggestion(tableId, "find-out", `Suggestion ${X}`);
    store.setBanner(`Banner ${X}`);
    const handle = h.mount(store, "setup");
    h.flush();
    expect(directionFindings(), "setup").toEqual([]);
    expect(document.title).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);

    handle.setView("log");
    expect(directionFindings(), "log").toEqual([]);
    click(`#log-inbox [data-act="sg-log"]`);
    h.flush();
    expect(directionFindings(), "after logging a suggestion").toEqual([]);

    handle.setView("spotlight");
    handle.api.stackSpotlight(["D1"]);
    click("#sp-draw");
    h.flush();
    expect(directionFindings(), "spotlight").toEqual([]);

    handle.setView("board");
    expect(directionFindings(), "board").toEqual([]);
    click(`.note [data-act="edit"]`);
    expect(directionFindings(), "the editor").toEqual([]);
    click('#drawer [data-act="close-drawer"]');

    click("#ws-btn");
    expect(directionFindings(), "the workshop menu").toEqual([]);
    press("Escape");

    // The Harvest preview is the exported document, set as a page: its notes lose the direction controls, and
    // each line reads by the ordinary rules for mixed text.
    handle.setView("harvest");
    expect(directionFindings(document, { controlsOnly: "#harvest-doc" }), "harvest").toEqual([]);
  });

  it("in what a person types, as they type it", () => {
    h = harness();
    const store = h.device("facilitator");
    h.mount(store, "setup");
    const client = $("#f-client") as HTMLInputElement;
    client.value = X;
    client.dispatchEvent(new Event("input", { bubbles: true }));
    expect(text("#ws-name")).toBe(SHOWN);
    expect(text('.ws-item[aria-current="true"] .t')).toBe(SHOWN);
    expect(client.value).toBe(X);
    expect(store.workshop.client).toBe(X);
    expect(injected()).toEqual([]);
    expect(directionFindings()).toEqual([]);
  });
});
