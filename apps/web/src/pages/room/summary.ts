// What the control room and the participant view read off a workshop: per-table counts for the current session
// (with the companion's thin-lens rule), the newest notes, new questions, who is at each table, and a table's
// Spotlight as everyone follows it. Pure: everything comes in as arguments.

import { LENS, SESSION } from "@gt/content";
import {
  isTimedPhase,
  own,
  spotlightPlayerIndex,
  spotlightView,
  type Entry,
  type Spotlight,
  type Suggestion,
  type Table,
  type Workshop,
} from "@gt/model";
import { isolated } from "../../companion/basics.ts";
import { fmtClock } from "../../companion/clock.ts";
import { answersIn, zoneOf } from "../../companion/entries.ts";
import type { PresenceEntry } from "../../store/types.ts";

/** A lens with fewer answers than this in the session is thin: the Board's host checklist flags it too. */
export const THIN_BELOW = 2;

export interface LensCount {
  id: string;
  name: string;
  answers: number;
  thin: boolean;
}

export interface TableSummary {
  table: Table;
  /** The session's lenses, in deck order, with answers at this table. */
  lenses: LensCount[];
  findOut: number;
  parked: number;
  groundTruths: number;
  /** The table's newest notes on the board this session (not Name it attempts), newest first. */
  newest: Entry[];
  people: PresenceEntry[];
  scribes: number;
  participants: number;
  /** Suggestions not yet logged or dismissed, newest first. */
  questions: Suggestion[];
}

const newestFirst = <T extends { at: string }>(a: T, b: T): number => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);

export function tableSummary(
  w: Workshop,
  table: Table,
  suggestions: readonly Suggestion[],
  presence: readonly PresenceEntry[],
): TableSummary {
  const notes = w.entries.filter((e) => e.session === w.session && e.table === table.id);
  const lenses = (SESSION[w.session]?.lenses ?? []).map((id) => {
    const answers = answersIn(notes, id);
    return { id, name: LENS[id]?.name ?? id, answers, thin: answers < THIN_BELOW };
  });
  // What is on the board, as the Board counts it: an answer sent back with Name it is not.
  const kept = notes.filter((e) => e.outcome === "answered");
  const inZone = (zone: string): number => kept.filter((e) => zoneOf(e) === zone).length;
  const people = presence.filter((p) => p.tableId === table.id);
  return {
    table,
    lenses,
    findOut: inZone("findOut"),
    parked: inZone("parkingLot"),
    groundTruths: inZone("groundTruths"),
    newest: [...kept].sort(newestFirst).slice(0, 3),
    people,
    scribes: people.filter((p) => p.role === "scribe").length,
    participants: people.filter((p) => p.role === "participant").length,
    questions: suggestions.filter((s) => s.status === "new").sort(newestFirst),
  };
}

// ---------------------------------------------------------------- Spotlight, as everyone follows it

const PHASE_WORD: Readonly<Record<string, string>> = Object.freeze({
  idle: "Ready",
  read: "Read",
  answer: "Answer",
  time: "Time",
  action: "Action card",
});

export interface SpotlightFollow {
  /** "none" until the table's first draw this session. */
  state: "none" | "idle" | "running" | "paused" | "time" | "action";
  stored: Spotlight | null;
  /** Ready, Read, Answer, Time, Action card; "· paused" when paused. */
  phase: string;
  /** Whose turn it is: the player answering, or the next to draw. Empty without players. */
  player: string;
  /** Time left in a timed phase, as m:ss. Empty otherwise. */
  time: string;
  /** How much of the phase's time is left, 0 to 1. */
  fraction: number;
  /** The card on the stage. */
  card: string | null;
  /** Cards still in the deck. */
  left: number;
}

/** The table's Spotlight this session, or null (a Spotlight shuffled for another session does not count). */
export function storedSpotlight(w: Workshop, tableId: string): Spotlight | null {
  const sp = own(w.spotlights, tableId) ?? null;
  return sp && sp.session === w.session ? sp : null;
}

export function followSpotlight(w: Workshop, tableId: string, now: number): SpotlightFollow {
  const table = w.tables.find((t) => t.id === tableId);
  const players = table?.players ?? [];
  const sp = storedSpotlight(w, tableId);
  if (!sp) {
    return {
      state: "none",
      stored: null,
      phase: "Not started",
      player: players[0] ?? "",
      time: "",
      fraction: 1,
      card: null,
      left: 0,
    };
  }
  const v = spotlightView(sp, now);
  const i = spotlightPlayerIndex(sp, players.length);
  const timed = isTimedPhase(v.phase);
  const state: SpotlightFollow["state"] =
    v.phase === "idle"
      ? "idle"
      : v.phase === "time"
        ? "time"
        : v.phase === "action"
          ? "action"
          : v.running
            ? "running"
            : "paused";
  return {
    state,
    stored: sp,
    phase: `${PHASE_WORD[v.phase] ?? "Ready"}${timed && !v.running ? " · paused" : ""}`,
    player: i >= 0 ? (players[i] ?? "") : "",
    time: timed ? fmtClock(v.remaining) : "",
    fraction: v.phase === "idle" ? 1 : v.fraction,
    card: sp.current?.key ?? null,
    left: Math.max(0, sp.order.length - sp.pos),
  };
}

/** One line for a tile: "Answer · Ana · 0:42", "Ready · Ben draws next", "Not started". */
export function spotlightLine(f: SpotlightFollow): string {
  if (f.state === "none") return "Not started";
  const player = isolated(f.player);
  if (f.state === "idle") return player ? `Ready · ${player} draws next` : "Ready";
  return [f.phase, player, f.time].filter(Boolean).join(" · ");
}
