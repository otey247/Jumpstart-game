import { describe, expect, it } from "vitest";
import { GAME, SESSION } from "@gt/content";
import {
  CLOCK_LIMITS,
  CLOCK_PRESETS,
  CUSTOM_PRESET,
  addClockMinute,
  callTimeNow,
  clockPreset,
  deriveClock,
  endClock,
  idleClock,
  normalizeClock,
  pauseClock,
  resetClock,
  resumeClock,
  setClockPreset,
  setCustomClock,
  startClock,
  type RoomClock,
} from "@gt/model";

const MIN = 60_000;
const T0 = Date.parse("2026-12-11T09:00:00.000Z");
const at = (minutes: number) => T0 + minutes * MIN;

describe("clock presets", () => {
  const preset = (id: string) => clockPreset(id)!;

  it("have ids, sentence-case labels, and timings", () => {
    expect(CLOCK_PRESETS.map((p) => p.id)).toEqual(["standard", "shortened", "full-game", "lightning"]);
    for (const p of CLOCK_PRESETS) {
      expect(p.label).toMatch(/^[A-Z][a-z]+(?:[ -][a-z]+)*$/);
      expect(p.callAtMs).toBeLessThan(p.durationMs);
    }
    expect(clockPreset("constructor")).toBeNull();
    expect(clockPreset(CUSTOM_PRESET)).toBeNull();
  });

  it("follow the game rules for the standard round: 25 minutes, time at 18, then the final lap", () => {
    expect(preset("standard")).toMatchObject({ durationMs: 25 * MIN, callAtMs: 18 * MIN, finalLap: true });
    for (const id of ["current-state", "use-cases", "deep-dive"]) {
      expect([SESSION[id]!.roundMinutes, SESSION[id]!.callTimeAtMinute]).toEqual([25, 18]);
    }
    const ending = GAME.rules.full.map((s) => s.text).join(" ");
    expect(ending).toContain("The host calls time at minute 18 of a 25-minute round");
    expect(ending).toContain("Then comes the final lap");
  });

  it("follow the timing note for the shortened round: 20 minutes, time at 14", () => {
    expect(preset("shortened")).toMatchObject({ durationMs: 20 * MIN, callAtMs: 14 * MIN, finalLap: true });
    expect(SESSION["current-state"]!.timingNote).toContain("a 20-minute round with time called at minute 14");
    expect(SESSION["use-cases"]!.timingNote).toContain("a 20-minute round with time called at minute 14");
  });

  it("follow the Full game's two games: 16 minutes each, time at 12", () => {
    expect(preset("full-game")).toMatchObject({ durationMs: 16 * MIN, callAtMs: 12 * MIN, finalLap: true });
    for (const g of SESSION.full!.games!) expect([g.minutes, g.callTimeAtMinute]).toEqual([16, 12]);
  });

  it("follow the Lightning round variant: 10 minutes, time at 8, no final lap", () => {
    expect(preset("lightning")).toMatchObject({ durationMs: 10 * MIN, callAtMs: 8 * MIN, finalLap: false });
    const variant = (id: string) => GAME.rules.variants.find((v) => v.id === id)!;
    expect(variant("lightning").name).toBe("Lightning round");
    expect(variant("lightning").when).toContain("A 10-minute warm-up");
    expect(variant("lightning").changes.join(" ")).toContain("At minute 8, fewest cards wins; there is no final lap.");
  });
});

describe("normalizeClock", () => {
  it("gives an idle standard clock for anything unreadable", () => {
    for (const v of [null, undefined, "x", 4, [], {}]) expect(normalizeClock(v)).toEqual(idleClock());
  });

  it("clamps timings and keeps them consistent", () => {
    const c = normalizeClock({
      preset: CUSTOM_PRESET,
      durationMs: 10,
      callAtMs: 999 * MIN,
      status: "idle",
      round: "3",
    });
    expect(c.durationMs).toBe(CLOCK_LIMITS.minDurationMs);
    expect(c.callAtMs).toBe(c.durationMs);
    expect(c.round).toBe(3);
    expect(normalizeClock({ durationMs: 999 * MIN }).durationMs).toBe(CLOCK_LIMITS.maxDurationMs);
    expect(normalizeClock({ preset: "nonsense" }).preset).toBe("standard");
  });

  it("keeps a custom round set before the start, so Reset keeps its timings", () => {
    const custom = setCustomClock(idleClock(), { durationMs: 7 * MIN, callAtMs: 5 * MIN });
    const stored = normalizeClock(JSON.parse(JSON.stringify(custom)));
    expect(stored).toEqual(custom);
    expect(resetClock(stored)).toMatchObject({ preset: CUSTOM_PRESET, durationMs: 7 * MIN, callAtMs: 5 * MIN });
    expect(normalizeClock({ ...custom, preset: "lightning" })).toMatchObject({
      preset: "lightning",
      durationMs: 7 * MIN,
    });
  });

  it("makes a clock that never started idle, and a running one unpaused", () => {
    expect(normalizeClock({ status: "running", startedAt: 0 }).status).toBe("idle");
    expect(normalizeClock({ status: "ended", startedAt: -5 }).status).toBe("idle");
    expect(normalizeClock({ status: "running", startedAt: T0, pausedAt: T0 + 5 })).toMatchObject({
      status: "running",
      pausedAt: 0,
    });
    expect(normalizeClock({ status: "paused", startedAt: T0, pausedAt: 0 })).toMatchObject({
      status: "paused",
      pausedAt: T0,
    });
    expect(normalizeClock({ status: "idle", startedAt: T0, calledAt: 5 })).toMatchObject({ startedAt: 0, calledAt: 0 });
  });
});

describe("deriveClock", () => {
  const running = startClock(idleClock("standard"), at(0));

  it("counts a running round", () => {
    expect(deriveClock(idleClock(), at(5))).toMatchObject({
      status: "idle",
      elapsed: 0,
      remaining: 25 * MIN,
      called: false,
      ended: false,
      running: false,
    });
    expect(deriveClock(running, at(10))).toMatchObject({
      elapsed: 10 * MIN,
      remaining: 15 * MIN,
      untilCall: 8 * MIN,
      called: false,
      finalLap: false,
      running: true,
    });
  });

  it("calls time at the call time and runs the final lap to the end", () => {
    expect(deriveClock(running, at(18))).toMatchObject({
      called: true,
      calledEarly: false,
      finalLap: true,
      untilCall: 0,
      ended: false,
    });
    expect(deriveClock(running, at(25))).toMatchObject({
      called: true,
      finalLap: false,
      ended: true,
      remaining: 0,
      running: false,
    });
    expect(deriveClock(running, at(40))).toMatchObject({ elapsed: 25 * MIN, ended: true });
  });

  it("has no final lap in a round without one", () => {
    const c = startClock(idleClock("lightning"), at(0));
    expect(deriveClock(c, at(8.5))).toMatchObject({ called: true, finalLap: false, ended: false });
  });

  it("never counts before the start (server clocks can disagree by a little)", () => {
    expect(deriveClock(running, at(-1)).elapsed).toBe(0);
  });
});

describe("clock transitions", () => {
  it("pause and resume without losing or gaining time", () => {
    let c: RoomClock = startClock(idleClock(), at(0));
    c = pauseClock(c, at(5));
    expect(deriveClock(c, at(9))).toMatchObject({ status: "paused", paused: true, elapsed: 5 * MIN, running: false });
    c = resumeClock(c, at(9));
    expect(c.pausedMs).toBe(4 * MIN);
    expect(deriveClock(c, at(10)).elapsed).toBe(6 * MIN);
    // Transitions that do not apply return the same clock, so callers can skip the write.
    expect(resumeClock(c, at(11))).toBe(c);
    expect(pauseClock(idleClock(), at(1))).toEqual(idleClock());
    expect(startClock(c, at(12))).toBe(c);
  });

  it("add a minute: before the call it moves with the round", () => {
    let c = startClock(idleClock(), at(0));
    c = addClockMinute(c, at(10));
    expect([c.durationMs, c.callAtMs]).toEqual([26 * MIN, 19 * MIN]);
    expect(deriveClock(c, at(18.5)).called).toBe(false);
    expect(deriveClock(c, at(19)).called).toBe(true);
  });

  it("add a minute: after the call only the round gets longer", () => {
    let c = startClock(idleClock(), at(0));
    c = addClockMinute(c, at(20));
    expect([c.durationMs, c.callAtMs]).toEqual([26 * MIN, 18 * MIN]);
  });

  it("add a minute to a round that ran out starts it counting again", () => {
    let c = startClock(idleClock(), at(0));
    expect(deriveClock(c, at(30)).ended).toBe(true);
    c = addClockMinute(c, at(30));
    expect(c.durationMs).toBe(31 * MIN);
    expect(deriveClock(c, at(30))).toMatchObject({ ended: false, finalLap: true, remaining: MIN });
    expect(addClockMinute(endClock(c, at(30)), at(31)).durationMs).toBe(31 * MIN);
  });

  it("add a minute before the start changes both timings", () => {
    const c = addClockMinute(idleClock(), at(0));
    expect([c.durationMs, c.callAtMs, c.status]).toEqual([26 * MIN, 19 * MIN, "idle"]);
  });

  it("call time early", () => {
    let c = startClock(idleClock(), at(0));
    c = callTimeNow(c, at(12));
    expect(c.calledAt).toBe(12 * MIN);
    expect(deriveClock(c, at(13))).toMatchObject({ called: true, calledEarly: true, finalLap: true, untilCall: 0 });
    expect(callTimeNow(c, at(14))).toBe(c);
    // After the call time, there is nothing to call.
    const late = startClock(idleClock(), at(0));
    expect(callTimeNow(late, at(19))).toBe(late);
    expect(callTimeNow(idleClock(), at(1))).toEqual(idleClock());
    // A call in the very first moment still counts as called.
    expect(callTimeNow(late, at(0)).calledAt).toBe(1);
  });

  it("call time while paused", () => {
    const c = callTimeNow(pauseClock(startClock(idleClock(), at(0)), at(4)), at(6));
    expect(c.calledAt).toBe(4 * MIN);
    expect(deriveClock(c, at(6))).toMatchObject({ called: true, calledEarly: true, paused: true });
  });

  it("end the round and keep its time", () => {
    let c = startClock(idleClock(), at(0));
    c = endClock(c, at(20));
    expect(deriveClock(c, at(40))).toMatchObject({
      status: "ended",
      ended: true,
      elapsed: 20 * MIN,
      finalLap: false,
      running: false,
    });
    const paused = endClock(pauseClock(startClock(idleClock(), at(0)), at(3)), at(9));
    expect(deriveClock(paused, at(9)).elapsed).toBe(3 * MIN);
    expect(endClock(idleClock(), at(1))).toEqual(idleClock());
  });

  it("start the next round after one ends", () => {
    const first = endClock(startClock(idleClock(), at(0)), at(25));
    const second = startClock(first, at(30));
    expect(second).toMatchObject({ status: "running", round: 2, startedAt: at(30), calledAt: 0, pausedMs: 0 });
  });

  it("start the next round with the round's own timings, not the minutes added to the last one", () => {
    const ended = endClock(addClockMinute(startClock(idleClock(), at(0)), at(5)), at(6));
    expect([ended.durationMs, ended.callAtMs]).toEqual([26 * MIN, 19 * MIN]);
    expect(startClock(ended, at(7))).toMatchObject({
      status: "running",
      round: 2,
      durationMs: 25 * MIN,
      callAtMs: 18 * MIN,
    });
    // A custom round goes back to the timings the facilitator set, read back from the document too.
    const custom = setCustomClock(idleClock(), { durationMs: 30 * MIN, callAtMs: 20 * MIN });
    const customEnded = endClock(addClockMinute(addClockMinute(startClock(custom, at(0)), at(5)), at(6)), at(7));
    expect([customEnded.durationMs, customEnded.callAtMs]).toEqual([32 * MIN, 22 * MIN]);
    for (const c of [customEnded, normalizeClock(JSON.parse(JSON.stringify(customEnded)))]) {
      expect(startClock(c, at(8))).toMatchObject({ preset: CUSTOM_PRESET, durationMs: 30 * MIN, callAtMs: 20 * MIN });
    }
    // A minute added before a round starts is that round's.
    expect(startClock(addClockMinute(idleClock(), at(0)), at(1))).toMatchObject({
      durationMs: 26 * MIN,
      callAtMs: 19 * MIN,
    });
  });

  it("start the next round with the timings of the preset chosen last, whatever was chosen before it", () => {
    // Not read back from a document: the change of preset itself says what the round's own timings are.
    const full = setClockPreset(idleClock(), "full-game");
    const ended = endClock(addClockMinute(startClock(full, at(0)), at(1)), at(2));
    expect([ended.durationMs, ended.callAtMs]).toEqual([17 * MIN, 13 * MIN]);
    expect(startClock(ended, at(3))).toMatchObject({ preset: "full-game", durationMs: 16 * MIN, callAtMs: 12 * MIN });
    expect(resetClock(addClockMinute(full, at(0)))).toMatchObject({ durationMs: 16 * MIN, callAtMs: 12 * MIN });
  });

  it("reset to the preset's timings", () => {
    let c = addClockMinute(startClock(idleClock("shortened"), at(0)), at(5));
    c = resetClock(c, at(6));
    expect(c).toMatchObject({
      status: "idle",
      durationMs: 20 * MIN,
      callAtMs: 14 * MIN,
      startedAt: 0,
      pausedMs: 0,
      round: 1,
    });
    const custom = resetClock(setCustomClock(idleClock(), { durationMs: 30 * MIN, callAtMs: 20 * MIN }));
    expect([custom.durationMs, custom.callAtMs]).toEqual([30 * MIN, 20 * MIN]);
    // Minutes added to a custom round are dropped too.
    const longer = resetClock(addClockMinute(startClock(custom, at(0)), at(5)), at(6));
    expect([longer.durationMs, longer.callAtMs]).toEqual([30 * MIN, 20 * MIN]);
  });

  it("switch presets and set a custom round", () => {
    const c = setClockPreset(idleClock(), "full-game");
    expect(c).toMatchObject({ preset: "full-game", durationMs: 16 * MIN, callAtMs: 12 * MIN });
    expect(setClockPreset(c, "nope")).toBe(c);
    const custom = setCustomClock(c, { durationMs: 500 * MIN, callAtMs: 900 * MIN });
    expect(custom).toMatchObject({
      preset: CUSTOM_PRESET,
      durationMs: CLOCK_LIMITS.maxDurationMs,
      callAtMs: CLOCK_LIMITS.maxDurationMs,
    });
    expect(deriveClock(startClock(custom, at(0)), at(10)).finalLap).toBe(false);
  });
});
