// The lookups and content helpers the offline companion builds at startup (companion.html, "Content, shared
// renderer output, and helpers"), with the same names and semantics.
//
// One deliberate difference: lookup tables have no prototype, so a hostile value such as "constructor" or
// "__proto__" is simply not a lens, session, or entry type, where a plain object would answer truthy.

import { GAME } from "./game.ts";
import {
  ACTION_IDS,
  ENTRY_TYPE_IDS,
  FIND_GROUP_IDS,
  LENS_IDS,
  OUTCOME_IDS,
  SESSION_IDS,
  TAG_IDS,
  type Action,
  type ActionId,
  type CardRef,
  type EntryTypeId,
  type FindGroupId,
  type HarvestMapping,
  type IdLabel,
  type Lens,
  type LensId,
  type OutcomeId,
  type SessionDeck,
  type SessionGame,
  type SessionId,
  type TagId,
  type Variant,
  type Zone,
  type ZoneId,
} from "./types.ts";

type Lookup<T> = Readonly<Record<string, T>>;

function indexBy<T>(items: readonly T[], key: (item: T) => string): Lookup<T> {
  const out = Object.create(null) as Record<string, T>;
  for (const item of items) out[key(item)] = item;
  return Object.freeze(out);
}

const hasKey = (lookup: Lookup<unknown>, v: unknown): v is string =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(lookup, v);

/**
 * The companion's string coercion: strings are trimmed; numbers, booleans, and bigints become text. Anything
 * else (null, undefined, objects, arrays) is empty, where the companion would have written "[object Object]".
 */
export function str(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return "";
}

export const LENSES: readonly Lens[] = GAME.lenses;
export const LENS: Lookup<Lens> = indexBy(LENSES, (l) => l.id);
export const LENS_BY_CODE: Lookup<Lens> = indexBy(LENSES, (l) => l.code);
export const ACTIONS: readonly Action[] = GAME.actions;
export const ACTION: Lookup<Action> = indexBy(ACTIONS, (a) => a.id);
export const SESSIONS: readonly SessionDeck[] = GAME.sessionDecks;
export const SESSION: Lookup<SessionDeck> = indexBy(SESSIONS, (s) => s.id);
export const TYPES: readonly IdLabel[] = GAME.companion.entryTypes;
export const TYPE: Lookup<IdLabel> = indexBy(TYPES, (t) => t.id);
export const OUTCOMES: readonly IdLabel[] = GAME.companion.outcomes;
export const OUTCOME: Lookup<IdLabel> = indexBy(OUTCOMES, (o) => o.id);
export const TAGS: readonly IdLabel[] = GAME.companion.numberTags;
export const TAG: Lookup<IdLabel> = indexBy(TAGS, (t) => t.id);
export const LABELS: Readonly<Record<string, string>> = GAME.companion.labels;
/** Harvest mapping by lens id or zone (findOut, groundTruths, parkingLot, theirSide, newAngle). */
export const MAPPING: Lookup<HarvestMapping> = indexBy(GAME.harvest.mapping, (m) => m.lens);
export const CHALLENGE = GAME.specialCards.challenge;

/** The Spotlight variant (remote and hybrid play). */
export const SPOT: Pick<Variant, "changes"> & Partial<Variant> = GAME.rules.variants.find(
  (v) => v.id === "spotlight",
) ?? { changes: [] };
export const SPOT_SECONDS: Readonly<{ read: number; answer: number }> = Object.freeze({
  read: GAME.companion.spotlight.readSeconds ?? SPOT.settings?.readSeconds ?? 15,
  answer: GAME.companion.spotlight.answerSeconds ?? SPOT.settings?.answerSeconds ?? 45,
});
/** "At least three answers in every lens of the session deck." */
export const SPOT_TARGET = 3;

function zone(id: ZoneId, fallbackGlyph: string): Zone {
  const h = GAME.harvest[id];
  return Object.freeze({ id, name: h.name, glyph: h.glyph || fallbackGlyph, question: GAME.mat.zones[id].question, h });
}
export const ZONES: Readonly<Record<ZoneId, Zone>> = Object.freeze({
  findOut: zone("findOut", "dashsquare"),
  parkingLot: zone("parkingLot", "pause"),
  groundTruths: zone("groundTruths", "flag"),
});

export const FIND_GROUPS: ReadonlyArray<{ readonly id: FindGroupId; readonly label: string }> = Object.freeze([
  Object.freeze({ id: "tonight", label: "Tonight" }),
  Object.freeze({ id: "before-commit", label: "Before we commit" }),
  Object.freeze({ id: "parking-lot", label: "Parking lot" }),
]);

/** Entry types that land in a lens zone. */
export const LENS_TYPES: ReadonlySet<string> = new Set(["answer", "cause", "their-side", "new-angle"]);

// ---------------------------------------------------------------- id guards

const SESSION_SET: ReadonlySet<string> = new Set(SESSION_IDS);
const LENS_SET: ReadonlySet<string> = new Set(LENS_IDS);
const ACTION_SET: ReadonlySet<string> = new Set(ACTION_IDS);
const TYPE_SET: ReadonlySet<string> = new Set(ENTRY_TYPE_IDS);
const OUTCOME_SET: ReadonlySet<string> = new Set(OUTCOME_IDS);
const TAG_SET: ReadonlySet<string> = new Set(TAG_IDS);
const GROUP_SET: ReadonlySet<string> = new Set(FIND_GROUP_IDS);

// Each guard also requires the id in the content itself, so a content change that drops an id cannot
// leave a value the lookups would not find.
export const isSessionId = (v: unknown): v is SessionId => hasKey(SESSION, v) && SESSION_SET.has(v);
export const isLensId = (v: unknown): v is LensId => hasKey(LENS, v) && LENS_SET.has(v);
export const isActionId = (v: unknown): v is ActionId => hasKey(ACTION, v) && ACTION_SET.has(v);
export const isEntryTypeId = (v: unknown): v is EntryTypeId => hasKey(TYPE, v) && TYPE_SET.has(v);
export const isOutcomeId = (v: unknown): v is OutcomeId => hasKey(OUTCOME, v) && OUTCOME_SET.has(v);
export const isTagId = (v: unknown): v is TagId => hasKey(TAG, v) && TAG_SET.has(v);
export const isFindGroupId = (v: unknown): v is FindGroupId => typeof v === "string" && GROUP_SET.has(v);

/** The first session deck: the default for anything that has none. */
export const DEFAULT_SESSION: SessionId = SESSIONS[0]!.id as SessionId;

// ---------------------------------------------------------------- helpers

/** A numbered card by code, case-insensitive ("w4", " W04 "), or null. */
export function cardOf(code: unknown): CardRef | null {
  const m = /^([A-Z])(\d{1,2})$/.exec(str(code).toUpperCase());
  if (!m) return null;
  const lens = hasKey(LENS_BY_CODE, m[1]) ? LENS_BY_CODE[m[1]] : undefined;
  const card = lens && lens.cards.find((c) => c.n === Number(m[2]));
  return lens && card ? { lens, card, code: lens.code + card.n } : null;
}

/** "park-it#2" -> "park-it". */
export const actionIdOf = (key: unknown): string => str(key).split("#")[0] ?? "";
/** Whether a deck key is an action card (an action id, with or without a copy number). */
export const isActionKey = (key: unknown): boolean => hasKey(ACTION, actionIdOf(key));

/** Every numbered card code in a session deck, in lens order. Empty for an unknown session. */
export function sessionCodes(sid: unknown): string[] {
  const s = hasKey(SESSION, sid) ? SESSION[sid] : undefined;
  if (!s) return [];
  return s.lenses.flatMap((id) => {
    const lens = LENS[id];
    return lens ? lens.cards.map((c) => lens.code + c.n) : [];
  });
}

/** Cards in a session deck: ten per lens, plus the action cards when the session plays them. */
export const deckSize = (s: Pick<SessionDeck, "lenses" | "includeActions" | "actionCounts">): number =>
  s.lenses.length * 10 + (s.includeActions ? Object.values(s.actionCounts || {}).reduce((a, b) => a + b, 0) : 0);

/** A session's games, when it plays its lenses as separate games (Full game), else null. */
export const spGames = (sid: unknown): readonly SessionGame[] | null =>
  (hasKey(SESSION, sid) && SESSION[sid]?.games) || null;

/** The lenses in play for a Spotlight game: one game's lenses in a session with games, else the session's. */
export function spLenses(sid: unknown, game?: number): readonly string[] {
  const g = spGames(sid);
  if (g && g.length) return g[Math.min(Math.max(0, game || 0), g.length - 1)]!.lenses;
  return hasKey(SESSION, sid) ? SESSION[sid]!.lenses : [];
}

/** The unshuffled Spotlight deck: numbered card codes for the lenses in play, then action copies ("park-it#1"). */
export function spDeckKeys(sid: unknown, game = 0): string[] {
  const s = hasKey(SESSION, sid) ? SESSION[sid] : undefined;
  if (!s) return [];
  const keys = spLenses(sid, game).flatMap((id) => {
    const lens = LENS[id];
    return lens ? lens.cards.map((c) => lens.code + c.n) : [];
  });
  if (s.includeActions) {
    for (const [id, n] of Object.entries(s.actionCounts || {})) for (let i = 1; i <= n; i++) keys.push(`${id}#${i}`);
  }
  return keys;
}

/** The first host signal matching a pattern, or "" (HOST_SIGNAL in the companion). */
export const hostSignal = (re: RegExp): string => (GAME.rules.hostSignals || []).find((s) => re.test(s)) || "";

/** "Condition: advice." -> "Advice." */
export const signalAdvice = (s: unknown): string =>
  str(s)
    .replace(/^[^:]*:\s*/, "")
    .replace(/^./, (c) => c.toUpperCase());

/**
 * The renderer's typographic pass for text typed in the app: ellipses, curly quotes, and apostrophes.
 * It does not escape HTML; escape the result before it reaches markup.
 */
export const typeset = (s: unknown): string =>
  String(s ?? "")
    .replace(/\.\.\./g, "…")
    .replace(/(^|[\s(—-])"/g, "$1“")
    .replace(/"/g, "”")
    .replace(/'/g, "’");
