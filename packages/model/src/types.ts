// Domain types (docs/architecture.md, "Domain model"). Entry and Spotlight keep the offline companion's
// fields exactly; Workshop and Table extend its workshop for hosted, per-table play.

import type { ActionId, EntryTypeId, FindGroupId, LensId, OutcomeId, SessionId, TagId } from "@gt/content";

export type TableId = string;

/** One logged note. Its home document is decided by `table` and `confidential`. */
export interface Entry {
  id: string;
  /** ISO timestamp (server time in hosted mode). Entries are ordered by (at, id). */
  at: string;
  session: SessionId;
  table: TableId;
  /** A numbered card code such as "W4". */
  card: string | null;
  action: ActionId | null;
  lens: LensId | null;
  type: EntryTypeId;
  /** The type before an action card changed it. */
  fromType: EntryTypeId | null;
  outcome: OutcomeId;
  text: string;
  who: string;
  tag: TagId | null;
  confidential: boolean;
  starred: boolean;
  /** The id of the note this one responds to. */
  link: string | null;
  askWho: string;
  owner: string;
  due: string;
  group: FindGroupId | "";
  how: string;
  result: string;
  source: "spotlight" | "log";
}

export type SpotlightPhase = "idle" | "read" | "answer" | "time" | "action";

export interface SpotlightCard {
  /** A numbered card code ("W1") or an action copy ("park-it#2"). */
  key: string;
  turn: number;
  /** When the card was drawn (ISO, server time in hosted mode). */
  at: string;
}

/** The Spotlight variant's state for one table. Timer fields are server epoch milliseconds in hosted mode. */
export interface Spotlight {
  session: SessionId | null;
  table: TableId | null;
  game: number;
  seed: number;
  /** The shuffled deck: card codes and action copies. */
  order: string[];
  /** The next card to draw. */
  pos: number;
  turn: number;
  dir: 1 | -1;
  current: SpotlightCard | null;
  phase: SpotlightPhase;
  running: boolean;
  /** When the running timer ends. 0 when no timer runs. */
  endsAt: number;
  /** Milliseconds left when the timer was last stopped or started. */
  remaining: number;
  total: number;
  readSeconds: number;
  answerSeconds: number;
  /** The lens Switch lens chose for the next draw. */
  nextLens: LensId | null;
  buildOn: boolean;
  drawn: number;
}

export interface Table {
  id: TableId;
  name: string;
  position: number;
  players: string[];
  /** fitLines(CHALLENGE.back.lines): one array of blanks per template line. */
  useCase: string[][];
}

/** The materialized, normalized workshop the UI works on. */
export interface Workshop {
  id: string;
  client: string;
  /** YYYY-MM-DD */
  date: string;
  session: SessionId;
  /** fitLines(CHALLENGE.lines): one array of blanks per template line. */
  challenge: { front: string[][] };
  /** Ordered by position. */
  tables: Table[];
  /** Every entry the viewer can read, ordered by (at, id). */
  entries: Entry[];
  /** Every table has a key; null when the table has no Spotlight state. */
  spotlights: Record<TableId, Spotlight | null>;
  createdAt: string;
  /** Local only: when this device last saw a change. */
  updatedAt: string;
}

/** A participant's question or parking-lot item, in the table's private document. */
export interface Suggestion {
  id: string;
  kind: "find-out" | "parked";
  text: string;
  name: string;
  at: string;
  status: "new" | "logged" | "dismissed";
  entryId: string | null;
  decidedBy: string;
  decidedAt: string;
}

export type ClockStatus = "idle" | "running" | "paused" | "ended";

/** The room clock in the live document. Times are server epoch milliseconds. */
export interface RoomClock {
  status: ClockStatus;
  /** The id of a clock preset, or "custom". */
  preset: string;
  /** Round length. */
  durationMs: number;
  /** When time is called, from the round start. */
  callAtMs: number;
  /**
   * The timings set for every round (the preset's, or a custom round's), before any minutes were added: the next
   * round starts with them, and Reset goes back to them.
   */
  baseDurationMs: number;
  baseCallAtMs: number;
  startedAt: number;
  /** 0 when not paused. An ended round keeps the time it ended here, so its elapsed time stays put. */
  pausedAt: number;
  /** Total paused time. */
  pausedMs: number;
  /** Elapsed time when time was called early; 0 if not. */
  calledAt: number;
  round: number;
}

/** The facilitator's broadcast, shown at the top of every view. */
export interface Banner {
  text: string;
  /** Who posted it (display name). */
  by: string;
  /** When it was posted (ISO). */
  at: string;
}

// ---------------------------------------------------------------- offline companion

/** A table in the offline companion: no position, array order is table order. */
export interface OfflineTable {
  id: string;
  name: string;
  players: string[];
  useCase: string[][];
}

/** The offline companion's workshop, exactly as its normalizeWorkshop returns it. */
export interface OfflineWorkshop {
  id: string;
  client: string;
  date: string;
  session: SessionId;
  challenge: { front: string[][] };
  tables: OfflineTable[];
  entries: Entry[];
  /** One Spotlight for the whole workshop; running is always false and endsAt 0 offline. */
  spotlight: Spotlight | null;
  ui: Record<string, string | number | boolean | null>;
  createdAt: string;
  updatedAt: string;
}

/** The offline companion's backup file. */
export interface OfflineBackup {
  format: "ground-truth-companion";
  version: 1;
  game: { name: string; version: string };
  exportedAt: string;
  workshop: OfflineWorkshop;
}

// ---------------------------------------------------------------- changes

/** Entry fields a change can set without moving the entry to another document. */
export type EntryDataField = Exclude<keyof Entry, "id" | "table" | "confidential">;

export type SpotlightSettingField = "readSeconds" | "answerSeconds";
/**
 * The Spotlight fields that change together while playing (a draw, a timer transition, a pause). They are
 * written as one group, so concurrent writers never leave a mix of two states.
 */
export type SpotlightPlay = Omit<Spotlight, SpotlightSettingField>;

export interface MetaFields {
  client: string;
  date: string;
  session: SessionId;
}

interface ChangeBase {
  workshopId: string;
}

type MetaChange = {
  [F in keyof MetaFields]: ChangeBase & { kind: "meta"; field: F; value: MetaFields[F] };
}[keyof MetaFields];

type EntryUpdate = {
  [F in EntryDataField]: ChangeBase & {
    kind: "entry-update";
    id: string;
    /** The entry's home: it does not change in an update. */
    table: TableId;
    confidential: boolean;
    field: F;
    value: Entry[F];
  };
}[EntryDataField];

/** Changes to the tables registry. The server owns that document: these go to the REST API. */
export type RegistryChange =
  | (ChangeBase & { kind: "table-add"; table: Table })
  | (ChangeBase & { kind: "table-rename"; table: TableId; name: string })
  | (ChangeBase & { kind: "table-move"; table: TableId; position: number })
  | (ChangeBase & { kind: "table-remove"; table: TableId });

/** One field-level difference between two versions of a workshop. */
export type Change =
  | MetaChange
  | (ChangeBase & { kind: "challenge"; line: number; blank: number; value: string })
  | (ChangeBase & { kind: "players"; table: TableId; value: string[] })
  | (ChangeBase & { kind: "use-case"; table: TableId; line: number; blank: number; value: string })
  | (ChangeBase & { kind: "entry-insert"; entry: Entry })
  | EntryUpdate
  | (ChangeBase & { kind: "entry-delete"; id: string; table: TableId; confidential: boolean })
  /** A new table or confidentiality: written whole into the new home document; the server takes the old copy away. */
  | (ChangeBase & { kind: "entry-move"; entry: Entry; from: { table: TableId; confidential: boolean } })
  | (ChangeBase & { kind: "spotlight-set"; table: TableId; value: Spotlight })
  | (ChangeBase & { kind: "spotlight-play"; table: TableId; value: SpotlightPlay })
  | (ChangeBase & { kind: "spotlight-setting"; table: TableId; field: SpotlightSettingField; value: number })
  | (ChangeBase & { kind: "spotlight-clear"; table: TableId })
  | RegistryChange;

export type ChangeKind = Change["kind"];
