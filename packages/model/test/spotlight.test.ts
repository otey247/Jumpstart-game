import { describe, expect, it } from "vitest";
import { spDeckKeys } from "@gt/content";
import {
  mulberry32,
  newSpotlight,
  randomSeed,
  shuffleDeck,
  spotlightAdjust,
  spotlightAdvance,
  spotlightDraw,
  spotlightHasNextGame,
  spotlightPlayerIndex,
  spotlightReinsert,
  spotlightReturnCard,
  spotlightStartPhase,
  spotlightTick,
  spotlightTogglePause,
  spotlightView,
  type Spotlight,
} from "@gt/model";

const T0 = Date.parse("2026-12-11T09:00:00.000Z");
const fresh = (over: Partial<Spotlight> = {}): Spotlight => ({
  ...newSpotlight({ session: "current-state", table: "t_a", seed: 7 }),
  ...over,
});
/** A card on the stage with its read timer started at T0 (15 s read, 30 s answer). */
const reading = (): Spotlight => {
  const r = spotlightDraw(fresh(), { players: 3, now: T0 });
  if (!r.ok) throw new Error(r.reason);
  return r.spotlight;
};

describe("deck", () => {
  it("shuffles the same way for the same seed, as the companion's mulberry32", () => {
    const keys = spDeckKeys("current-state");
    expect(shuffleDeck(keys, 42)).toEqual(shuffleDeck(keys, 42));
    expect(shuffleDeck(keys, 42)).not.toEqual(shuffleDeck(keys, 43));
    expect([...shuffleDeck(keys, 42)].sort()).toEqual([...keys].sort());
    // The companion's generator, value for value.
    const r = mulberry32(1);
    expect([r(), r(), r()].map((x) => x.toFixed(10))).toEqual(["0.6270739406", "0.0027357212", "0.5274470400"]);
  });

  it("starts a table's Spotlight undrawn with the content's timings", () => {
    const sp = newSpotlight({ session: "full", table: "t_a", seed: randomSeed(), game: 1 });
    expect(sp).toMatchObject({
      pos: 0,
      turn: 0,
      dir: 1,
      current: null,
      phase: "idle",
      running: false,
      readSeconds: 15,
      answerSeconds: 30,
      game: 1,
    });
    expect(sp.order.filter((k) => /^[A-Z]\d+$/.test(k)).every((k) => /^[PVO]/.test(k))).toBe(true);
    expect(spotlightHasNextGame(sp)).toBe(false);
    expect(spotlightHasNextGame({ ...sp, game: 0 })).toBe(true);
    expect(spotlightHasNextGame(fresh())).toBe(false);
  });
});

describe("spotlightTick", () => {
  it("does nothing before the timer runs out, or with no timer", () => {
    const sp = reading();
    expect(sp).toMatchObject({ phase: "read", running: true, endsAt: T0 + 15_000, total: 15_000 });
    expect(spotlightTick(sp, T0 + 14_999)).toBeNull();
    expect(spotlightTick(fresh(), T0 + 99_000)).toBeNull();
    expect(spotlightTick({ ...sp, running: false }, T0 + 99_000)).toBeNull();
  });

  it("moves read to answer, ending at endsAt plus the answer time, whenever it is computed", () => {
    const sp = reading();
    const early = spotlightTick(sp, T0 + 15_000)!;
    const late = spotlightTick(sp, T0 + 29_000)!;
    expect(early).toEqual(late);
    expect(early).toMatchObject({
      phase: "answer",
      running: true,
      endsAt: T0 + 45_000,
      total: 30_000,
      remaining: 30_000,
    });
  });

  it("chains to time when both timers have run out", () => {
    const sp = reading();
    const done = spotlightTick(sp, T0 + 60_000)!;
    expect(done).toMatchObject({ phase: "time", running: false, remaining: 0 });
    expect(spotlightTick(spotlightTick(sp, T0 + 20_000)!, T0 + 60_000)).toEqual(done);
  });

  it("is idempotent", () => {
    const sp = reading();
    for (const now of [T0 + 15_000, T0 + 30_000, T0 + 45_000, T0 + 90_000]) {
      const next = spotlightTick(sp, now)!;
      expect(spotlightTick(next, now)).toBeNull();
    }
  });

  it("gives two editors the same transition", () => {
    const sp = reading();
    const a = spotlightTick(structuredClone(sp), T0 + 16_000);
    const b = spotlightTick(structuredClone(sp), T0 + 44_000);
    expect(a).toEqual(b);
  });
});

describe("spotlightView", () => {
  it("shows the read time before a draw", () => {
    expect(spotlightView(fresh(), T0)).toEqual({
      phase: "idle",
      running: false,
      paused: false,
      remaining: 15_000,
      total: 15_000,
      fraction: 1,
    });
  });

  it("derives the phase and time left without anyone writing the transition", () => {
    const sp = reading();
    expect(spotlightView(sp, T0 + 5_000)).toMatchObject({ phase: "read", remaining: 10_000, fraction: 10 / 15 });
    expect(spotlightView(sp, T0 + 25_000)).toMatchObject({ phase: "answer", remaining: 20_000, total: 30_000 });
    expect(spotlightView(sp, T0 + 50_000)).toMatchObject({ phase: "time", remaining: 0, running: false, fraction: 0 });
  });

  it("shows a paused timer's time left", () => {
    const paused = spotlightTogglePause(reading(), T0 + 4_000);
    expect(spotlightView(paused, T0 + 100_000)).toMatchObject({
      phase: "read",
      paused: true,
      running: false,
      remaining: 11_000,
    });
  });

  it("shows no time for an action card", () => {
    const sp = spotlightStartPhase(
      fresh({ current: { key: "build-on-it#1", turn: 0, at: "2026-12-11T09:00:00.000Z" } }),
      "action",
      T0,
    );
    expect(spotlightView(sp, T0 + 1)).toMatchObject({ phase: "action", remaining: 0, running: false, paused: false });
  });
});

describe("pause and adjust", () => {
  it("pause and resume keep the time left", () => {
    const paused = spotlightTogglePause(reading(), T0 + 5_000);
    expect(paused).toMatchObject({ running: false, remaining: 10_000 });
    const resumed = spotlightTogglePause(paused, T0 + 60_000);
    expect(resumed).toMatchObject({ running: true, endsAt: T0 + 70_000 });
    expect(spotlightTogglePause(fresh(), T0)).toEqual(fresh());
  });

  it("pausing after the timer ran out applies the transition first", () => {
    const sp = spotlightTogglePause(reading(), T0 + 20_000);
    expect(sp).toMatchObject({ phase: "answer", running: false, remaining: 25_000 });
  });

  it("adds and takes seconds, never below one", () => {
    const sp = reading();
    expect(spotlightAdjust(sp, 5, T0 + 5_000)).toMatchObject({ remaining: 15_000, total: 15_000, endsAt: T0 + 20_000 });
    expect(spotlightAdjust(sp, -60, T0 + 5_000)).toMatchObject({ remaining: 1_000, endsAt: T0 + 6_000 });
    const paused = spotlightTogglePause(sp, T0 + 5_000);
    expect(spotlightAdjust(paused, 10, T0 + 9_000)).toMatchObject({
      remaining: 20_000,
      total: 20_000,
      running: false,
      endsAt: paused.endsAt,
    });
  });

  it("gives more time after time is up by restarting the answer timer", () => {
    const time = spotlightTick(reading(), T0 + 60_000)!;
    expect(spotlightAdjust(time, 5, T0 + 61_000)).toMatchObject({
      phase: "answer",
      running: true,
      total: 5_000,
      remaining: 5_000,
      endsAt: T0 + 66_000,
    });
    expect(spotlightAdjust(time, -5, T0 + 61_000)).toMatchObject({ phase: "time", answerSeconds: 25 });
  });

  it("changes the answer time setting when no timer runs", () => {
    expect(spotlightAdjust(fresh(), 15, T0).answerSeconds).toBe(45);
    expect(spotlightAdjust(fresh(), -100, T0).answerSeconds).toBe(5);
    expect(spotlightAdjust(fresh({ answerSeconds: 590 }), 30, T0).answerSeconds).toBe(600);
  });
});

describe("draw, return, and turns", () => {
  it("draws the top card for the player in turn and starts the read timer", () => {
    const sp = fresh();
    const r = spotlightDraw(sp, { players: 3, now: T0, at: "2026-12-11T09:00:00.000Z" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.spotlight).toMatchObject({
      pos: 1,
      drawn: 1,
      phase: "read",
      running: true,
      current: { key: sp.order[0], turn: 0, at: "2026-12-11T09:00:00.000Z" },
    });
    expect(sp.pos).toBe(0); // the input is not changed
  });

  it("refuses to draw without players, over a card in play, or from an empty deck", () => {
    expect(spotlightDraw(fresh(), { players: 0, now: T0 })).toEqual({ ok: false, reason: "no-players" });
    expect(spotlightDraw(reading(), { players: 3, now: T0 })).toEqual({ ok: false, reason: "card-in-play" });
    const empty = fresh();
    expect(spotlightDraw({ ...empty, pos: empty.order.length }, { players: 3, now: T0 })).toEqual({
      ok: false,
      reason: "deck-empty",
    });
    const full = newSpotlight({ session: "full", table: "t_a", seed: 1 });
    expect(spotlightDraw({ ...full, pos: full.order.length }, { players: 3, now: T0 })).toEqual({
      ok: false,
      reason: "game-done",
    });
  });

  it("Switch lens brings that lens's next card to the top", () => {
    const sp = fresh({ nextLens: "data" });
    const r = spotlightDraw(sp, { players: 2, now: T0 });
    if (!r.ok) throw new Error(r.reason);
    expect(r.spotlight.current!.key).toMatch(/^D\d+$/);
    expect(r.spotlight.nextLens).toBeNull();
    expect([...r.spotlight.order].sort()).toEqual([...sp.order].sort());
  });

  it("Build on it on the stage lets the same player draw again, with no timer for the action", () => {
    const order = ["build-on-it#1", "W1", "W2"];
    const first = spotlightDraw(fresh({ order }), { players: 2, now: T0 });
    if (!first.ok) throw new Error(first.reason);
    expect(first.spotlight).toMatchObject({ phase: "action", running: false });
    const second = spotlightDraw(first.spotlight, { players: 2, now: T0 + 1 });
    if (!second.ok) throw new Error(second.reason);
    expect(second.spotlight).toMatchObject({ buildOn: true, current: { key: "W1", turn: 0 }, phase: "read" });
  });

  it("returns a card into the undrawn part of the deck, deterministically", () => {
    const sp = reading();
    const key = sp.current!.key;
    const back = spotlightReturnCard(sp);
    expect(back).toMatchObject({ current: null, phase: "idle", running: false, pos: 0 });
    expect(back.order.indexOf(key)).toBeGreaterThan(0);
    expect(back.order).toHaveLength(sp.order.length);
    expect(spotlightReturnCard(sp)).toEqual(back);
    expect(spotlightReinsert(sp, key)).toEqual(spotlightReinsert(sp, key));
    expect(spotlightReturnCard(fresh())).toEqual(fresh());
  });

  it("passes the turn in the current direction", () => {
    const sp = reading();
    expect(spotlightAdvance(sp, 3).turn).toBe(1);
    expect(spotlightAdvance(sp, 3, 2).turn).toBe(2);
    expect(spotlightAdvance({ ...sp, dir: -1 }, 3).turn).toBe(2);
    expect(spotlightAdvance({ ...sp, current: null, turn: 2 }, 3).turn).toBe(0);
    expect(spotlightPlayerIndex({ ...sp, current: null, turn: 4 }, 3)).toBe(1);
    expect(spotlightPlayerIndex(sp, 0)).toBe(-1);
  });
});
