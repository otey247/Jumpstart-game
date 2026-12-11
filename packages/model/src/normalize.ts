// Normalizers: every value read from a document, an import, or the network passes through one of these
// before the UI sees it. They port the offline companion's normalizeTable, normalizeEntry,
// normalizeSpotlight, and normalizeWorkshop (companion.html) field for field, and add what hosted mode
// needs: text caps and control-character cleanup, real ids, and live Spotlight timers.
//
// Deliberate differences from the companion, all on hostile or malformed input only:
// - objects and arrays never become "[object Object]" text; non-numeric values never become numbers;
// - dates must be real calendar dates, and timestamps real ISO timestamps (stored in canonical form);
// - free text is cleaned and capped (LIMITS).

import {
  CHALLENGE,
  DEFAULT_SESSION,
  LENS_TYPES,
  SPOT_SECONDS,
  cardOf,
  isActionId,
  isActionKey,
  isEntryTypeId,
  isFindGroupId,
  isLensId,
  isOutcomeId,
  isSessionId,
  isTagId,
} from "@gt/content";
import { isId, newId, type IdPrefix } from "./ids.ts";
import { LIMITS, cleanLine, cleanText, dict, int, isRecord, isoDate, isoTime, num, own, str } from "./text.ts";
import { nowIso, todayIso } from "./time.ts";
import type {
  Banner,
  Entry,
  EntryDataField,
  OfflineTable,
  OfflineWorkshop,
  Spotlight,
  SpotlightCard,
  SpotlightPhase,
  Suggestion,
  Table,
  Workshop,
} from "./types.ts";

// The room clock's normalizer lives with the clock maths.
export { normalizeClock } from "./clock.ts";

/** A valid id as is, or a new one: the companion's safeId. */
export const safeId = (v: unknown, prefix: IdPrefix): string => (isId(str(v)) ? str(v) : newId(prefix));

const validIdOrNull = (v: unknown): string | null => (isId(str(v)) ? str(v) : null);

export interface NormalizeOptions {
  /** The timestamp for a value that has none. Document reads pass EPOCH_ISO so that reading is deterministic. */
  fallbackAt?: string;
}

// ---------------------------------------------------------------- write-on lines

/** Blanks in a write-on line: each "___" is one. */
export const blanksIn = (text: string): number => text.split("___").length - 1;

/**
 * Values shaped to a write-on card: one array per template line, one string per blank. A single string
 * for a line fills its first blank, as in the companion. Each blank is one cleaned, capped line.
 */
export function fitLines(
  lines: ReadonlyArray<{ text: string }>,
  vals: unknown,
  max: number = LIMITS.blank,
): string[][] {
  return lines.map((line, i) => {
    const n = blanksIn(line.text);
    const raw: unknown = Array.isArray(vals) ? vals[i] : undefined;
    const v: unknown[] = Array.isArray(raw) ? raw : raw === null || raw === undefined || raw === "" ? [] : [raw];
    return Array.from({ length: n }, (_, k) => (typeof v[k] === "string" ? cleanLine(v[k], max) : ""));
  });
}

/** The Challenge card's front, shaped and cleaned. */
export const fitChallenge = (vals: unknown): string[][] => fitLines(CHALLENGE.lines, vals);
/** A table's use case (the Challenge card's back), shaped and cleaned. */
export const fitUseCase = (vals: unknown): string[][] => fitLines(CHALLENGE.back.lines, vals);

// ---------------------------------------------------------------- tables

/** Player names in turn order: cleaned, without blanks, at most LIMITS.players. */
export function normalizePlayers(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const p of v) {
    const name = cleanLine(p, LIMITS.name);
    if (name) out.push(name);
    if (out.length === LIMITS.players) break;
  }
  return out;
}

export const normalizeTableName = (v: unknown, index: number): string =>
  cleanLine(v, LIMITS.name) || `Table ${index + 1}`;

/** A hosted table. `index` is its place in the list: the default name and position. */
export function normalizeTable(t: unknown, index: number): Table {
  const src = isRecord(t) ? t : {};
  return {
    id: safeId(src.id, "t"),
    name: normalizeTableName(src.name, index),
    position: num(src.position, index),
    players: normalizePlayers(src.players),
    useCase: fitUseCase(src.useCase),
  };
}

/** A table as the offline companion stores it. */
export function normalizeOfflineTable(t: unknown, index: number): OfflineTable {
  const { id, name, players, useCase } = normalizeTable(t, index);
  return { id, name, players, useCase };
}

export const compareTables = (a: Table, b: Table): number =>
  a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------- entries

type FieldRule<F extends EntryDataField> = (v: unknown) => Entry[F] | undefined;

const nullable =
  <T>(rule: (v: unknown) => T | undefined) =>
  (v: unknown): T | null | undefined =>
    v === null ? null : rule(v);
const text = (v: unknown) => (typeof v === "string" ? cleanText(v, LIMITS.text) : undefined);
const name = (v: unknown) => (typeof v === "string" ? cleanLine(v, LIMITS.name) : undefined);
const short = (v: unknown) => (typeof v === "string" ? cleanLine(v, LIMITS.short) : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

/**
 * How one field of an entry may be set: the normalized value, or undefined when the value is not one the
 * field can hold. Used for field-level writes, where a bad value is refused rather than replaced.
 */
const FIELD_RULES: { [F in EntryDataField]: FieldRule<F> } = {
  at: (v) => isoTime(v) || undefined,
  session: (v) => (isSessionId(v) ? v : undefined),
  card: nullable((v) => cardOf(v)?.code),
  action: nullable((v) => (isActionId(v) ? v : undefined)),
  lens: nullable((v) => (isLensId(v) ? v : undefined)),
  type: (v) => (isEntryTypeId(v) ? v : undefined),
  fromType: nullable((v) => (isEntryTypeId(v) ? v : undefined)),
  outcome: (v) => (isOutcomeId(v) ? v : undefined),
  text,
  who: name,
  tag: nullable((v) => (isTagId(v) ? v : undefined)),
  starred: bool,
  link: nullable((v) => (isId(v) ? v : undefined)),
  askWho: name,
  owner: name,
  due: short,
  group: (v) => (v === "" ? "" : isFindGroupId(v) ? v : undefined),
  how: text,
  result: text,
  source: (v) => (v === "spotlight" || v === "log" ? v : undefined),
};

export const ENTRY_DATA_FIELDS = Object.freeze(Object.keys(FIELD_RULES) as EntryDataField[]);
/** Every entry field except the id, which is the entry's key in its document. */
export const ENTRY_FIELDS: readonly Exclude<keyof Entry, "id">[] = Object.freeze([
  ...ENTRY_DATA_FIELDS,
  "table",
  "confidential",
]);

/** One entry field's value, normalized, or undefined when the field cannot hold it. */
export function normalizeEntryField<F extends EntryDataField>(field: F, value: unknown): Entry[F] | undefined {
  if (!Object.prototype.hasOwnProperty.call(FIELD_RULES, field)) return undefined;
  return (FIELD_RULES[field] as FieldRule<F>)(value);
}

export interface EntryOptions extends NormalizeOptions {
  /** Return null for an entry without a valid id instead of giving it a new one. */
  requireId?: boolean;
}

/** The companion's normalizeEntry: every field rebuilt, enumerations falling back to their defaults. */
export function normalizeEntry(e: unknown, opts: EntryOptions = {}): Entry | null {
  if (!isRecord(e)) return null;
  if (opts.requireId && !isId(e.id)) return null;
  const c = cardOf(e.card);
  const type = isEntryTypeId(e.type) ? e.type : "answer";
  return {
    id: safeId(e.id, "e"),
    at: isoTime(e.at) || opts.fallbackAt || nowIso(),
    session: isSessionId(e.session) ? e.session : DEFAULT_SESSION,
    table: isId(str(e.table)) ? str(e.table) : "",
    card: c ? c.code : null,
    action: isActionId(e.action) ? e.action : null,
    lens: isLensId(e.lens) ? e.lens : c && LENS_TYPES.has(type) && isLensId(c.lens.id) ? c.lens.id : null,
    type,
    fromType: isEntryTypeId(e.fromType) ? e.fromType : null,
    outcome: isOutcomeId(e.outcome) ? e.outcome : "answered",
    text: cleanText(e.text, LIMITS.text),
    who: cleanLine(e.who, LIMITS.name),
    tag: isTagId(e.tag) ? e.tag : null,
    confidential: !!e.confidential,
    starred: !!e.starred,
    link: validIdOrNull(e.link),
    askWho: cleanLine(e.askWho, LIMITS.name),
    owner: cleanLine(e.owner, LIMITS.name),
    due: cleanLine(e.due, LIMITS.short),
    group: isFindGroupId(e.group) ? e.group : "",
    how: cleanText(e.how, LIMITS.text),
    result: cleanText(e.result, LIMITS.text),
    source: e.source === "spotlight" ? "spotlight" : "log",
  };
}

/** Entry order everywhere: by time, then id. */
export const compareEntries = (a: Entry, b: Entry): number =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

// ---------------------------------------------------------------- Spotlight

export const SPOTLIGHT_PHASES: readonly SpotlightPhase[] = Object.freeze(["idle", "read", "answer", "time", "action"]);
const CARD_PHASES: ReadonlySet<string> = new Set(["read", "answer", "time", "action"]);
/** The longest deck a Spotlight can hold: six lenses of ten cards plus action copies, with room to spare. */
export const MAX_SPOTLIGHT_DECK = 500;

/** A Spotlight card key: a numbered card code (W1) or an action copy (park-it#2). */
export function validSpKey(k: unknown): k is string {
  if (typeof k !== "string") return false;
  const c = cardOf(k);
  return c ? c.code === k : /^[a-z-]{1,32}#\d{1,2}$/.test(k) && isActionKey(k);
}

export interface SpotlightOptions extends NormalizeOptions {
  /**
   * Hosted Spotlight keeps its running timer (running, endsAt) in server time. Offline, as in the companion,
   * a loaded Spotlight is always stopped: running false, endsAt 0.
   */
  live?: boolean;
  /** The table whose document holds this Spotlight: it overrides the stored table. */
  table?: string;
}

function normalizeSpotlightCard(v: unknown, fallbackAt: string | undefined): SpotlightCard | null {
  if (!isRecord(v) || !validSpKey(v.key)) return null;
  return { key: v.key, turn: int(v.turn, 0), at: isoTime(v.at) || fallbackAt || nowIso() };
}

/** The companion's normalizeSpotlight: null unless the deck is a list of valid card keys. */
export function normalizeSpotlight(sp: unknown, opts: SpotlightOptions = {}): Spotlight | null {
  if (!isRecord(sp) || !Array.isArray(sp.order) || sp.order.length > MAX_SPOTLIGHT_DECK) return null;
  if (!sp.order.every(validSpKey)) return null;
  const order = (sp.order as string[]).slice();
  const current = normalizeSpotlightCard(sp.current, opts.fallbackAt);
  const phase: SpotlightPhase =
    current && typeof sp.phase === "string" && CARD_PHASES.has(sp.phase) ? (sp.phase as SpotlightPhase) : "idle";
  const endsAt = opts.live ? Math.max(0, num(sp.endsAt, 0)) : 0;
  // A timer runs only in a timed phase and only with an end time; anything else reads as stopped.
  const running = !!opts.live && sp.running === true && (phase === "read" || phase === "answer") && endsAt > 0;
  const table = opts.table !== undefined ? opts.table : validIdOrNull(sp.table);
  return {
    session: isSessionId(sp.session) ? sp.session : null,
    table,
    game: int(sp.game, 0, 0),
    seed: num(sp.seed, 0) >>> 0,
    order,
    pos: int(sp.pos, 0, 0, order.length),
    turn: int(sp.turn, 0),
    dir: num(sp.dir, 1) < 0 ? -1 : 1,
    current,
    phase,
    running,
    // Hosted keeps the last end time even when stopped, as the companion's live state does.
    endsAt,
    remaining: Math.max(0, num(sp.remaining, 0)),
    total: Math.max(0, num(sp.total, 0)),
    readSeconds: Math.max(0, Math.min(300, num(sp.readSeconds, SPOT_SECONDS.read))),
    answerSeconds: Math.max(5, Math.min(600, num(sp.answerSeconds, SPOT_SECONDS.answer))),
    nextLens: isLensId(sp.nextLens) ? sp.nextLens : null,
    buildOn: !!sp.buildOn,
    drawn: int(sp.drawn, 0, 0),
  };
}

// ---------------------------------------------------------------- workshops

/** A hosted workshop. Tables need real ids; entries need real ids and one of the tables. */
export function normalizeWorkshop(w: unknown, opts: NormalizeOptions = {}): Workshop {
  const src = isRecord(w) ? w : {};
  const fallbackAt = opts.fallbackAt ?? nowIso();
  const tables: Table[] = [];
  const tableIds = new Set<string>();
  (Array.isArray(src.tables) ? src.tables : []).forEach((t, i) => {
    if (!isRecord(t) || !isId(t.id) || tableIds.has(t.id)) return;
    tableIds.add(t.id);
    tables.push(normalizeTable(t, i));
  });
  tables.sort(compareTables);
  const entries: Entry[] = [];
  const entryIds = new Set<string>();
  for (const raw of Array.isArray(src.entries) ? src.entries : []) {
    const e = normalizeEntry(raw, { fallbackAt, requireId: true });
    if (!e || entryIds.has(e.id) || !tableIds.has(e.table)) continue;
    entryIds.add(e.id);
    entries.push(e);
  }
  entries.sort(compareEntries);
  const spotSrc = isRecord(src.spotlights) ? src.spotlights : null;
  const spotlights = dict<Spotlight | null>();
  for (const t of tables) {
    spotlights[t.id] = normalizeSpotlight(own(spotSrc, t.id), { live: true, table: t.id, fallbackAt });
  }
  const createdAt = isoTime(src.createdAt) || fallbackAt;
  return {
    id: safeId(src.id, "ws"),
    client: cleanLine(src.client, LIMITS.name),
    date: isoDate(src.date) || todayIso(),
    session: isSessionId(src.session) ? src.session : DEFAULT_SESSION,
    challenge: { front: fitChallenge(isRecord(src.challenge) ? src.challenge.front : undefined) },
    tables,
    entries,
    spotlights,
    createdAt,
    updatedAt: isoTime(src.updatedAt) || fallbackAt,
  };
}

/** Per-device preferences an offline backup may carry: plain values only. */
function normalizeUi(v: unknown): OfflineWorkshop["ui"] {
  if (!isRecord(v)) return {};
  const kept: Array<[string, string | number | boolean | null]> = [];
  for (const [k, x] of Object.entries(v).slice(0, 50)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(k)) continue;
    if (typeof x === "string") kept.push([k, cleanLine(x, 200)]);
    else if (typeof x === "boolean" || x === null || (typeof x === "number" && Number.isFinite(x))) kept.push([k, x]);
  }
  // Built from pairs, as own keys: assigning out["__proto__"] = null would replace the object's prototype.
  return Object.fromEntries(kept);
}

/**
 * The offline companion's normalizeWorkshop, for backups: at least one table, every entry on a real table
 * (the first when its own is unknown), one stopped Spotlight.
 */
export function normalizeOfflineWorkshop(w: unknown): OfflineWorkshop {
  const src = isRecord(w) ? w : {};
  const rawTables = Array.isArray(src.tables) && src.tables.length ? src.tables : [{}];
  const tables = rawTables.map((t, i) => normalizeOfflineTable(t, i));
  const entries: Entry[] = [];
  for (const raw of Array.isArray(src.entries) ? src.entries : []) {
    const e = normalizeEntry(raw);
    if (!e) continue;
    if (!e.table) e.table = tables[0]!.id;
    entries.push(e);
  }
  return {
    id: safeId(src.id, "ws"),
    client: cleanLine(src.client, LIMITS.name),
    date: isoDate(src.date) || todayIso(),
    session: isSessionId(src.session) ? src.session : DEFAULT_SESSION,
    challenge: { front: fitChallenge(isRecord(src.challenge) ? src.challenge.front : undefined) },
    tables,
    entries,
    spotlight: normalizeSpotlight(src.spotlight),
    ui: normalizeUi(src.ui),
    createdAt: isoTime(src.createdAt) || nowIso(),
    updatedAt: isoTime(src.updatedAt) || nowIso(),
  };
}

// ---------------------------------------------------------------- suggestions and banner

/** A participant's suggestion, or null when it has no text. */
export function normalizeSuggestion(s: unknown, opts: NormalizeOptions = {}): Suggestion | null {
  if (!isRecord(s)) return null;
  const body = cleanText(s.text, LIMITS.text);
  if (!body) return null;
  return {
    id: safeId(s.id, "sg"),
    kind: s.kind === "parked" ? "parked" : "find-out",
    text: body,
    name: cleanLine(s.name, LIMITS.name),
    at: isoTime(s.at) || opts.fallbackAt || nowIso(),
    status: s.status === "logged" || s.status === "dismissed" ? s.status : "new",
    entryId: validIdOrNull(s.entryId),
    decidedBy: cleanLine(s.decidedBy, LIMITS.name),
    decidedAt: isoTime(s.decidedAt),
  };
}

/** The broadcast banner, or null when there is nothing to show. */
export function normalizeBanner(b: unknown): Banner | null {
  if (!isRecord(b)) return null;
  const body = cleanLine(b.text, LIMITS.banner);
  if (!body) return null;
  return { text: body, by: cleanLine(b.by, LIMITS.name), at: isoTime(b.at) };
}
