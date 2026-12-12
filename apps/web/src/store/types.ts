// The store seam: the one interface the companion views talk to. LocalStore (in-memory, dev and tests) and the
// hosted RemoteStore implement it, so views never know which one they run on.

import type {
  Banner,
  Change,
  Grant,
  OfflineBackup,
  OfflineWorkshop,
  RejectReason,
  Role,
  RoomClock,
  Suggestion,
  Table,
  Workshop,
} from "@gt/model";
import type { SessionId } from "@gt/content";

export type StoreMode = "local" | "hosted";

/**
 * How this device stands with the workshop's documents.
 * - local: an in-memory store with no server (dev and tests).
 * - connecting: opening the documents for the first time.
 * - live: every open document is synced.
 * - reconnecting: the connection dropped and is being restored; edits keep working.
 * - offline: no connection; edits are kept on this device and sync when it is back.
 * - session-ended: the sign-in expired; edits are kept on this device until the person signs in again.
 */
export type SyncStatus = "local" | "connecting" | "live" | "reconnecting" | "offline" | "session-ended";

/** Who is using this device, as the server knows them. */
export interface Principal {
  /** Stable id for this person in this workshop. Matches ID_RE. */
  id: string;
  /** Display name. Untrusted: escape it. */
  name: string;
  role: Role;
  /** Tables a scribe writes. Empty for facilitators (who write every table) and participants. */
  tableIds: string[];
  /**
   * The table this person sits at: a participant's chosen table (they can change it), or a guest scribe's
   * table. Null for facilitators, for staff scribes, and for a participant who has not picked a table yet.
   */
  tableId: string | null;
}

export interface RejectedChange {
  change: Change;
  reason: RejectReason;
}

export interface TouchResult {
  /** Changes the documents refused. They have already been reported through the "rejected" event. */
  rejected: RejectedChange[];
}

/** A table registry operation still on its way to the server. */
export type RegistryPending = "adding" | "renaming" | "moving" | "removing";

/** The live document: the room clock and the facilitator's banner. */
export interface LiveState {
  clock: RoomClock;
  banner: Banner | null;
}

/** One workshop in the switcher. */
export interface WorkshopSummary {
  id: string;
  client: string;
  /** YYYY-MM-DD */
  date: string;
  session: SessionId;
  /** Notes the viewer can see, when known. */
  notes: number | null;
  /** ISO time of the last change, when known. Used to order the list. */
  updatedAt: string;
  /** Where the companion opens this workshop (its Setup view). */
  href: string;
}

/** What a store can do beyond the open workshop. Views hide what it cannot. */
export interface StoreCapabilities {
  /** Create a workshop, import a backup as a new one, and duplicate a setup. */
  createWorkshops: boolean;
  /** Delete the open workshop. LocalStore resets it instead. */
  deleteWorkshop: boolean;
}

export interface NewWorkshopInit {
  client?: string;
  date?: string;
  session?: SessionId;
  tables?: Array<{ name: string }>;
}

/** Where a newly created or imported workshop opens. */
export interface CreatedWorkshop {
  id: string;
  href: string;
}

export interface MergeResult {
  /** Notes added. */
  added: number;
  /** Notes left out because their id already exists. */
  skipped: number;
  /** Tables added. */
  tables: number;
}

/** A participant's someone-should-check question, or an idea for later. */
export type SuggestionKind = Suggestion["kind"];

export type SuggestionDecisionInput =
  { status: "logged"; entryId: string } | { status: "dismissed" } | { status: "new" };

export interface PresenceEntry {
  /** Stable per person. */
  id: string;
  name: string;
  role: Role;
  /** The table they are at, when known. */
  tableId: string | null;
  /** What they have open (an awareness view such as "log", "room", or "spotlight"), when known. */
  view: string | null;
}

/** What a recovery copy holds that the workshop didn't take. The rest of its backup is there so the file merges. */
export interface RecoveryHeld {
  /** Notes, by id. */
  entries: string[];
  /** Tables whose players or use case changed, by id. */
  tables: string[];
  /** The workshop's client, date, session deck, or Challenge card. */
  meta: boolean;
}

/**
 * The changes this device made that the workshop didn't take: refused by the server, made in a workshop that was
 * archived or a table taken from this person meanwhile, or never confirmed before the session ended. The server's
 * copy is unchanged; this copy is kept on the device so the person can download it and nothing typed here is lost.
 * Changes keep collecting in one copy until it is downloaded.
 */
export interface RecoveryCopy {
  /** When the first change in it was kept, ISO, device time. It names the copy. */
  savedAt: string;
  /** When the person downloaded it, or null: until then the notice comes back on every visit. */
  downloadedAt: string | null;
  held: RecoveryHeld;
  /**
   * The held notes with the tables they belong to, and the workshop's details, in the companion's backup format:
   * Import a backup, then Merge into this workshop, adds the notes back.
   */
  backup: OfflineBackup;
}

/**
 * Events a store emits. Handlers run synchronously, except "change", which is coalesced to at most one
 * per animation frame.
 */
export interface StoreEvents {
  /** The sync status changed. */
  status: SyncStatus;
  /**
   * The materialized workshop (or the live document, or suggestions) changed for a reason other than this
   * device's own touch(): a remote edit, a registry operation that started, settled, or failed, or a refused
   * change put back. Coalesced: however many of these arrive in one frame, views render once.
   */
  change: { remote: boolean };
  /** Changes the documents refused. live has already been put back in step with the documents. */
  rejected: RejectedChange[];
  /**
   * A table registry operation started, finished, or failed: pendingTable() answers differ. A "change" follows
   * on the next frame, so views need not render for this one.
   */
  registry: { tableId: string };
  /** The room clock or banner changed (any origin). */
  live: LiveState;
  /** A table's suggestions changed (any origin). */
  suggestions: { tableId: string };
  /** The set of connected people changed. */
  presence: PresenceEntry[];
  /**
   * Changes the workshop didn't take were kept in the recovery copy (recoveryCopy() returns it), and the refused part
   * of the workshop was reloaded from the server; or the copy was downloaded; or (null) every change in it has
   * reached the workshop since, and it is gone. Show RECOVERY_NOTICE with a Download action while one is not
   * downloaded.
   */
  recovery: RecoveryCopy | null;
  /**
   * The workshop (tableId null) or one table (its id) was deleted on the server. The store dropped it; for the
   * whole workshop it stopped syncing and removed this device's copy.
   */
  deleted: { tableId: string | null };
  /**
   * Whether this device fails to keep a change the server has not confirmed (storageProblem() answers the same): a
   * write to the device failed, so the change lives on the open page alone until it syncs. Show STORAGE_NOTICE with
   * a way to download a backup while it is true.
   */
  storage: boolean;
}

/** What to tell the person while the device can't keep their changes. Pair it with a backup download. */
export const STORAGE_NOTICE = "This device can't keep your changes right now.";
/** What to do about it. */
export const STORAGE_NEXT =
  "They reach the workshop when this device is back online. Until then, keep this page open, or download a backup to keep them.";

/** What to tell the person when a recovery copy was kept. Pair it with a Download action. */
export const RECOVERY_NOTICE = "Some changes on this device couldn't be saved to the workshop.";

export type StoreEventName = keyof StoreEvents;

/**
 * The store every companion view talks to.
 *
 * The UI mutates `workshop` in place, the way the offline companion mutates its workshop, and calls touch()
 * right after, synchronously. touch() writes the difference to the documents (commitLocal). Remote changes are
 * absorbed into the same object in place (absorbRemote) before any further local edit, and announced with a
 * "change" event once per animation frame, so views re-render at most once a frame.
 *
 * Never mutate `workshop.tables` membership, names, or order directly: those are the server's tables
 * registry. Use addTable, renameTable, moveTable, and removeTable, which show the change at once (pending)
 * and confirm it when the registry has it.
 */
export interface CompanionStore {
  readonly mode: StoreMode;
  readonly workshopId: string;
  /** The materialized workshop: everything the viewer can read. Mutate it in place, then touch(). */
  readonly workshop: Workshop;
  /** What the viewer may do (docAccess decides per document). */
  readonly grant: Grant;
  readonly principal: Principal;
  readonly capabilities: StoreCapabilities;
  /** Server time in epoch milliseconds. Spotlight timers and entry times use it. */
  serverNow(): number;

  /**
   * Write the viewer's edits since the last touch() or absorbed change. Call it synchronously after mutating
   * `workshop`. Refused changes are reported with the "rejected" event before touch() returns, and the
   * workshop is put back in step with the documents.
   */
  touch(): TouchResult;

  readonly status: SyncStatus;
  /** Subscribe to an event. Returns the unsubscribe function. */
  on<K extends StoreEventName>(type: K, fn: (detail: StoreEvents[K]) => void): () => void;

  // ---------------------------------------------------------------- tables registry (facilitators)
  /** Add a table at the end. It shows at once as "adding"; the promise resolves when the registry has it. */
  addTable(name?: string): Promise<Table>;
  /**
   * Rename a table. Safe to call on every keystroke: the name shows at once, one request per table is in
   * flight, and the last name always wins.
   */
  renameTable(tableId: string, name: string): Promise<void>;
  /** Move a table to a position (its sort key). The newest position wins. */
  moveTable(tableId: string, position: number): Promise<void>;
  /** Remove a table and every note at it. It shows as "removing" until the registry drops it. */
  removeTable(tableId: string): Promise<void>;
  /** The registry operation still pending for a table, or null. */
  pendingTable(tableId: string): RegistryPending | null;

  // ---------------------------------------------------------------- live document
  readonly live: LiveState;
  /** Write the room clock (facilitators). False when the viewer cannot write the live document. */
  setClock(clock: RoomClock): boolean;
  /** Post a banner, or take it down with null (facilitators). False when the viewer cannot. */
  setBanner(text: string | null): boolean;

  // ---------------------------------------------------------------- suggestions
  /** A table's suggestions, oldest first: empty when the viewer cannot read the table's private document. */
  suggestions(tableId: string): Suggestion[];
  /** Log (with the new entry's id), dismiss, or reopen a suggestion. False when it is gone or not writable. */
  decideSuggestion(tableId: string, suggestionId: string, decision: SuggestionDecisionInput): boolean;
  /** Send a question or parking lot item to a table (participants; the server writes it). */
  submitSuggestion(tableId: string, kind: SuggestionKind, text: string): Promise<void>;

  // ---------------------------------------------------------------- presence and Spotlight driving
  /** Who is connected now, one entry per person however many devices they use. Empty when unknown. */
  presence(): PresenceEntry[];
  /**
   * Tell the room what this device has open: an awareness view (AWARENESS_VIEW_RE in @gt/model, for example
   * "log", "room", or "spotlight"), or null. Others see it in presence(). Invalid values count as null.
   */
  setPresenceView(view: string | null): void;
  /**
   * The table whose Spotlight this device shows and runs (its timers), or null. Every device showing the same
   * table agrees on one of them to write the transitions that come due on their own, so each is written once.
   */
  showSpotlight(tableId: string | null): void;
  /**
   * Whether this device writes a table's Spotlight transitions that come due on their own (spotlightTick).
   * True when it can write that table's Spotlight, shows it (showSpotlight), and no other connected device that
   * also can and does takes precedence. A device that cannot see others (offline, or the in-memory store)
   * decides on the first two alone.
   */
  drivesSpotlight(tableId: string): boolean;
  /**
   * A participant picks the table they sit at (null to pick none): it sets principal.tableId, which the
   * participant view follows and suggestions go to. Rejects with StoreError "forbidden" for any other role and
   * "missing" for a table that is not in the workshop. A "change" follows.
   */
  setMyTable(tableId: string | null): Promise<void>;

  // ---------------------------------------------------------------- what is still on this device only
  /**
   * Whether a document this store has open holds changes the server has not confirmed yet (made offline, or
   * still on their way). Always false for the in-memory store.
   */
  hasUnsyncedChanges(): boolean;
  /**
   * Whether this device fails to keep a change the server has not confirmed: see the "storage" event. Always false
   * for the in-memory store.
   */
  storageProblem(): boolean;
  /** The newest recovery copy kept for this workshop on this device, or null. See the "recovery" event. */
  recoveryCopy(): RecoveryCopy | null;
  /** The person downloaded this copy: it stops coming back, and later changes start a new one. */
  recoveryDownloaded(copy: RecoveryCopy): void;

  // ---------------------------------------------------------------- workshops
  /** The viewer's workshops for the switcher, this one included. */
  listWorkshops(): Promise<WorkshopSummary[]>;
  createWorkshop(init?: NewWorkshopInit): Promise<CreatedWorkshop>;
  /** A backup as a new workshop. */
  importWorkshop(backup: OfflineWorkshop): Promise<CreatedWorkshop>;
  /** Merge a backup into this workshop (facilitators): the offline companion's merge rule. */
  mergeBackup(backup: OfflineWorkshop): Promise<MergeResult>;
  /** Delete this workshop. Resolves with where to go next, or null when it was reset in place. */
  deleteWorkshop(): Promise<{ href: string | null }>;

  /** Stop syncing and release every document and listener. */
  destroy(): void;
}

/** A store operation that cannot be done. `code` is for code; `message` can be shown to a person. */
export class StoreError extends Error {
  constructor(
    readonly code: "unsupported" | "forbidden" | "last-table" | "missing" | "unavailable" | "invalid" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
}
