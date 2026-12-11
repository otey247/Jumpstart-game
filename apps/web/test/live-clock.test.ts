// @vitest-environment happy-dom
// The room clock: how it reads in each phase, what it says out loud (each once), how a clock on screen ticks
// and rests while the page is hidden, and the clock in the companion's header.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callTimeNow,
  endClock,
  idleClock,
  pauseClock,
  resetClock,
  resumeClock,
  setClockPreset,
  setCustomClock,
  startClock,
  type RoomClock,
} from "@gt/model";
import {
  clockAnnouncement,
  clockDisplay,
  fmtClock,
  mountClock,
  type ClockDisplay,
  type ClockMountOptions,
} from "../src/companion/clock.ts";
import { $, $maybe, T0, click, harness, text, type Harness } from "./helpers.ts";

const SEC = 1000;
const MIN = 60 * SEC;

let h: Harness | null = null;
let visibility: DocumentVisibilityState = "visible";

afterEach(() => {
  h?.destroy();
  h = null;
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  visibility = "visible";
  document.body.innerHTML = "";
});

function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("how the clock reads", () => {
  const idle = idleClock();

  it("before a round: the whole round and how it runs", () => {
    const d = clockDisplay(idle, T0);
    expect(d).toMatchObject({ time: "25:00", phase: "Not started", state: "idle", ticking: false });
    expect(d.detail).toBe("Standard round: 25 minutes, time called at minute 18.");
    expect(d.callFraction).toBeCloseTo(18 / 25);
    const custom = setCustomClock(idle, { durationMs: 40 * MIN, callAtMs: 30 * MIN });
    expect(clockDisplay(custom, T0).detail).toBe("Custom round: 40 minutes, time called at minute 30.");
  });

  it("while a round runs: time left, the round, and when time is called", () => {
    const d = clockDisplay(startClock(idle, T0), T0 + 61 * SEC);
    expect(d).toMatchObject({ time: "23:59", phase: "Round 1", state: "running", ticking: true });
    expect(d.detail).toBe("Time call in 16:59.");
    expect(d.fraction).toBeCloseTo(61 / (25 * 60));
  });

  it("from the time call: the final lap, or fewest cards wins in the lightning round", () => {
    const running = startClock(idle, T0);
    expect(clockDisplay(running, T0 + 18 * MIN)).toMatchObject({
      time: "7:00",
      phase: "Final lap",
      state: "final-lap",
    });
    expect(clockDisplay(running, T0 + 18 * MIN).detail).toBe(
      "Time is called. Finish the turn, then the host picks one numbered card from each hand.",
    );
    const early = callTimeNow(running, T0 + 5 * MIN);
    expect(clockDisplay(early, T0 + 5 * MIN + SEC).phase).toBe("Final lap");
    const lightning = clockDisplay(startClock(setClockPreset(idle, "lightning"), T0), T0 + 8 * MIN);
    expect(lightning).toMatchObject({ phase: "Time called", state: "called", ticking: true });
    expect(lightning.detail).toBe("Fewest cards wins. There is no final lap.");
  });

  it("paused, over, and back at the start", () => {
    const paused = pauseClock(startClock(idle, T0), T0 + 61 * SEC);
    expect(clockDisplay(paused, T0 + 10 * MIN)).toMatchObject({
      time: "23:59",
      phase: "Paused",
      state: "paused",
      ticking: false,
      detail: "Round 1 · time call in 16:59.",
    });
    expect(clockDisplay(resumeClock(paused, T0 + 10 * MIN), T0 + 10 * MIN + SEC).time).toBe("23:58");
    // A round ended early reads as over: no minutes left on it.
    const ended = endClock(startClock(idle, T0), T0 + 20 * MIN);
    expect(clockDisplay(ended, T0 + 30 * MIN)).toMatchObject({
      time: "0:00",
      fraction: 1,
      phase: "Time's up",
      state: "ended",
      ticking: false,
      detail: "Most points wins, then fewest cards.",
    });
    const lightningOver = clockDisplay(startClock(setClockPreset(idle, "lightning"), T0), T0 + 11 * MIN);
    expect(lightningOver).toMatchObject({ phase: "Time's up", detail: "Fewest cards wins." });
    expect(clockDisplay(resetClock(ended), T0 + 30 * MIN).phase).toBe("Not started");
  });

  it("rounds seconds up, so 0:00 shows only once the time is gone", () => {
    expect(fmtClock(0)).toBe("0:00");
    expect(fmtClock(-5)).toBe("0:00");
    expect(fmtClock(1)).toBe("0:01");
    expect(fmtClock(59_001)).toBe("1:00");
    expect(fmtClock(61_000)).toBe("1:01");
    expect(fmtClock(25 * MIN)).toBe("25:00");
  });
});

describe("what the clock says out loud", () => {
  const running = startClock(idleClock(), T0);
  const seen = (clock: RoomClock, now: number) => {
    const d = clockDisplay(clock, now);
    return { round: clock.round, called: d.state !== "running", ended: d.state === "ended" };
  };

  it("says the time call and the end, once each", () => {
    const before = seen(running, T0 + 17 * MIN);
    expect(clockAnnouncement(before, running, T0 + 18 * MIN)).toBe("Time is called. Final lap.");
    expect(clockAnnouncement(seen(running, T0 + 18 * MIN), running, T0 + 19 * MIN)).toBe("");
    expect(clockAnnouncement(seen(running, T0 + 24 * MIN), running, T0 + 25 * MIN)).toBe("Time's up.");
    expect(clockAnnouncement(seen(running, T0 + 25 * MIN), running, T0 + 26 * MIN)).toBe("");
  });

  it("names the lightning round's ending, and says nothing for a new round or a reset", () => {
    const lightning = startClock(setClockPreset(idleClock(), "lightning"), T0);
    expect(clockAnnouncement(seen(lightning, T0), lightning, T0 + 8 * MIN)).toBe("Time is called. Fewest cards wins.");
    const next = startClock(endClock(running, T0 + MIN), T0 + 2 * MIN);
    expect(clockAnnouncement(seen(running, T0 + 20 * MIN), next, T0 + 2 * MIN)).toBe("");
    expect(clockAnnouncement(seen(running, T0 + 20 * MIN), resetClock(running), T0 + 21 * MIN)).toBe("");
  });
});

describe("a clock on screen", () => {
  /** A store with just what a clock reads: the live clock, the server time, and "live" events. */
  function room(clock: RoomClock) {
    const now = { t: T0 };
    const subs = new Set<() => void>();
    const store = {
      live: { clock, banner: null },
      serverNow: () => now.t,
      on: (type: string, fn: () => void) => {
        if (type === "live") subs.add(fn);
        return () => subs.delete(fn);
      },
    };
    return {
      store: store as unknown as ClockMountOptions["store"],
      now,
      set(next: RoomClock) {
        store.live.clock = next;
        subs.forEach((fn) => fn());
      },
      advance(ms: number) {
        for (let left = ms; left > 0; left -= 50) {
          const step = Math.min(50, left);
          now.t += step;
          vi.advanceTimersByTime(step);
        }
      },
    };
  }

  function mount(r: ReturnType<typeof room>) {
    const frames: ClockDisplay[] = [];
    const said: string[] = [];
    const clock = mountClock({ store: r.store, announce: (m) => said.push(m), render: (d) => frames.push(d) });
    return { frames, said, clock };
  }

  it("draws at once and keeps quiet about what happened before it opened", () => {
    vi.useFakeTimers({ now: T0, toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const r = room(startClock(idleClock(), T0 - 19 * MIN));
    const { frames, said, clock } = mount(r);
    expect(frames.at(-1)?.phase).toBe("Final lap");
    expect(said).toEqual([]);
    clock.destroy();
  });

  it("ticks while a round runs, rests while it is paused, and follows changes from the room", () => {
    vi.useFakeTimers({ now: T0, toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const r = room(idleClock());
    const { frames, clock } = mount(r);
    r.advance(2 * SEC);
    expect(frames).toHaveLength(1);
    r.set(startClock(r.store.live.clock, r.now.t));
    expect(frames.at(-1)).toMatchObject({ time: "25:00", phase: "Round 1" });
    r.advance(SEC);
    expect(frames.length).toBeGreaterThanOrEqual(5);
    expect(frames.at(-1)?.time).toBe("24:59");
    r.set(pauseClock(r.store.live.clock, r.now.t));
    const drawn = frames.length;
    r.advance(10 * SEC);
    expect(frames).toHaveLength(drawn);
    expect(frames.at(-1)).toMatchObject({ phase: "Paused", time: "24:59" });
    clock.destroy();
    r.set(resumeClock(r.store.live.clock, r.now.t));
    expect(frames).toHaveLength(drawn);
  });

  it("says the time call and the end once each, and again in the next round", () => {
    vi.useFakeTimers({ now: T0, toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const short = setCustomClock(idleClock(), { durationMs: 2 * MIN, callAtMs: MIN });
    const r = room(startClock(short, T0));
    const { said, clock } = mount(r);
    r.advance(MIN + SEC);
    expect(said).toEqual(["Time is called. Final lap."]);
    r.advance(30 * SEC);
    expect(said).toEqual(["Time is called. Final lap."]);
    r.advance(30 * SEC);
    expect(said).toEqual(["Time is called. Final lap.", "Time's up."]);
    r.advance(10 * SEC);
    expect(said).toHaveLength(2);
    r.set(startClock(endClock(r.store.live.clock, r.now.t), r.now.t));
    r.advance(MIN + SEC);
    expect(said).toEqual(["Time is called. Final lap.", "Time's up.", "Time is called. Final lap."]);
    clock.destroy();
  });

  it("stops while the page is hidden and catches up quietly when it is back", () => {
    vi.useFakeTimers({ now: T0, toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const r = room(startClock(idleClock(), T0 - (18 * MIN - 2 * SEC)));
    const { frames, said, clock } = mount(r);
    setVisibility("hidden");
    const drawn = frames.length;
    r.advance(5 * SEC);
    expect(frames).toHaveLength(drawn);
    setVisibility("visible");
    expect(frames.at(-1)?.phase).toBe("Final lap");
    expect(said).toEqual([]);
    r.advance(SEC);
    expect(frames.length).toBeGreaterThan(drawn + 1);
    clock.destroy();
  });
});

describe("the room clock in the companion's header", () => {
  it("shows on every view, follows the facilitator's clock, and says the time call", () => {
    h = harness();
    const facilitator = h.device("facilitator");
    const scribe = h.device("scribe");
    h.mount(scribe, "log");
    expect($("#room-clock").getAttribute("role")).toBe("timer");
    expect(text("#room-clock-time")).toBe("25:00");
    expect(text("#room-clock-phase")).toBe("Not started");
    expect($("#room-clock").dataset.state).toBe("idle");

    facilitator.setClock(startClock(facilitator.live.clock, h.clock.t - (18 * MIN - 2 * SEC)));
    expect(text("#room-clock-time")).toBe("7:02");
    expect(text("#room-clock-phase")).toBe("Round 1");
    expect(text("#room-clock-detail")).toBe(". Time call in 0:02.");
    h.advance(2500);
    expect($("#room-clock").dataset.state).toBe("final-lap");
    expect(text("#room-clock-phase")).toBe("Final lap");
    expect(text("#sr-timer")).toBe("Time is called. Final lap.");

    click('.tab[data-view="board"]');
    expect($maybe("#room-clock")).not.toBeNull();
    expect(text("#room-clock-phase")).toBe("Final lap");
    // Read-only here: the companion has no clock controls.
    expect($maybe("#rc-actions")).toBeNull();
  });
});
