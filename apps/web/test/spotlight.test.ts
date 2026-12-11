// @vitest-environment happy-dom
// Spotlight on a shared screen, with an injected server clock: draw, the read and answer timers, pause, adjust,
// return, and resolve. Writers write only on transitions; viewers follow along and never write.

import { afterEach, describe, expect, it } from "vitest";
import { SPOT_SECONDS } from "@gt/content";
import { spotlightView, type Spotlight } from "@gt/model";
import type { LocalStore } from "../src/store/local-store.ts";
import { $, $$, $maybe, T1, WID, click, entryOf, fill, harness, press, text, value, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(() => h.destroy());

/** The game's default read and answer times, in milliseconds. */
const READ = SPOT_SECONDS.read * 1000;
const ANSWER = SPOT_SECONDS.answer * 1000;
const clockText = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const stored = (store: LocalStore): Spotlight => {
  const sp = store.workshop.spotlights[T1];
  if (!sp) throw new Error("No Spotlight stored for the first table");
  return sp;
};
const serverSp = (): Spotlight => h.workspace.copy(WID)!.workshop.spotlights[T1]!;
const announced = (): string => {
  h.advance(40);
  return text("#sr-timer");
};

function openSpotlight(role: "facilitator" | "scribe" = "facilitator"): LocalStore {
  h = harness();
  const store = h.device(role);
  const handle = h.mount(store, "spotlight");
  handle.api.stackSpotlight(["W1", "their-side", "W2", "park-it", "W3"]);
  return store;
}

describe("Spotlight timers", () => {
  it("draws a card, runs the read timer, then the answer timer, then calls time", () => {
    const store = openSpotlight();
    const t0 = h.clock.t;
    click("#sp-draw");
    let sp = stored(store);
    expect(sp.current).toMatchObject({ key: "W1", turn: 0 });
    expect(sp).toMatchObject({ phase: "read", running: true, endsAt: t0 + READ });
    expect(serverSp().current?.key).toBe("W1");
    expect(text(".sp-player")).toBe("Ana");
    expect(text("#sp-phase")).toBe("Read");
    expect(text("#sp-clock")).toBe(clockText(READ));
    expect(document.activeElement?.id).toBe("sp-text");

    h.advance(5_000);
    expect(text("#sp-clock")).toBe(clockText(READ - 5_000));
    expect(stored(store).phase).toBe("read");

    // The read timer runs out: the writer records the answer phase, once.
    h.advance(READ - 5_000 + 200);
    sp = stored(store);
    expect(sp).toMatchObject({ phase: "answer", running: true, endsAt: t0 + READ + ANSWER });
    expect(text("#sp-phase")).toBe("Answer");
    expect(announced()).toBe(`Answer: ${SPOT_SECONDS.answer} seconds.`);

    h.advance(ANSWER - 10_000);
    expect(text("#sp-clock")).toBe("0:10");
    expect(announced()).toBe("10 seconds.");

    h.advance(10_000);
    expect(stored(store)).toMatchObject({ phase: "time", running: false, remaining: 0 });
    expect(text("#sp-phase")).toBe("Time");
    expect($("#sp-clock").classList.contains("is-time")).toBe(true);
    expect(announced()).toBe("Time.");
  });

  it("skips to the answer, pauses and resumes, and adjusts by five seconds", () => {
    const store = openSpotlight();
    click("#sp-draw");
    click("#sp-skip");
    expect(stored(store)).toMatchObject({ phase: "answer", running: true, total: ANSWER });
    h.advance(5_000);

    click("#sp-pause");
    const left = ANSWER - 5_000;
    expect(stored(store)).toMatchObject({ phase: "answer", running: false, remaining: left });
    expect(text("#sp-phase")).toBe("Answer · paused");
    expect(announced()).toBe("Timer paused.");
    h.advance(20_000);
    expect(text("#sp-clock")).toBe(clockText(left));
    expect(stored(store).phase).toBe("answer");

    click("#sp-pause");
    expect(stored(store)).toMatchObject({ running: true, endsAt: h.clock.t + left });
    expect(announced()).toBe("Timer resumed.");

    const remaining = (): number => spotlightView(stored(store), h.clock.t).remaining;
    let r0 = remaining();
    click('[data-act="sp-plus"]');
    expect(remaining()).toBe(r0 + 5_000);
    expect(text("#sr-timer")).toBe("");
    h.advance(40);
    expect(text("#sr-timer")).toBe(`${clockText(r0 + 5_000)} left.`);
    r0 = remaining();
    click('[data-act="sp-minus"]');
    click('[data-act="sp-minus"]');
    expect(remaining()).toBe(r0 - 10_000);
    // The keyboard does the same, away from the text fields.
    (document.activeElement as HTMLElement | null)?.blur();
    press("+");
    expect(remaining()).toBe(r0 - 5_000);
    press("p");
    expect(stored(store).running).toBe(false);
  });

  it("adds five seconds after time, restarting the answer timer without changing the default", () => {
    const store = openSpotlight();
    click("#sp-draw");
    click("#sp-skip");
    h.advance(ANSWER + 200);
    expect(stored(store).phase).toBe("time");
    click('[data-act="sp-plus"]');
    expect(stored(store)).toMatchObject({
      phase: "answer",
      running: true,
      total: 5_000,
      answerSeconds: SPOT_SECONDS.answer,
    });
    expect(announced()).toBe("5 more seconds.");
    h.advance(5_200);
    expect(stored(store).phase).toBe("time");
  });

  it("changes the answer time between turns", () => {
    const store = openSpotlight();
    click('[data-act="sp-plus"]');
    expect(stored(store).answerSeconds).toBe(SPOT_SECONDS.answer + 5);
    expect(text("#toasts")).toContain(`Answer timer set to ${SPOT_SECONDS.answer + 5} seconds`);
    fill("#sp-read", "20");
    expect(stored(store).readSeconds).toBe(20);
    expect(text("#sp-clock")).toBe("0:20");
  });
});

describe("Spotlight turns", () => {
  it("resolves an answer into a note, passes the turn, and undoes back to the card", () => {
    const store = openSpotlight();
    click("#sp-draw");
    fill("#sp-text", "Referrals arrive by fax.");
    press("m", { code: "KeyM", altKey: true });
    press("Enter");
    const e = store.workshop.entries.at(-1)!;
    expect(e).toMatchObject({ card: "W1", who: "Ana", tag: "measured", source: "spotlight", table: T1 });
    expect(entryOf(h.workspace.copy(WID)!.workshop, e.id)).toBeDefined();
    let sp = stored(store);
    expect(sp).toMatchObject({ current: null, phase: "idle", running: false, turn: 1 });
    expect(text(".sp-player")).toBe("Ben");
    expect(text(".toast.has-action")).toContain("Saved to Workflow. Next: Ben");
    expect(document.activeElement?.id).toBe("sp-draw");

    // Undo puts the note away and the card back on the stage, with the draft.
    press("z", { ctrlKey: true });
    expect(entryOf(store.workshop, e.id)).toBeUndefined();
    sp = stored(store);
    expect(sp.current?.key).toBe("W1");
    expect(text(".sp-player")).toBe("Ana");
    expect(value("#sp-text")).toBe("Referrals arrive by fax.");
  });

  it("sends a card back with Name it, into the deck and not on top", () => {
    const store = openSpotlight();
    click("#sp-draw");
    const before = stored(store);
    click('[data-act="sp-outcome"][data-id="name-it"]');
    const sp = stored(store);
    expect(store.workshop.entries.at(-1)).toMatchObject({ card: "W1", outcome: "name-it" });
    expect(sp.current).toBeNull();
    expect(sp.order.indexOf("W1")).toBeGreaterThan(before.pos - 1);
    expect(sp.order[sp.pos]).not.toBe("W1");
  });

  it("returns the card on the stage to the deck", () => {
    const store = openSpotlight();
    click("#sp-draw");
    ($("#sp-settings") as HTMLDetailsElement).open = true;
    click('[data-act="sp-return"]');
    const sp = stored(store);
    expect(sp).toMatchObject({ current: null, phase: "idle", running: false, pos: 0 });
    expect(sp.order.slice(1)).toContain("W1");
    expect(text("#toasts")).toContain("Card returned to the deck");
    expect(store.workshop.entries.filter((e) => e.source === "spotlight")).toHaveLength(0);
  });

  it("reverses play after Their side and skips a player after Park it", () => {
    const store = openSpotlight();
    click("#sp-draw");
    fill("#sp-text", "Referrals arrive by fax.");
    press("Enter");
    // Ben draws Their side: play runs the other way, so Ana is next after the move.
    click("#sp-draw");
    expect(text(".sp-player")).toBe("Ben");
    expect(text(".sp-next")).toContain("Then Ana");
    fill("#sp-text", "Clinics see the fax as the fastest way to reach us.");
    press("Enter");
    expect(store.workshop.entries.at(-1)).toMatchObject({ type: "their-side", action: "their-side", who: "Ben" });
    expect(stored(store)).toMatchObject({ dir: -1, turn: 0 });
    expect(text(".sp-player")).toBe("Ana");
  });

  it("asks for the players first at a table without any", () => {
    h = harness("blank");
    const store = h.device("facilitator");
    h.mount(store, "spotlight");
    expect(text("#spp-h")).toBe("Who is playing?");
    expect($maybe("#sp-draw")).toBeNull();
    fill("#sp-players", "Priya, Sam, Jordan");
    click('[data-act="sp-set-players"]');
    expect(store.workshop.tables[0]?.players).toEqual(["Priya", "Sam", "Jordan"]);
    expect(text(".sp-player")).toBe("Priya");
  });
});

describe("following a Spotlight that someone else runs", () => {
  it("shows the stage and the derived timer, and never writes", () => {
    h = harness();
    const runner = h.device("facilitator", { id: "p_runner" });
    const viewer = h.device("participant");
    h.mount(viewer, "spotlight");
    expect($maybe("#sp-draw")).toBeNull();
    expect($maybe("#sp-pause")).toBeNull();
    expect(text("#view-spotlight .reason")).toContain("You follow it live here.");
    expect(($("#sp-read") as HTMLInputElement).disabled).toBe(true);

    // The runner draws on another device.
    const sp = runner.workshop.spotlights[T1]!;
    const key = sp.order[sp.pos]!;
    runner.workshop.spotlights[T1] = {
      ...sp,
      pos: sp.pos + 1,
      drawn: 1,
      current: { key, turn: 0, at: new Date(h.clock.t).toISOString() },
      phase: "read",
      running: true,
      total: READ,
      remaining: READ,
      endsAt: h.clock.t + READ,
    };
    runner.touch();
    h.flush();
    expect(stored(viewer).current?.key).toBe(key);
    expect(text("#turn-h")).toBe("Now answering");
    expect(text("#sp-phase")).toBe("Read");
    expect($maybe("#sp-text")).toBeNull();

    // Time passes with nobody writing the transition: the viewer shows the answer phase from the clock alone.
    h.advance(READ + 5_000);
    expect(text("#sp-phase")).toBe("Answer");
    expect(text("#sp-clock")).toBe(clockText(ANSWER - 5_000));
    expect(stored(viewer).phase).toBe("read");
    expect(stored(runner).phase).toBe("read");
    expect(announced()).toBe(`Answer: ${SPOT_SECONDS.answer} seconds.`);
  });

  it("lets a scribe follow another table's Spotlight without running it", () => {
    h = harness();
    const scribe = h.device("scribe");
    h.mount(scribe, "spotlight");
    expect($maybe("#sp-draw")).not.toBeNull();
    ($("#sp-settings") as HTMLDetailsElement).open = true;
    click('[data-act="sp-table"][data-id="t_billing"]');
    expect($maybe("#sp-draw")).toBeNull();
    expect(text("#view-spotlight .reason")).toContain("this table’s scribe runs its Spotlight");
    expect($$(".sp-order li").map((li) => li.textContent)).toEqual(["Eli", "Fay", "Gus"]);
    press(" ");
    expect(scribe.workshop.spotlights.t_billing ?? null).toBeNull();
  });
});
