// The room clock as everyone sees it: time left and the round's phase, in the game's words, derived from the
// stored clock and the server time (deriveClock). Read-only everywhere but the control room, which writes it with
// the @gt/model transitions. A mounted clock ticks on its own while a round runs and the page is visible, and
// says the time call and the end of the round once each through a live region.

import { clockPreset, deriveClock, type RoomClock } from "@gt/model";
import type { CompanionStore } from "../store/types.ts";

/** How a clock reads at one moment. */
export interface ClockDisplay {
  /** Time left as m:ss: the whole round before it starts. */
  time: string;
  /** One or two words: "Not started", "Round 2", "Paused", "Final lap", "Time called", "Time's up". */
  phase: string;
  /** What it means for the tables, in the game's words. */
  detail: string;
  state: "idle" | "running" | "paused" | "final-lap" | "called" | "ended";
  /** The round's progress, 0 to 1. */
  fraction: number;
  /** Where the time call falls in the round, 0 to 1. */
  callFraction: number;
  /** Whether it counts down right now, so the display needs ticking. */
  ticking: boolean;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Minutes and seconds, rounded up, so "0:00" shows only once the time is gone. */
export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

const minutesWord = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  return `${m} ${m === 1 ? "minute" : "minutes"}`;
};

/** Whether this round has a final lap: every preset but the lightning round, and any custom round. */
export const hasFinalLap = (clock: RoomClock): boolean => clockPreset(clock.preset)?.finalLap ?? true;

/** The round's name for the facilitator's picker and the idle line: a preset's label, or "Custom round". */
export const roundLabel = (clock: RoomClock): string => clockPreset(clock.preset)?.label ?? "Custom round";

export function clockDisplay(clock: RoomClock, now: number): ClockDisplay {
  const v = deriveClock(clock, now);
  const finalLap = hasFinalLap(clock);
  const fraction = clock.durationMs > 0 ? Math.min(1, v.elapsed / clock.durationMs) : 0;
  const callFraction = clock.durationMs > 0 ? Math.min(1, clock.callAtMs / clock.durationMs) : 0;
  const base = { fraction, callFraction, time: fmtClock(v.remaining) };
  const round = `Round ${Math.max(1, clock.round)}`;
  const callIn = `Time call in ${fmtClock(v.untilCall)}`;
  if (clock.status === "idle") {
    return {
      ...base,
      phase: "Not started",
      detail: `${roundLabel(clock)}: ${minutesWord(clock.durationMs)}, time called at minute ${Math.round(clock.callAtMs / 60_000)}.`,
      state: "idle",
      ticking: false,
    };
  }
  if (v.ended) {
    // A round ended early reads as over, not as minutes still left.
    return {
      ...base,
      time: fmtClock(0),
      fraction: 1,
      phase: "Time's up",
      detail: finalLap ? "Most points wins, then fewest cards." : "Fewest cards wins.",
      state: "ended",
      ticking: false,
    };
  }
  if (v.paused) {
    const where = v.finalLap ? "Final lap" : v.called ? "Time called" : `${round} · ${callIn.toLowerCase()}`;
    return { ...base, phase: "Paused", detail: `${where}.`, state: "paused", ticking: false };
  }
  if (v.finalLap) {
    return {
      ...base,
      phase: "Final lap",
      detail: "Time is called. Finish the turn, then the host picks one numbered card from each hand.",
      state: "final-lap",
      ticking: true,
    };
  }
  if (v.called) {
    return {
      ...base,
      phase: "Time called",
      detail: "Fewest cards wins. There is no final lap.",
      state: "called",
      ticking: true,
    };
  }
  return { ...base, phase: round, detail: `${callIn}.`, state: "running", ticking: true };
}

/**
 * What a screen reader hears, once each per round: the time call (with the final lap) and the end. A new round
 * says nothing as it starts, unless its time is called from the first minute.
 */
export function clockAnnouncement(
  before: { round: number; called: boolean; ended: boolean },
  clock: RoomClock,
  now: number,
): string {
  const v = deriveClock(clock, now);
  if (clock.status === "idle") return "";
  const newRound = clock.round !== before.round;
  if (v.ended && !before.ended && !newRound) return "Time's up.";
  if (v.called && (!before.called || newRound) && !v.ended) {
    return hasFinalLap(clock) ? "Time is called. Final lap." : "Time is called. Fewest cards wins.";
  }
  return "";
}

// ---------------------------------------------------------------- a clock on screen

export interface ClockMountOptions {
  store: Pick<CompanionStore, "live" | "serverNow" | "on">;
  /** Read the time call and the end out (a live region). Leave out for a clock that keeps quiet. */
  announce?: (msg: string) => void;
  /** Draw the clock. Called on every tick and every change. */
  render(display: ClockDisplay, clock: RoomClock): void;
  /** How often to redraw while a round runs. */
  tickMs?: number;
}

export interface MountedClock {
  /** Redraw now (after the clock was written on this device). */
  update(): void;
  destroy(): void;
}

/**
 * Keep a clock on screen in step with the room: redraw when the stored clock changes ("live") and tick while a
 * round runs and the page is visible. While the page is hidden nothing ticks and nothing is said; on return the
 * clock reads the current state again quietly, so a time call that passed while away is not read out late.
 */
export function mountClock(opts: ClockMountOptions): MountedClock {
  const { store } = opts;
  const tickMs = opts.tickMs ?? 250;
  let timer: ReturnType<typeof setInterval> | null = null;
  let seen: { round: number; called: boolean; ended: boolean } | null = null;
  let destroyed = false;

  const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

  const observe = (quiet: boolean): void => {
    const clock = store.live.clock;
    const now = store.serverNow();
    const v = deriveClock(clock, now);
    if (!quiet && seen && opts.announce) {
      const msg = clockAnnouncement(seen, clock, now);
      if (msg) opts.announce(msg);
    }
    seen = { round: clock.round, called: v.called, ended: v.ended };
  };

  const stop = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const draw = (quiet = false): void => {
    if (destroyed) return;
    const clock = store.live.clock;
    const display = clockDisplay(clock, store.serverNow());
    observe(quiet || hidden());
    opts.render(display, clock);
    if (display.ticking && !hidden()) {
      if (timer === null) timer = setInterval(() => draw(), tickMs);
    } else stop();
  };

  const onVisibility = (): void => {
    if (hidden()) stop();
    else draw(true);
  };

  const off = store.on("live", () => draw());
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  draw(true);

  return {
    update: () => draw(),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stop();
      off();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
