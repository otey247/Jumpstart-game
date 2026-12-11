// Spotlight state transitions as pure functions of stored state and the server time (docs/architecture.md,
// "Time"). Ported from the offline companion (startPhase, spTick, spPause, spAdjust, spDraw, spReinsert,
// spReturnCard, spAdvance in companion.html), with every timer transition made deterministic: when the read
// timer expires, the answer timer ends at endsAt + answerSeconds * 1000 whoever computes it, so every editor
// that writes a transition writes the same values. Read-only viewers use spotlightView and never write.
//
// Hosted clients should write only on transitions, never the remaining time on every tick.

import { LENS, SPOT_SECONDS, actionIdOf, cardOf, isActionKey, spDeckKeys, spGames, type SessionId } from "@gt/content";
import { nowIso } from "./time.ts";
import type { Spotlight, SpotlightPhase } from "./types.ts";

const TIMED: ReadonlySet<SpotlightPhase> = new Set(["read", "answer"]);
export const isTimedPhase = (phase: SpotlightPhase): boolean => TIMED.has(phase);

/** Action cards with no move of their own (the same player draws again): they get no timer. */
export const SP_INSTANT: ReadonlySet<string> = new Set(["build-on-it"]);

/** The companion's seeded generator: the same seed shuffles the same deck on every device. */
export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates with mulberry32(seed), as the companion's shuffle. */
export function shuffleDeck<T>(items: readonly T[], seed: number): T[] {
  const rnd = mulberry32(seed);
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** A fresh 32-bit deck seed from the platform CSPRNG. */
export const randomSeed = (): number => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]!;

export interface NewSpotlightOptions {
  session: SessionId;
  table: string;
  seed: number;
  /** For a session played as separate games (Full game): which game's lenses. */
  game?: number;
  readSeconds?: number;
  answerSeconds?: number;
}

/** A shuffled, undrawn deck for a table (the companion's spState and spNewDeck). */
export function newSpotlight(o: NewSpotlightOptions): Spotlight {
  const seed = o.seed >>> 0;
  const game = Math.max(0, Math.trunc(o.game ?? 0));
  return {
    session: o.session,
    table: o.table,
    game,
    seed,
    order: shuffleDeck(spDeckKeys(o.session, game), seed),
    pos: 0,
    turn: 0,
    dir: 1,
    current: null,
    phase: "idle",
    running: false,
    endsAt: 0,
    remaining: 0,
    total: 0,
    readSeconds: o.readSeconds ?? SPOT_SECONDS.read,
    answerSeconds: o.answerSeconds ?? SPOT_SECONDS.answer,
    nextLens: null,
    buildOn: false,
    drawn: 0,
  };
}

/** Start a phase's timer at `now`: read and answer run, the others have none. */
export function spotlightStartPhase(sp: Spotlight, phase: SpotlightPhase, now: number): Spotlight {
  const secs = phase === "read" ? sp.readSeconds : phase === "answer" ? sp.answerSeconds : 0;
  const ms = secs * 1000;
  return { ...sp, phase, total: ms, remaining: ms, running: TIMED.has(phase), endsAt: now + ms };
}

/**
 * The timer transition due at `now`, or null when none is: read becomes answer (ending at endsAt plus the
 * answer time), answer becomes time. A late tick chains both. Idempotent: ticking the result at the same
 * time returns null.
 */
export function spotlightTick(sp: Spotlight, now: number): Spotlight | null {
  if (!sp.running || !TIMED.has(sp.phase) || now < sp.endsAt) return null;
  let next = sp;
  if (next.phase === "read") {
    const ms = next.answerSeconds * 1000;
    next = { ...next, phase: "answer", total: ms, remaining: ms, running: true, endsAt: next.endsAt + ms };
    if (now < next.endsAt) return next;
  }
  return { ...next, phase: "time", running: false, remaining: 0 };
}

export interface SpotlightView {
  /** The phase in effect now, even if no editor has written the transition yet. */
  phase: SpotlightPhase;
  running: boolean;
  /** A timed phase whose timer is stopped. */
  paused: boolean;
  /** Milliseconds on the clock: the read time before a draw, 0 at time and for an action card. */
  remaining: number;
  total: number;
  /** How full the timer bar is, from 0 to 1. */
  fraction: number;
}

/** What a viewer shows at `now`, derived from stored state without writing anything. */
export function spotlightView(sp: Spotlight, now: number): SpotlightView {
  const s = spotlightTick(sp, now) ?? sp;
  if (s.phase === "idle") {
    const ms = s.readSeconds * 1000;
    return { phase: "idle", running: false, paused: false, remaining: ms, total: ms, fraction: 1 };
  }
  const timed = TIMED.has(s.phase);
  const remaining = !timed ? 0 : s.running ? Math.max(0, s.endsAt - now) : s.remaining;
  const fraction = s.total ? Math.max(0, Math.min(1, remaining / s.total)) : 0;
  return { phase: s.phase, running: s.running, paused: timed && !s.running, remaining, total: s.total, fraction };
}

/** Pause or resume the read or answer timer (spPause). Any transition already due happens first. */
export function spotlightTogglePause(sp: Spotlight, now: number): Spotlight {
  const s = spotlightTick(sp, now) ?? sp;
  if (!TIMED.has(s.phase)) return s;
  if (s.running) return { ...s, running: false, remaining: Math.max(0, s.endsAt - now) };
  return { ...s, running: true, endsAt: now + s.remaining };
}

/**
 * Add or take seconds (spAdjust): from a running or paused timer (never below one second); after time, more
 * seconds start the answer timer again; otherwise the answer time setting changes (5 to 600 seconds).
 */
export function spotlightAdjust(sp: Spotlight, deltaSec: number, now: number): Spotlight {
  const s = spotlightTick(sp, now) ?? sp;
  if (TIMED.has(s.phase)) {
    const rem = Math.max(1000, (s.running ? s.endsAt - now : s.remaining) + deltaSec * 1000);
    return { ...s, remaining: rem, total: Math.max(s.total, rem), endsAt: s.running ? now + rem : s.endsAt };
  }
  if (s.phase === "time" && s.current && deltaSec > 0) {
    const ms = deltaSec * 1000;
    return { ...s, phase: "answer", total: ms, remaining: ms, running: true, endsAt: now + ms };
  }
  return { ...s, answerSeconds: Math.max(5, Math.min(600, s.answerSeconds + deltaSec)) };
}

/** Whether a session played as separate games has a game after this one. */
export function spotlightHasNextGame(sp: Spotlight): boolean {
  const games = sp.session ? spGames(sp.session) : null;
  return !!games && sp.game < games.length - 1;
}

export type DrawRefusal = "no-players" | "card-in-play" | "game-done" | "deck-empty";
export type DrawResult = { ok: true; spotlight: Spotlight } | { ok: false; reason: DrawRefusal };

/**
 * Draw the next card for the player in turn (spDraw). Switch lens moves the first undrawn card of the chosen
 * lens to the top; Build on it on the stage is set aside so the same player draws again.
 */
export function spotlightDraw(sp: Spotlight, o: { players: number; now: number; at?: string }): DrawResult {
  if (o.players < 1) return { ok: false, reason: "no-players" };
  let s: Spotlight = { ...sp, order: sp.order.slice() };
  if (s.current) {
    if (actionIdOf(s.current.key) !== "build-on-it") return { ok: false, reason: "card-in-play" };
    s = { ...s, buildOn: true, current: null };
  }
  if (s.pos >= s.order.length) return { ok: false, reason: spotlightHasNextGame(s) ? "game-done" : "deck-empty" };
  if (s.nextLens) {
    const code = LENS[s.nextLens]?.code;
    const idx = s.order.findIndex((k, i) => i >= s.pos && !isActionKey(k) && cardOf(k)?.lens.code === code);
    if (idx > s.pos) {
      const [k] = s.order.splice(idx, 1);
      s.order.splice(s.pos, 0, k!);
    }
    s = { ...s, nextLens: null };
  }
  const key = s.order[s.pos]!;
  s = { ...s, pos: s.pos + 1, current: { key, turn: s.turn, at: o.at ?? nowIso(o.now) }, drawn: s.drawn + 1 };
  const aid = isActionKey(key) ? actionIdOf(key) : null;
  return { ok: true, spotlight: spotlightStartPhase(s, aid && SP_INSTANT.has(aid) ? "action" : "read", o.now) };
}

/** Put a drawn card back into the undrawn part of the deck, not on top (spReinsert). */
export function spotlightReinsert(sp: Spotlight, key: string): Spotlight {
  const order = sp.order.slice();
  let pos = sp.pos;
  const idx = order.lastIndexOf(key, pos - 1);
  if (idx >= 0) {
    order.splice(idx, 1);
    pos -= 1;
  }
  const left = order.length - pos;
  const rnd = mulberry32((sp.seed + pos * 7919 + left) >>> 0);
  const at = left ? pos + 1 + Math.floor(rnd() * left) : pos;
  order.splice(at, 0, key);
  return { ...sp, order, pos };
}

/** Return the card on the stage to the deck (spReturnCard). */
export function spotlightReturnCard(sp: Spotlight): Spotlight {
  if (!sp.current) return sp;
  return { ...spotlightReinsert(sp, sp.current.key), current: null, phase: "idle", running: false };
}

const mod = (n: number, m: number): number => ((n % m) + m) % m;

/** Pass the turn `steps` players on in the current direction (spAdvance). */
export function spotlightAdvance(sp: Spotlight, players: number, steps = 1): Spotlight {
  const n = Math.max(1, players);
  return { ...sp, turn: mod((sp.current ? sp.current.turn : sp.turn) + sp.dir * steps, n) };
}

/** The index of the player whose turn it is (spNow), or -1 with no players. */
export function spotlightPlayerIndex(sp: Spotlight, players: number): number {
  return players > 0 ? mod(sp.current ? sp.current.turn : sp.turn, players) : -1;
}
