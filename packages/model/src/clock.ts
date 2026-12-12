// The room clock (docs/architecture.md, "Time"): presets from the game rules, normalization, the derived
// view every device computes from stored state, and pure transitions. Every function takes the server time
// it should act at, so facilitators' devices agree and tests need no fake timers.

import { DEFAULT_SESSION, SESSION } from "@gt/content";
import { int, isRecord, num } from "./text.ts";
import type { ClockStatus, RoomClock } from "./types.ts";

const MINUTE = 60_000;

export interface ClockPreset {
  id: string;
  /** Sentence case, for the facilitator's preset picker. */
  label: string;
  durationMs: number;
  /** When time is called, from the round start. */
  callAtMs: number;
  /** Whether a final lap follows the time call. */
  finalLap: boolean;
}

const standardDeck = SESSION[DEFAULT_SESSION];
const fullGame = SESSION.full?.games?.[0];

/**
 * Round timings from the game rules (vendor/ground-truth/ground-truth-cards.json). The content tests in
 * test/clock.test.ts fail if the rules stop saying so.
 */
export const CLOCK_PRESETS: readonly ClockPreset[] = Object.freeze([
  // sessionDecks[].roundMinutes and callTimeAtMinute (25 and 18), and rules.full "Ending the round":
  // "The host calls time at minute 18 of a 25-minute round ... Then comes the final lap".
  Object.freeze({
    id: "standard",
    label: "Standard round",
    durationMs: (standardDeck?.roundMinutes ?? 25) * MINUTE,
    callAtMs: (standardDeck?.callTimeAtMinute ?? 18) * MINUTE,
    finalLap: true,
  }),
  // sessionDecks current-state and use-cases timingNote: when the optional capability demonstration runs,
  // "a 20-minute round with time called at minute 14".
  Object.freeze({
    id: "shortened",
    label: "Shortened round",
    durationMs: 20 * MINUTE,
    callAtMs: 14 * MINUTE,
    finalLap: true,
  }),
  // sessionDecks full games[]: each game ("Game 1: how the work runs", "Game 2: what could change") has
  // minutes 16 and callTimeAtMinute 12. The facilitator runs the preset once per game.
  Object.freeze({
    id: "full-game",
    label: "Full game",
    durationMs: (fullGame?.minutes ?? 16) * MINUTE,
    callAtMs: (fullGame?.callTimeAtMinute ?? 12) * MINUTE,
    finalLap: true,
  }),
  // rules.variants lightning: "A 10-minute warm-up" and "At minute 8, fewest cards wins; there is no final
  // lap."
  Object.freeze({
    id: "lightning",
    label: "Lightning round",
    durationMs: 10 * MINUTE,
    callAtMs: 8 * MINUTE,
    finalLap: false,
  }),
]);

export const CUSTOM_PRESET = "custom";
export const DEFAULT_PRESET: ClockPreset = CLOCK_PRESETS[0]!;
/** Custom rounds run from one minute to three hours. */
export const CLOCK_LIMITS = Object.freeze({ minDurationMs: MINUTE, maxDurationMs: 180 * MINUTE });

const PRESETS_BY_ID: ReadonlyMap<string, ClockPreset> = new Map(CLOCK_PRESETS.map((p) => [p.id, p]));

export const clockPreset = (id: unknown): ClockPreset | null =>
  (typeof id === "string" && PRESETS_BY_ID.get(id)) || null;

const STATUSES: ReadonlySet<string> = new Set<ClockStatus>(["idle", "running", "paused", "ended"]);
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/** A clock that has not started, with a preset's timings. */
export function idleClock(presetId: string = DEFAULT_PRESET.id): RoomClock {
  const preset = clockPreset(presetId) ?? DEFAULT_PRESET;
  return {
    status: "idle",
    preset: preset.id,
    durationMs: preset.durationMs,
    callAtMs: preset.callAtMs,
    baseDurationMs: preset.durationMs,
    baseCallAtMs: preset.callAtMs,
    startedAt: 0,
    pausedAt: 0,
    pausedMs: 0,
    calledAt: 0,
    round: 0,
  };
}

/** A stored clock, field by field, made consistent: a clock that never started is idle. */
export function normalizeClock(v: unknown): RoomClock {
  const src = isRecord(v) ? v : {};
  const presetId =
    typeof src.preset === "string" && (src.preset === CUSTOM_PRESET || PRESETS_BY_ID.has(src.preset))
      ? src.preset
      : DEFAULT_PRESET.id;
  const base = clockPreset(presetId) ?? DEFAULT_PRESET;
  const durationMs = clamp(
    num(src.durationMs, base.durationMs),
    CLOCK_LIMITS.minDurationMs,
    CLOCK_LIMITS.maxDurationMs,
  );
  const callAtMs = clamp(num(src.callAtMs, Math.min(base.callAtMs, durationMs)), 0, durationMs);
  // A named preset's rounds start from its own timings. A custom round's come from the document, or, written by a
  // device that did not keep them, are the round's timings now.
  const preset = clockPreset(presetId);
  const baseDurationMs = preset
    ? preset.durationMs
    : clamp(num(src.baseDurationMs, durationMs), CLOCK_LIMITS.minDurationMs, CLOCK_LIMITS.maxDurationMs);
  const baseCallAtMs = preset
    ? preset.callAtMs
    : clamp(num(src.baseCallAtMs, Math.min(callAtMs, baseDurationMs)), 0, baseDurationMs);
  const timings = { durationMs, callAtMs, baseDurationMs, baseCallAtMs };
  let status = (typeof src.status === "string" && STATUSES.has(src.status) ? src.status : "idle") as ClockStatus;
  const startedAt = Math.max(0, num(src.startedAt, 0));
  let pausedAt = Math.max(0, num(src.pausedAt, 0));
  const pausedMs = Math.max(0, num(src.pausedMs, 0));
  const calledAt = Math.max(0, num(src.calledAt, 0));
  const round = int(src.round, 0, 0);
  if (status !== "idle" && startedAt <= 0) status = "idle";
  // idleClock knows only the named presets: keep "custom" here, or a custom round set before the start would
  // read back as a standard one and Reset would drop its timings.
  if (status === "idle") return { ...idleClock(presetId), preset: presetId, ...timings, round };
  if (status === "running") pausedAt = 0;
  else if (pausedAt < startedAt) pausedAt = startedAt;
  return { status, preset: presetId, ...timings, startedAt, pausedAt, pausedMs, calledAt, round };
}

/** What every device shows, from stored state and the server time. */
export interface ClockView {
  status: ClockStatus;
  /** Counting down: running and not past the end. */
  running: boolean;
  paused: boolean;
  /** Round time so far, at most the round length. */
  elapsed: number;
  remaining: number;
  /** Until time is called; 0 once it has been. */
  untilCall: number;
  /** Time has been called: the call time has passed, or the facilitator called it early. */
  called: boolean;
  calledEarly: boolean;
  /** Time is called and the round goes on with its final lap. */
  finalLap: boolean;
  /** The round is over: ended by the facilitator or run to its length. */
  ended: boolean;
}

/** Round time so far, uncapped. */
function rawElapsed(clock: RoomClock, now: number): number {
  if (clock.status === "idle") return 0;
  const until = clock.status === "running" ? now : clock.pausedAt;
  return Math.max(0, until - clock.startedAt - clock.pausedMs);
}

export function deriveClock(clock: RoomClock, now: number): ClockView {
  const raw = rawElapsed(clock, now);
  const started = clock.status !== "idle";
  const ended = clock.status === "ended" || (started && raw >= clock.durationMs);
  const elapsed = Math.min(raw, clock.durationMs);
  const called = started && (clock.calledAt > 0 || elapsed >= clock.callAtMs);
  const finalLap = called && !ended && (clockPreset(clock.preset)?.finalLap ?? true);
  return {
    status: clock.status,
    running: clock.status === "running" && !ended,
    paused: clock.status === "paused",
    elapsed,
    remaining: Math.max(0, clock.durationMs - elapsed),
    untilCall: called ? 0 : Math.max(0, clock.callAtMs - elapsed),
    called,
    calledEarly: clock.calledAt > 0 && clock.calledAt < clock.callAtMs,
    finalLap,
    ended,
  };
}

// ---------------------------------------------------------------- transitions
// Each returns a new clock, or the same object when the transition does not apply, so callers can skip the write.

/**
 * Start a new round from idle or after an ended one. A round after an ended one has the round's own timings: the
 * minutes added to the last round were that round's. A minute added before the start stays.
 */
export function startClock(clock: RoomClock, now: number): RoomClock {
  if (clock.status === "running" || clock.status === "paused") return clock;
  const timings =
    clock.status === "ended" ? { durationMs: clock.baseDurationMs, callAtMs: clock.baseCallAtMs } : undefined;
  return {
    ...clock,
    ...timings,
    status: "running",
    startedAt: now,
    pausedAt: 0,
    pausedMs: 0,
    calledAt: 0,
    round: clock.round + 1,
  };
}

export function pauseClock(clock: RoomClock, now: number): RoomClock {
  if (clock.status !== "running") return clock;
  return { ...clock, status: "paused", pausedAt: Math.max(now, clock.startedAt) };
}

export function resumeClock(clock: RoomClock, now: number): RoomClock {
  if (clock.status !== "paused") return clock;
  return { ...clock, status: "running", pausedMs: clock.pausedMs + Math.max(0, now - clock.pausedAt), pausedAt: 0 };
}

/**
 * One more minute for the round. Before time is called the call moves with it, so the final lap keeps its
 * length; a round that ran to its length starts counting again.
 */
export function addClockMinute(clock: RoomClock, now: number): RoomClock {
  if (clock.status === "ended") return clock;
  const view = deriveClock(clock, now);
  const durationMs = Math.min(CLOCK_LIMITS.maxDurationMs, Math.max(clock.durationMs, rawElapsed(clock, now)) + MINUTE);
  const callAtMs = view.called ? clock.callAtMs : Math.min(durationMs, clock.callAtMs + MINUTE);
  return { ...clock, durationMs, callAtMs };
}

/** Call time now, before the call time is reached. */
export function callTimeNow(clock: RoomClock, now: number): RoomClock {
  if (clock.status !== "running" && clock.status !== "paused") return clock;
  const view = deriveClock(clock, now);
  if (view.called || view.ended) return clock;
  // calledAt > 0 marks the early call, so a call in the first millisecond still counts.
  return { ...clock, calledAt: Math.max(1, Math.round(view.elapsed)) };
}

/** End the round. Its elapsed time stays where it was. */
export function endClock(clock: RoomClock, now: number): RoomClock {
  if (clock.status === "idle" || clock.status === "ended") return clock;
  const pausedAt = clock.status === "paused" ? clock.pausedAt : Math.max(now, clock.startedAt);
  return { ...clock, status: "ended", pausedAt };
}

/** Back to the start of a round, with the round's own timings (added minutes are dropped). */
export function resetClock(clock: RoomClock, _now?: number): RoomClock {
  return {
    ...clock,
    status: "idle",
    durationMs: clock.baseDurationMs,
    callAtMs: clock.baseCallAtMs,
    startedAt: 0,
    pausedAt: 0,
    pausedMs: 0,
    calledAt: 0,
  };
}

/** Use a preset's timings. A running round keeps running with them. Unknown ids change nothing. */
export function setClockPreset(clock: RoomClock, presetId: string): RoomClock {
  const preset = clockPreset(presetId);
  if (!preset) return clock;
  const { durationMs, callAtMs } = preset;
  return { ...clock, preset: preset.id, durationMs, callAtMs, baseDurationMs: durationMs, baseCallAtMs: callAtMs };
}

/** A custom round length and call time, clamped to CLOCK_LIMITS. */
export function setCustomClock(clock: RoomClock, timing: { durationMs: number; callAtMs: number }): RoomClock {
  const durationMs = clamp(
    num(timing.durationMs, clock.durationMs),
    CLOCK_LIMITS.minDurationMs,
    CLOCK_LIMITS.maxDurationMs,
  );
  const callAtMs = clamp(num(timing.callAtMs, clock.callAtMs), 0, durationMs);
  return { ...clock, preset: CUSTOM_PRESET, durationMs, callAtMs, baseDurationMs: durationMs, baseCallAtMs: callAtMs };
}
