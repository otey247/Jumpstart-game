// RemoteStore: the hosted CompanionStore. It opens the workshop's documents on the live server through one
// HocuspocusProvider each, all on the tab's shared socket (remote/hub.ts), keeps them on facilitator and scribe
// devices with y-indexeddb, and sends the table registry and everything else that is not a document over REST.
//
// Rules it keeps:
//   - A document is handed to the reconciler only once it has synced, or loaded from this device while the server
//     can't be reached: nothing is written before that.
//   - start() runs once, after the first full sync (or the offline load); the store resolves `ready` after it.
//   - The server's closes and refusals decide: session ended (stop, keep local data), access changed (fetch the
//     grant and documents again), update refused (keep a recovery copy, then reload that document from the server),
//     document deleted (drop it).
//   - No change made here is lost without the person knowing. Each document lists what this device changed and the
//     server has not confirmed (remote/pending.ts). When the workshop won't take those changes (the server refused
//     them, the device may no longer write the document, the document or the workshop went, or the session ended),
//     they go into the recovery copy (remote/recovery.ts) and the "recovery" event tells the page to offer it.
//     This device's copy of a document is deleted only once the recovery copy is on the device, read back. Documents
//     the device keeps that this visit doesn't open (a table removed, or taken from this person, while no page was
//     open) are read from the device into the copy the same way. A device that won't keep a change says so.
//   - Awareness: the live document carries what this device has open; a table's Spotlight document says this
//     device shows it. The device with the lowest client id among those that show it and may write it drives it.

import { HocuspocusProvider } from "@hocuspocus/provider";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { isSessionId } from "@gt/content";
import {
  LIMITS,
  canWrite,
  cleanLine,
  docAccess,
  docName,
  isId,
  isLocalOrigin,
  isRecord,
  normalizeTableName,
  orphanedEdits,
  own,
  parseDocName,
  readTablesRegistry,
  tableDocRefs,
  workshopDocRefs,
  writeLateFields,
  type Access,
  type DocRef,
  type DocSource,
  type EntryHome,
  type Grant,
  type OfflineWorkshop,
  type Table,
} from "@gt/model";
import { StoreCore, clampPosition, type RegistryRequest } from "./core.ts";
import type { FrameScheduler } from "./emitter.ts";
import { ApiError, request, storeErrorOf } from "./remote/http.ts";
import type { BudgetSocket, RemoteHub } from "./remote/hub.ts";
import { clearPending, hasPending, listsChanges, noPending, notePending, type Pending } from "./remote/pending.ts";
import {
  askToPersist,
  deleteDatabase,
  deleteRecoveryCopy,
  deleteWorkshopData,
  docDbName,
  forgetKeptCopy,
  holdsCopy,
  newestRecoveryCopy,
  personDatabases,
  personPrefix,
  rememberKeptCopy,
  saveRecoveryCopy,
} from "./remote/persistence.ts";
import { DocPersistence } from "./remote/doc-persistence.ts";
import { drivesFrom, presenceFrom, samePresence } from "./remote/presence.ts";
import { keepInCopy, refusedIn, settleCopy, type Refused, type Unconfirmed } from "./remote/recovery.ts";
import { authFailureAction, docCloseAction, statusOf } from "./remote/status.ts";
import type { TokenInfo, TokenSource } from "./remote/token.ts";
import {
  StoreError,
  type CreatedWorkshop,
  type MergeResult,
  type NewWorkshopInit,
  type PresenceEntry,
  type Principal,
  type RecoveryCopy,
  type StoreCapabilities,
  type SuggestionKind,
  type WorkshopSummary,
} from "./types.ts";

export interface RemoteStoreOptions {
  hub: RemoteHub;
  workshopId: string;
  /** The token answer (grant and documents), or null to open from this device's copy. */
  info: TokenInfo | null;
  /** The grant: from the token answer, or the last one known when opening offline. */
  grant: Grant;
  /** Who uses this device. principal.id is the person's presence id: databases and presence use it. */
  principal: Principal;
  /** The table awareness shows for this person: a guest's table, or a staff scribe's only table. */
  awarenessTableId: string | null;
  /** Staff: may list, create, and import workshops. */
  staff: boolean;
  frames?: FrameScheduler;
  /** Where the companion opens a workshop. */
  hrefFor?: (workshopId: string) => string;
}

interface DocEntry {
  name: string;
  ref: DocRef;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** The tab's socket the provider is on. */
  socket: BudgetSocket;
  awareness: Awareness | null;
  persistence: DocPersistence | null;
  /** Handed to the reconciler. */
  ready: boolean;
  /** Resolves once the document is ready, refused, or closed. */
  whenReady: Promise<void>;
  markReady: () => void;
  settle: () => void;
  /** Loaded from this device (or nothing to load). */
  loaded: boolean;
  /** The server refused to open it: left out. */
  refused: boolean;
  /** The server closed or refused it: its provider sends nothing more. */
  detached: boolean;
  /** Holds changes the server has not confirmed. */
  dirty: boolean;
  /** Which changes: what a recovery copy keeps if the workshop won't take them. */
  pending: Pending;
  /**
   * The notes an earlier visit changed here and never sent, as this device kept the list (`all`: no list was kept).
   * What they hold is this device's to speak for when a note leaves the document (@gt/model, moves.ts).
   */
  earlier: { ids: Set<string>; all: boolean };
  /** Its unconfirmed changes went into the recovery copy when the session ended (once: not again on every event). */
  endKept: boolean;
  /** That copy is on the device: leaving needs no second file for what this document holds unconfirmed. */
  endStored: boolean;
  authTries: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  offs: Array<() => void>;
  /** The reconciler's watch, once handed over. */
  unwatch: (() => void) | null;
  closed: boolean;
}

/** How long a burst of renames waits for typing to pause, and the longest it waits. */
const RENAME_QUIET_MS = 300;
const RENAME_MAX_WAIT_MS = 1000;
/** The least time between two renames of one table sent to the server. */
const RENAME_EVERY_MS = 1000;
/** Retries of a refused token before waiting longer. */
const TOKEN_RETRIES = 3;
/** Wait before asking again when the server could not open a document just now. */
const RETRY_LATER_MS = 3000;
/** How long the local copy may take to load before the document opens without it. */
const LOAD_TIMEOUT_MS = 3000;

const SPOTLIGHT_STATE = Object.freeze({ view: "spotlight" });

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * When a connection closes, the provider drops the other devices' awareness states but keeps their clocks. The server
 * sends every state again as the connection opens, unchanged, and a state whose clock isn't newer is ignored: who is
 * here, and who drives a Spotlight, would leave out everyone until each device renews its state, 15 seconds or more
 * later. Forget those clocks, so the states the server sends are taken.
 */
function forgetOthersClocks(awareness: Awareness): void {
  for (const id of [...awareness.meta.keys()]) {
    if (id !== awareness.clientID && !awareness.states.has(id)) awareness.meta.delete(id);
  }
}

function accessOf(grant: Grant, ref: DocRef): Access {
  try {
    return docAccess(grant, ref);
  } catch {
    return "none";
  }
}

export class RemoteStore extends StoreCore {
  readonly mode = "hosted" as const;
  readonly capabilities: StoreCapabilities;
  protected readonly src: DocSource;
  /** Resolves once the workshop can be shown; rejects with a StoreError when it can't be opened. */
  readonly ready: Promise<void>;

  private readonly hub: RemoteHub;
  private readonly tokens: TokenSource;
  private readonly persist: boolean;
  private readonly staff: boolean;
  private readonly hrefFor: (workshopId: string) => string;
  private readonly entries = new Map<string, DocEntry>();
  private readonly hubOffs: Array<() => void> = [];
  private readonly storeTimers = new Set<ReturnType<typeof setTimeout>>();
  private started = false;
  private everLive = false;
  /** The server could not be reached when the store opened; cleared once the socket connects. */
  private unreachable: boolean;
  /** Ready documents may come from this device alone (the server can't be reached). */
  private offlineOpen: boolean;
  private awarenessTable: string | null;
  private presence$: PresenceEntry[] = [];
  /** The newest recovery copy kept on this device, once read (changes are added to it after that). */
  private readonly copyRead: Promise<void>;
  /** Settles once the store started, or failed to: a recovery copy names tables and details from the workshop. */
  private readonly whenStarted: Promise<void>;
  private startSettled: () => void = () => undefined;
  /** Tables as this device last knew them, also ones removed since: a recovery copy names them. */
  private readonly lastTables = new Map<string, Table>();
  /**
   * Documents closing until this device's copy of them is deleted: none opens again before then, or it would load
   * the very changes being dropped from that copy.
   */
  private readonly closing = new Set<string>();
  /**
   * Documents whose refused changes the device couldn't keep in a recovery copy: its copy of the document still holds
   * them, so the document opens from the server alone for the rest of this visit. The next visit loads that copy,
   * is refused again, and keeps the changes then.
   */
  private readonly unkept = new Set<string>();
  /** Whether the recovery copy this page shows is on the device, as far as the last write says. */
  private copyStored = true;
  /** Keeping changes in the recovery copy that hasn't finished yet: leaving waits for these. */
  private readonly keeping = new Set<Promise<unknown>>();
  /** The token answer says which documents this person may open (never known while the server can't be reached). */
  private listed: boolean;
  private strandedRun: Promise<void> = Promise.resolve();
  private storageBad = false;
  private gone = false;
  private refreshing: Promise<void> | null = null;
  private readonly renameAt = new Map<string, number>();
  private readonly latestName = new Map<string, string>();
  private readonly renameSentAt = new Map<string, number>();

  constructor(opts: RemoteStoreOptions) {
    const hub = opts.hub;
    super(
      {
        workshopId: opts.workshopId,
        grant: opts.grant,
        principal: opts.principal,
        now: hub.time.now,
        ...(opts.frames ? { frames: opts.frames } : {}),
      },
      "connecting",
    );
    this.hub = hub;
    this.tokens = hub.tokenSource(opts.workshopId);
    this.staff = opts.staff;
    this.persist = hub.persist && opts.principal.role !== "participant";
    this.hrefFor = opts.hrefFor ?? ((id) => `/w/${encodeURIComponent(id)}/setup`);
    this.awarenessTable = opts.awarenessTableId;
    this.capabilities = {
      createWorkshops: opts.staff,
      deleteWorkshop: opts.grant.role === "facilitator" && !opts.grant.archived,
    };
    this.unreachable = opts.info === null;
    this.listed = opts.info !== null;
    this.offlineOpen = opts.info === null || !hub.online;
    this.src = {
      doc: (ref) => {
        const e = this.entries.get(docName(ref));
        return e && e.ready && !e.closed ? e.doc : null;
      },
      access: (ref) => {
        const access = accessOf(this.grant, ref);
        // Once the session has ended nothing more reaches the workshop: a change made now would only stay here.
        return access === "write" && this.hub.sessionEnded ? "read" : access;
      },
    };
    hub.retain();
    this.hubOffs.push(
      hub.on("change", () => {
        if (hub.sessionEnded) this.keepEnded();
        // Signed in again on this page: a session that ends later keeps what is unconfirmed then.
        else for (const e of this.entries.values()) e.endKept = e.endStored = false;
        this.refreshStatus();
      }),
      hub.on("connect", () => {
        this.unreachable = false;
        this.refreshStatus();
      }),
      hub.on("access-changed", () => void this.refreshAccess()),
    );
    // Only a device that keeps workshops keeps recovery copies; looking for one would create the database.
    this.copyRead = this.persist ? this.readCopy() : Promise.resolve();
    // Ask the browser not to clear what this device keeps when it runs short of space.
    if (this.persist) askToPersist();
    this.whenStarted = new Promise<void>((r) => {
      this.startSettled = r;
    });
    this.ready = this.boot(opts.info);
    // A failed open is reported through `ready`; nothing else waits on it.
    this.ready.catch(() => undefined).finally(() => this.startSettled());
  }

  /**
   * Read the recovery copy: copies not downloaded yet are offered again on this visit, taken over as one that only
   * this page adds to (another tab of the same person keeps its own).
   */
  private async readCopy(): Promise<void> {
    const copy = await newestRecoveryCopy(this.principal.id, this.workshopId, { take: true }).catch(() => null);
    if (!copy || this.recovery$ || this.destroyed) return;
    this.recovery$ = copy;
    if (copy.downloadedAt !== null) return;
    this.emitter.emit("recovery", copy);
    for (const e of this.entries.values()) this.settleKept(e);
  }

  // ---------------------------------------------------------------- opening

  private async boot(info: TokenInfo | null): Promise<void> {
    const time = Promise.race([this.hub.time.start(), sleep(2000)]);
    if (info) {
      for (const d of info.docs) if (accessOf(this.grant, d.ref) !== "none") this.openDoc(d.name, d.ref);
    } else {
      if (!this.persist) throw new StoreError("unavailable", "This workshop can't be opened without a connection.");
      for (const ref of workshopDocRefs(this.workshopId)) this.openDoc(docName(ref), ref);
    }
    await this.waitForDocs([...this.entries.values()]);
    if (!info) {
      // Offline: the tables this device knows decide which table documents to open.
      const meta = this.entries.get(docName({ kind: "meta", workshopId: this.workshopId }));
      if (!meta || !meta.ready || meta.doc.store.clients.size === 0) {
        throw new StoreError("unavailable", "This workshop isn't saved on this device yet. Connect to open it.");
      }
      this.openTableDocs();
      await this.waitForDocs([...this.entries.values()]);
    }
    if (this.destroyed) throw new StoreError("unavailable", "The workshop was closed.");
    if (this.gone) throw new StoreError("missing", "This workshop was deleted.");
    if (!this.entries.get(docName({ kind: "tables", workshopId: this.workshopId }))?.ready) {
      throw new StoreError("unavailable", "This workshop can't be opened right now. Try again.");
    }
    await time;
    for (const e of this.entries.values()) if (e.ready) this.handOver(e);
    this.start();
    this.started = true;
    this.startSettled();
    // A table added or removed while the documents opened.
    this.openTableDocs();
    this.refreshStatus();
    this.refreshPresence();
    void this.keepStranded();
  }

  /** Wait until every document is ready or refused; after the open timeout, settle for this device's copies. */
  private async waitForDocs(list: DocEntry[]): Promise<void> {
    const all = Promise.all(list.map((e) => e.whenReady));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), this.hub.openTimeoutMs);
    });
    const first = await Promise.race([all.then(() => "done" as const), timeout]);
    if (timer) clearTimeout(timer);
    if (first === "done") return;
    if (!this.persist) throw new StoreError("unavailable", "This workshop can't be opened right now. Try again.");
    this.offlineOpen = true;
    this.unreachable = true;
    for (const e of list) if (e.loaded) e.markReady();
    await Promise.race([all, sleep(LOAD_TIMEOUT_MS)]);
    for (const e of list) if (!e.ready && !e.refused) e.markReady();
  }

  private openDoc(name: string, ref: DocRef): DocEntry {
    const existing = this.entries.get(name);
    if (existing) return existing;
    const doc = new Y.Doc();
    const withAwareness = ref.kind === "live" || ref.kind === "spotlight";
    const awareness = withAwareness ? new Awareness(doc) : null;
    // Nothing reaches others until this device says something: a Spotlight is shown or not, the live document
    // always carries the view.
    if (awareness) awareness.setLocalState(ref.kind === "live" ? this.liveState() : null);
    const writable = canWrite(accessOf(this.grant, ref));
    let settle: () => void = () => undefined;
    const whenReady = new Promise<void>((r) => {
      settle = r;
    });
    const socket = this.hub.retain();
    const provider = new HocuspocusProvider({
      name,
      document: doc,
      awareness,
      websocketProvider: socket,
      token: () => this.token(),
      ...(writable ? { flushDelay: this.hub.flushDelayMs } : {}),
    });
    const e: DocEntry = {
      name,
      ref,
      doc,
      provider,
      socket,
      awareness,
      persistence: null,
      ready: false,
      whenReady,
      markReady: () => undefined,
      settle,
      loaded: false,
      refused: false,
      detached: false,
      dirty: false,
      pending: noPending(),
      earlier: { ids: new Set(), all: false },
      endKept: false,
      endStored: false,
      authTries: 0,
      timers: new Set(),
      offs: [],
      unwatch: null,
      closed: false,
    };
    e.markReady = () => {
      if (e.ready || e.closed) return;
      e.ready = true;
      settle();
      if (this.started && !this.destroyed) {
        this.handOver(e);
        this.absorb(true);
        this.refreshStatus();
      }
    };
    this.entries.set(name, e);

    provider.on("synced", ({ state }: { state: boolean }) => {
      if (!state || e.closed) return;
      e.markReady();
      // What the recovery copy holds may have reached the workshop while this device was away.
      this.settleKept(e);
      this.refreshStatus();
      // The tables as the server has them: what this device keeps for a table that went meanwhile is read now.
      if (ref.kind === "tables") void this.keepStranded();
    });
    provider.on("authenticated", ({ scope }: { scope?: unknown }) => {
      if (e.closed) return;
      e.authTries = 0;
      // The server dropped this device's awareness when the connection closed; say it again with a new clock.
      if (e.awareness) {
        const state = e.awareness.getLocalState();
        if (state !== null) e.awareness.setLocalState({ ...state });
      }
      if (scope === "readonly") this.readOnlyNow(e);
      else if (scope === "read-write") this.writableNow(e);
    });
    provider.on("authenticationFailed", ({ reason }: { reason: string }) => this.authFailed(e, reason));
    provider.on("close", ({ event }: { event?: { code?: unknown; reason?: unknown } }) => {
      if (awareness) forgetOthersClocks(awareness);
      const action = docCloseAction(event);
      if (action === null || e.closed) return;
      // The server closed this document: nothing more of it goes out on this socket.
      this.letGo(e);
      if (action === "refused") void this.dropRefused(e);
      else this.docDeleted(e);
    });
    provider.on("unsyncedChanges", ({ number }: { number: number }) => {
      if (number !== 0 || !provider.isSynced) return;
      // The server has every change this device sent.
      this.setDirty(e, false);
      this.settleKept(e);
    });
    const onUpdate = (_u: Uint8Array, origin: unknown, _d: Y.Doc, tr: Y.Transaction): void => {
      if (!isLocalOrigin(origin)) {
        // Something from the server: it may be what the recovery copy holds (a facilitator merged it).
        if (origin === provider) this.settleKept(e);
        return;
      }
      if (!canWrite(accessOf(this.grant, ref))) return;
      // Every change marks the document anew: another tab that read the mark before it never counts it as confirmed.
      if (e.dirty) e.persistence?.markUnsynced(true);
      else this.setDirty(e, true);
      if (listsChanges(ref.kind) && notePending(e.pending, ref, doc, tr)) e.persistence?.savePending(e.pending);
    };
    doc.on("update", onUpdate);
    e.offs.push(() => doc.off("update", onUpdate));
    const home: EntryHome | null =
      (ref.kind === "table" || ref.kind === "private") && ref.tableId !== undefined
        ? { tableId: ref.tableId, confidential: ref.kind === "private" }
        : null;
    if (home) {
      // A note left this document while this device held it (someone moved it, or took it away). What this device
      // changed in it that nobody else saw goes beside the note's tombstone, and the server carries it to the note
      // where it is now. A note that left without a word, with changes of this device the server never confirmed,
      // goes into the recovery copy.
      const onLeft = (tr: Y.Transaction): void => {
        if (e.closed || isLocalOrigin(tr.origin)) return;
        const unsent = (id: string): boolean => e.pending.all || e.pending.entries.has(id);
        const orphans = orphanedEdits(doc, tr, home, {
          earlier: (id) => e.earlier.all || e.earlier.ids.has(id),
        });
        const lost: Refused = { entries: [], tables: [], meta: null };
        for (const orphan of orphans) {
          if (orphan.kind === "late" && canWrite(accessOf(this.grant, ref))) {
            writeLateFields(doc, orphan.id, orphan.item, orphan.fields);
          } else if (unsent(orphan.id)) {
            lost.entries.push(orphan.entry);
          }
        }
        if (lost.entries.length) void this.keepRefused(lost);
      };
      doc.on("afterTransaction", onLeft);
      e.offs.push(() => doc.off("afterTransaction", onLeft));
    }
    if (awareness && ref.kind === "live") {
      const onChange = (): void => this.refreshPresence();
      awareness.on("change", onChange);
      e.offs.push(() => awareness.off("change", onChange));
    }

    if (this.persist && !this.unkept.has(name)) {
      const p = new DocPersistence(docDbName(this.principal.id, name), doc, {
        lost: () => this.keptCopyLost(e),
        keepAgain: () => !this.destroyed && !e.closed && !this.hub.sessionEnded,
        keeping: () => this.refreshStorage(),
      });
      e.persistence = p;
      void p.loaded(LOAD_TIMEOUT_MS).then(async (ok) => {
        if (e.closed) return;
        if (ok) {
          // The tables as this device last had them: a recovery copy can name one that went while no page was open.
          if (ref.kind === "tables") {
            for (const t of readTablesRegistry(doc)) {
              if (!this.lastTables.has(t.id)) this.lastTables.set(t.id, { ...t, players: [], useCase: [] });
            }
          }
          const unsynced = await p.unsynced();
          const kept = unsynced ? await p.pending() : null;
          if (e.closed) return;
          e.dirty = e.dirty || unsynced;
          if (kept) {
            for (const id of kept.entries) e.pending.entries.add(id);
            for (const id of kept.entries) e.earlier.ids.add(id);
            e.pending.table ||= kept.table;
            e.pending.meta ||= kept.meta;
            e.pending.all ||= kept.all;
            e.earlier.all ||= kept.all;
          } else if (unsynced && listsChanges(ref.kind)) {
            // Left unconfirmed with no list of what changed: everything in it counts.
            e.pending.all = true;
            e.earlier.all = true;
          }
        }
        if (e.closed) return;
        e.loaded = true;
        // The session ended before this device's copy of the document loaded: keep what it holds now.
        if (this.hub.sessionEnded) this.keepEnded();
        const unreachable = !this.hub.online || this.unreachable || this.hub.socketState !== "connected";
        if (this.offlineOpen && unreachable) e.markReady();
        // The handshake then carries what this device kept.
        provider.attach();
      });
    } else {
      e.loaded = true;
      provider.attach();
    }
    return e;
  }

  /** The reconciler watches a document from the moment it is ready. */
  private handOver(e: DocEntry): void {
    if (e.unwatch || e.closed) return;
    e.unwatch = this.watchDoc(e.ref, e.doc);
  }

  private async token(): Promise<string> {
    try {
      return await this.tokens.token();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) this.hub.endSession();
      else if (err instanceof ApiError && (err.status === 403 || err.status === 404)) this.lostWorkshop();
      throw err;
    }
  }

  private setDirty(e: DocEntry, dirty: boolean): void {
    if (e.closed) return;
    if (!dirty && hasPending(e.pending)) {
      clearPending(e.pending);
      e.persistence?.savePending(null);
    }
    if (!dirty) {
      // The server has what an earlier visit left unsent, and speaks for it from here on.
      e.earlier.ids.clear();
      e.earlier.all = false;
    }
    if (e.dirty === dirty) return;
    e.dirty = dirty;
    e.persistence?.markUnsynced(dirty);
    this.refreshStorage();
  }

  /**
   * Whether this device fails to keep a change the server has not confirmed: a write to the device failed (it is
   * full, or the browser refuses to store anything), so the change lives on this page alone until it syncs.
   */
  override storageProblem(): boolean {
    return this.storageBad;
  }

  private refreshStorage(): void {
    if (this.destroyed) return;
    let bad = false;
    // A document open from the server alone (unkept) is not kept either.
    for (const e of this.entries.values()) {
      if (!e.closed && e.dirty && this.persist && !(e.persistence?.keeps ?? false)) bad = true;
    }
    if (bad === this.storageBad) return;
    this.storageBad = bad;
    this.emitter.emit("storage", bad);
  }

  private later(e: DocEntry | null, ms: number, fn: () => void): void {
    const set = e ? e.timers : this.storeTimers;
    const t = setTimeout(() => {
      set.delete(t);
      if (!this.destroyed && !(e && e.closed)) fn();
    }, ms);
    set.add(t);
  }

  private authFailed(e: DocEntry, reason: unknown): void {
    if (e.closed || this.destroyed) return;
    switch (authFailureAction(reason)) {
      case "retry-token":
        this.tokens.invalidate();
        e.authTries += 1;
        this.later(e, e.authTries <= TOKEN_RETRIES ? 200 * 2 ** e.authTries : RETRY_LATER_MS * 2, () => {
          void e.provider.authenticate();
        });
        return;
      case "session-ended":
        this.hub.endSession();
        return;
      case "no-access":
        if (e.ref.tableId === undefined) {
          // The workshop itself: access went, or the workshop did. Ask again what this person may open.
          void this.refreshAccess();
          return;
        }
        e.refused = true;
        this.letGo(e);
        // This person can't open the table any more: what they changed there goes into the recovery copy.
        void this.closeKeeping([e]);
        if (this.started) this.absorb(true);
        this.refreshStatus();
        return;
      case "retry-later":
        this.later(e, RETRY_LATER_MS + Math.floor(Math.random() * 1000), () => {
          void e.provider.authenticate();
        });
        return;
    }
  }

  /**
   * The server let this document go (closed it, or refused to open it): detach its provider without telling the
   * server, so nothing it would still send waits on the server for the document's next connection.
   */
  private letGo(e: DocEntry): void {
    if (e.detached) return;
    e.detached = true;
    e.socket.forget(e.provider);
    e.provider.detach();
  }

  /** Stop syncing one document; with `clear`, delete what this device kept of it. */
  private closeDoc(e: DocEntry, clear: boolean): void {
    if (e.closed) return;
    e.closed = true;
    e.ready = false;
    e.settle();
    e.unwatch?.();
    e.unwatch = null;
    for (const off of e.offs) off();
    for (const t of e.timers) clearTimeout(t);
    e.timers.clear();
    e.provider.destroy();
    this.hub.release();
    const p = e.persistence;
    if (p) void (clear ? p.clear() : p.destroy());
    e.doc.destroy();
    if (this.entries.get(e.name) === e) this.entries.delete(e.name);
    this.refreshStorage();
  }

  // ---------------------------------------------------------------- tables as the registry changes

  private openTableDocs(): void {
    const reg = this.registryTables() ?? [];
    const want = new Set<string>();
    for (const t of reg) {
      for (const ref of tableDocRefs(this.workshopId, t.id)) {
        if (accessOf(this.grant, ref) === "none") continue;
        const name = docName(ref);
        want.add(name);
        if (!this.entries.has(name) && !this.closing.has(name)) this.openDoc(name, ref);
      }
    }
    const gone: DocEntry[] = [];
    for (const e of [...this.entries.values()]) {
      const tid = e.ref.tableId;
      if (tid === undefined || want.has(e.name)) continue;
      // A table this device is still adding is not in the registry yet.
      if (this.pendingTable(tid) === "adding") continue;
      gone.push(e);
    }
    // A table removed while this device held changes there (it was offline, and the registry synced before the
    // table's own documents said so): those changes go into the recovery copy first.
    if (gone.length) void this.closeKeeping(gone);
    if (this.shownSpotlight) this.showSpotlight(this.shownSpotlight);
  }

  protected override onDocUpdate(ref: DocRef, origin: unknown): void {
    // The tables as they were before the registry changes: a recovery copy can still name one this change removes.
    if (ref.kind === "tables" && this.started) for (const t of this.workshop.tables) this.lastTables.set(t.id, t);
    super.onDocUpdate(ref, origin);
  }

  protected override onRegistryChanged(): void {
    for (const t of this.workshop.tables) this.lastTables.set(t.id, t);
    if (!this.started || this.gone) return;
    this.openTableDocs();
    this.refreshStatus();
  }

  // ---------------------------------------------------------------- the server's closes

  /**
   * The workshop won't take what this device changed in a document: the server refused an update and closed the
   * document, or the device may no longer write it (the workshop was archived, say). Keep those changes in the
   * recovery copy first, then drop the document and this device's copy of it (the refused content would be sent
   * again) and open it fresh from the server.
   */
  private async dropRefused(e: DocEntry): Promise<void> {
    if (e.closed || this.destroyed) return;
    const { name, ref } = e;
    if (!(await this.closeKeeping([e]))) {
      // The device couldn't keep the copy: its copy of the document stays, and holds the refused changes still.
      if (this.destroyed || !this.started) return;
      this.unkept.add(name);
    }
    if (this.destroyed || this.gone || this.entries.has(name)) return;
    // The workshop keeps showing what it had until the fresh copy has synced and is absorbed.
    this.openDoc(name, ref);
    this.refreshStatus();
  }

  /**
   * Close documents the workshop won't take this device's changes in: keep those changes in the recovery copy, read
   * before they close, and once the copy is kept, delete this device's copies of the documents. Resolves whether the
   * changes were kept: not when the store closed first, or the device wouldn't keep the copy. The documents' copies
   * then stay on the device, so the changes are still there on the next visit.
   */
  private async closeKeeping(list: DocEntry[]): Promise<boolean> {
    const kept = this.keepUnconfirmed(list);
    const stores: DocPersistence[] = [];
    const names: string[] = [];
    for (const e of list) {
      if (e.closed) continue;
      if (e.persistence) stores.push(e.persistence);
      e.persistence = null;
      this.closeDoc(e, false);
      if (!this.closing.has(e.name)) names.push(e.name);
      this.closing.add(e.name);
    }
    const ok = await kept;
    await Promise.all(stores.map((p) => (ok ? p.clear() : p.destroy())));
    for (const name of names) this.closing.delete(name);
    return ok;
  }

  /**
   * The server opened a document read-only. When this device thought it could write it, the grant it has is out of
   * date: fetch it again. When it can't write it and holds changes the server never confirmed, those are refused.
   */
  private readOnlyNow(e: DocEntry): void {
    if (e.closed || this.destroyed) return;
    if (canWrite(accessOf(this.grant, e.ref))) void this.refreshAccess();
    else if (e.dirty) void this.dropRefused(e);
  }

  /**
   * The server opened a document this device may write. When the grant it has says it may only read it, the grant
   * changed while this device's connection was down (the workshop was reactivated, say), so no close told it: fetch
   * it again.
   */
  private writableNow(e: DocEntry): void {
    if (e.closed || this.destroyed) return;
    if (!canWrite(accessOf(this.grant, e.ref))) void this.refreshAccess();
  }

  /**
   * The session ended: what the server never confirmed goes into the recovery copy (it stays in the documents too,
   * and syncs if the person signs in again). Each document once, when its copy on this device has loaded: the hub
   * reports a change on every network event, and a copy the person downloaded must not come back as a new one.
   */
  private keepEnded(): void {
    const list = [...this.entries.values()].filter((e) => e.loaded && !e.endKept && !e.closed);
    if (!list.length) return;
    for (const e of list) e.endKept = true;
    void this.keepUnconfirmed(list).then((stored) => {
      // Still the same ended session: one that ended again since keeps anew.
      if (stored) for (const e of list) if (e.endKept) e.endStored = true;
    });
  }

  /**
   * Keep what these documents hold that the server never confirmed in the recovery copy. It is read now, before any of
   * them closes; the copy is built once the store has started. Resolves whether it is kept on the device (or there
   * was nothing to keep).
   */
  private keepUnconfirmed(list: DocEntry[]): Promise<boolean> {
    const held = list.filter((e) => !e.closed && (e.dirty || hasPending(e.pending)) && listsChanges(e.ref.kind));
    if (!held.length) return Promise.resolve(true);
    return this.keepRefused(refusedIn(held.map((e) => ({ ref: e.ref, doc: e.doc, pending: e.pending }))));
  }

  /**
   * Keep refused changes in the recovery copy, and offer it. Resolves whether the device has the copy, read back:
   * only then may the documents the changes came from be deleted from it. The page offers the copy either way.
   */
  private keepRefused(refused: Refused): Promise<boolean> {
    const stamp = new Date().toISOString();
    const run = (async () => {
      await this.whenStarted;
      await this.copyRead;
      if (this.destroyed || !this.started) return false;
      for (const t of this.workshop.tables) this.lastTables.set(t.id, t);
      const prev = this.recovery$;
      const next = keepInCopy(prev, refused, {
        workshop: this.workshop,
        table: (id) => this.workshop.tables.find((t) => t.id === id) ?? this.lastTables.get(id) ?? null,
        now: this.serverNow(),
        stamp,
      });
      if (!next) return true;
      if (next === prev) return this.copyStored || (await this.storeCopy(prev, next));
      this.recovery$ = next;
      const stored = await this.storeCopy(prev, next);
      if (!this.destroyed && this.recovery$ === next) this.emitter.emit("recovery", next);
      return stored;
    })();
    this.keeping.add(run);
    void run.finally(() => this.keeping.delete(run));
    return run;
  }

  /** Resolves once every change being kept in the recovery copy right now is kept, or couldn't be. */
  async whenKept(): Promise<void> {
    while (this.keeping.size) await Promise.allSettled([...this.keeping]);
  }

  /**
   * Another tab of this person deleted this device's copy of a document (the workshop refused that tab's changes,
   * or the document went). What this page changed there and the server hasn't confirmed is no longer kept on the
   * device, so it goes into the recovery copy, which settles once the server has it. A change made here later keeps
   * the document on the device again.
   */
  private keptCopyLost(e: DocEntry): void {
    if (e.closed || this.destroyed || this.hub.sessionEnded) return;
    if (e.dirty || hasPending(e.pending)) void this.keepUnconfirmed([e]);
  }

  /** What a document the server fully confirmed now holds of the recovery copy has reached the workshop. */
  private settleKept(e: DocEntry): void {
    const copy = this.recovery$;
    if (!copy || copy.downloadedAt !== null || e.closed || e.dirty || !listsChanges(e.ref.kind)) return;
    if (!e.provider.isSynced || e.provider.hasUnsyncedChanges) return;
    const next = settleCopy(copy, e.ref, e.doc);
    if (next === copy) return;
    this.recovery$ = next;
    void this.storeCopy(copy, next);
    this.emitter.emit("recovery", next);
  }

  protected override onRecoveryDownloaded(copy: RecoveryCopy): void {
    void this.storeCopy(copy, copy);
  }

  /**
   * Keep a copy on this device, or remove one that settled, and keep the list of copies not downloaded in step: it
   * names the workshop while any copy of it is not downloaded, this page's or another tab's. Resolves whether the
   * device has the copy, read back after the write (always, for a device that keeps nothing).
   */
  private async storeCopy(prev: RecoveryCopy | null, next: RecoveryCopy | null): Promise<boolean> {
    if (!this.persist) return true;
    const person = this.principal.id;
    try {
      let waiting: boolean;
      if (next) waiting = await saveRecoveryCopy(person, this.workshopId, next);
      else if (prev) waiting = await deleteRecoveryCopy(person, this.workshopId, prev.savedAt);
      else return true;
      if (waiting) rememberKeptCopy({ personId: person, workshopId: this.workshopId, guest: !this.staff });
      else forgetKeptCopy(person, this.workshopId);
      const stored = next === null || (await holdsCopy(person, this.workshopId, next));
      if (this.recovery$ === next) this.copyStored = stored;
      return stored;
    } catch {
      // The device refused (it is full, say): the copy is still offered on this page, and the documents it was made
      // from stay on the device.
      if (this.recovery$ === next) this.copyStored = false;
      return false;
    }
  }

  // ---------------------------------------------------------------- documents this visit doesn't open

  /**
   * Read what this device keeps for the workshop in documents this visit doesn't open into the recovery copy: a table
   * removed, or taken from this person, while no page had the workshop open. Their changes would otherwise wait on
   * the device for a sync that never comes. Runs once the server has said which documents and tables there are;
   * leaving the workshop waits for it.
   */
  keepStranded(): Promise<void> {
    this.strandedRun = this.strandedRun.then(() => this.readStranded()).catch(() => undefined);
    return this.strandedRun;
  }

  private async readStranded(): Promise<void> {
    const ready = (): boolean =>
      this.persist &&
      this.started &&
      !this.destroyed &&
      !this.gone &&
      this.listed &&
      (this.entryOf({ kind: "tables", workshopId: this.workshopId })?.provider.isSynced ?? false);
    if (!ready()) return;
    const person = this.principal.id;
    const prefix = `${personPrefix(person)}ws:${this.workshopId}:`;
    const all = (await personDatabases(person)).filter((n) => n.startsWith(prefix));
    if (!ready()) return;
    const mine = new Set(this.databaseNames());
    for (const name of this.closing) mine.add(docDbName(person, name));
    // A document that failed to keep its copy closed with its changes still on the device: read again here.
    const names = all.filter((n) => !mine.has(n) || this.unkept.has(n.slice(personPrefix(person).length)));
    if (!names.length) return;
    const docs: Array<{ name: string; ref: DocRef; doc: Y.Doc; kept: DocPersistence }> = [];
    for (const name of names) {
      const ref = parseDocName(name.slice(personPrefix(person).length));
      if (!ref || ref.workshopId !== this.workshopId) continue;
      const doc = new Y.Doc();
      docs.push({ name, ref, doc, kept: new DocPersistence(name, doc) });
    }
    const done: string[] = [];
    let stored: boolean;
    try {
      const held: Unconfirmed[] = [];
      await Promise.all(
        docs.map(async ({ name, ref, doc, kept }) => {
          // One that doesn't load stays on the device, for the next visit.
          if (!(await kept.loaded(LOAD_TIMEOUT_MS))) return;
          done.push(name);
          if (!listsChanges(ref.kind) || !(await kept.unsynced())) return;
          // Left unconfirmed with no list of what changed: everything in it counts.
          held.push({ ref, doc, pending: (await kept.pending()) ?? { ...noPending(), all: true } });
        }),
      );
      stored = !held.length || (await this.keepRefused(refusedIn(held)));
    } finally {
      await Promise.all(docs.map(({ kept }) => kept.destroy()));
      for (const { doc } of docs) doc.destroy();
    }
    // Only once the copy is on the device: until then the documents are where the changes are.
    if (!stored || this.destroyed) return;
    await Promise.all(done.map((n) => deleteDatabase(n)));
    for (const n of done) this.unkept.delete(n.slice(personPrefix(person).length));
  }

  private docDeleted(e: DocEntry): void {
    if (e.closed || this.destroyed) return;
    const tableId = e.ref.tableId;
    if (tableId === undefined) {
      this.lostWorkshop();
      return;
    }
    void this.closeKeeping([e]);
    if (this.started) this.absorb(true);
    this.refreshStatus();
    this.emitter.emit("deleted", { tableId });
  }

  /** The workshop was deleted, or this person can no longer open it: stop, and remove this device's copy. */
  private lostWorkshop(): void {
    if (this.gone || this.destroyed) return;
    this.gone = true;
    const names = [...this.entries.values()].map((e) => docDbName(this.principal.id, e.name));
    // What this device changed and the server never confirmed goes into the recovery copy before the rest goes.
    void this.closeKeeping([...this.entries.values()]).then((kept) => {
      if (kept) void deleteWorkshopData(this.principal.id, this.workshopId, names);
    });
    this.tokens.invalidate();
    this.emitter.emit("deleted", { tableId: null });
  }

  /** Access changed on the server: fetch the grant and the documents again, and open what it now allows. */
  private refreshAccess(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const run = (async () => {
      this.tokens.invalidate();
      let info: TokenInfo;
      try {
        info = await this.tokens.get();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) this.hub.endSession();
        else if (err instanceof ApiError && (err.status === 403 || err.status === 404)) this.lostWorkshop();
        return;
      }
      if (this.destroyed || this.gone) return;
      this.listed = true;
      this.applyGrant(info.grant);
      const listed = new Set(info.docs.map((d) => d.name));
      const unlisted = [...this.entries.values()].filter((e) => !listed.has(e.name));
      // Documents this person can no longer open: what they changed there goes into the recovery copy first.
      if (unlisted.length) void this.closeKeeping(unlisted);
      // Documents they can now only read: what the server never confirmed there is refused.
      for (const e of [...this.entries.values()]) {
        if (e.dirty && !canWrite(accessOf(this.grant, e.ref))) void this.dropRefused(e);
      }
      for (const d of info.docs) {
        if (!this.entries.has(d.name) && !this.closing.has(d.name)) this.openDoc(d.name, d.ref);
      }
      if (this.started) {
        this.openTableDocs();
        this.absorb(true);
      }
      this.refreshStatus();
      this.refreshPresence();
    })().finally(() => {
      this.refreshing = null;
    });
    this.refreshing = run;
    return run;
  }

  private applyGrant(next: Grant): void {
    this.grant.role = next.role;
    this.grant.tableIds = [...next.tableIds];
    this.grant.archived = next.archived;
    this.principal.role = next.role;
    this.principal.tableIds = next.role === "scribe" ? [...next.tableIds] : [];
    this.capabilities.deleteWorkshop = next.role === "facilitator" && !next.archived;
    if (next.role === "scribe" && this.staff)
      this.awarenessTable = next.tableIds.length === 1 ? next.tableIds[0]! : null;
  }

  // ---------------------------------------------------------------- status

  private refreshStatus(): void {
    if (this.destroyed) return;
    const open = [...this.entries.values()].filter((e) => !e.refused && !e.closed);
    const s = statusOf({
      sessionEnded: this.hub.sessionEnded,
      online: this.hub.online,
      gaveUp: this.hub.gaveUp || this.unreachable,
      socket: this.hub.socketState,
      allSynced: open.length > 0 && open.every((e) => e.provider.isSynced),
      everLive: this.everLive,
    });
    if (s === "live") this.everLive = true;
    this.setStatus(s);
  }

  // ---------------------------------------------------------------- presence and the Spotlight driver

  private liveState(): Record<string, unknown> {
    // A state with no field is never sent: say something even with no view.
    return this.presenceView ? { view: this.presenceView } : { typing: false };
  }

  private entryOf(ref: DocRef): DocEntry | null {
    const e = this.entries.get(docName(ref));
    return e && !e.closed ? e : null;
  }

  private selfEntry(): PresenceEntry {
    return {
      id: this.principal.id,
      name: this.principal.name,
      role: this.principal.role,
      tableId: this.principal.role === "participant" ? this.principal.tableId : this.awarenessTable,
      view: this.presenceView,
    };
  }

  override presence(): PresenceEntry[] {
    return this.presence$.length ? this.presence$.map((p) => ({ ...p })) : [this.selfEntry()];
  }

  private refreshPresence(): void {
    if (this.destroyed) return;
    const live = this.entryOf({ kind: "live", workshopId: this.workshopId });
    const states = live?.awareness?.getStates() ?? new Map<number, unknown>();
    const next = presenceFrom(states, live?.doc.clientID ?? -1, this.selfEntry());
    if (samePresence(next, this.presence$)) return;
    this.presence$ = next;
    this.emitter.emit("presence", this.presence());
  }

  override setPresenceView(view: string | null): void {
    super.setPresenceView(view);
    const live = this.entryOf({ kind: "live", workshopId: this.workshopId });
    live?.awareness?.setLocalState(this.liveState());
    this.refreshPresence();
  }

  override showSpotlight(tableId: string | null): void {
    super.showSpotlight(tableId);
    for (const e of this.entries.values()) {
      if (e.ref.kind !== "spotlight" || !e.awareness || e.closed) continue;
      // Only a device that may write the Spotlight says it shows it: the others never drive it.
      const shown = e.ref.tableId === tableId && canWrite(accessOf(this.grant, e.ref));
      const current = e.awareness.getLocalState();
      if (shown && current === null) e.awareness.setLocalState({ ...SPOTLIGHT_STATE });
      else if (!shown && current !== null) e.awareness.setLocalState(null);
    }
  }

  override drivesSpotlight(tableId: string): boolean {
    if (!super.drivesSpotlight(tableId)) return false;
    const e = this.entryOf({ kind: "spotlight", workshopId: this.workshopId, tableId });
    // Only a device that is connected and synced, and that the others agree on, writes what comes due. One that is
    // offline, or still opening from this device's copy, would write from a state the others moved on from, and
    // Spotlight's fields are written together: where its client id is the higher one, the merge would bring that
    // whole state back on every screen. Every screen shows the phase and timer derived from stored state meanwhile.
    if (!e || !e.awareness || !e.provider.isSynced || this.hub.socketState !== "connected") return false;
    return drivesFrom(e.awareness.getStates(), e.doc.clientID, tableId);
  }

  override async setMyTable(tableId: string | null): Promise<void> {
    if (this.principal.role !== "participant") {
      throw new StoreError("forbidden", "Only participants pick their table here.");
    }
    if (tableId !== null && !(this.registryTables() ?? []).some((t) => t.id === tableId)) {
      throw new StoreError("missing", "That table is no longer in the workshop.");
    }
    if (this.principal.tableId === tableId) return;
    try {
      await request(this.hub.http, "PATCH", "/api/me", { tableId });
    } catch (err) {
      throw storeErrorOf(err);
    }
    await super.setMyTable(tableId);
    // The server shows the new table from this device's next awareness update: send one.
    const live = this.entryOf({ kind: "live", workshopId: this.workshopId });
    live?.awareness?.setLocalState(this.liveState());
    this.refreshPresence();
  }

  // ---------------------------------------------------------------- what is only on this device

  override hasUnsyncedChanges(): boolean {
    // A change made while the document could be written stays unconfirmed if access dropped since: count it.
    for (const e of this.entries.values()) if (!e.closed && e.dirty) return true;
    return false;
  }

  /**
   * Whether leaving needs a backup of the whole workshop to keep what the server has not confirmed. Not once the
   * session has ended and every such change is in a recovery copy on the device: the copy's file is the one to keep.
   * The room clock, the banner, and Spotlight play are live state, and no copy or merge carries them.
   */
  hasChangesToBackUp(): boolean {
    const ended = this.hub.sessionEnded;
    for (const e of this.entries.values()) {
      if (e.closed || !e.dirty) continue;
      if (!ended) return true;
      if (listsChanges(e.ref.kind) && !e.endStored) return true;
    }
    return false;
  }

  /** The names of the databases this store keeps on the device (for sign-out). */
  databaseNames(): string[] {
    return [...this.entries.values()].map((e) => docDbName(this.principal.id, e.name));
  }

  /**
   * The databases whose content the open documents hold: what they keep unconfirmed is this store's to sync or to
   * offer. A document opened from the server alone (its copy on the device holds changes that couldn't be kept in a
   * recovery copy) doesn't count.
   */
  heldDatabases(): string[] {
    const out: string[] = [];
    for (const e of this.entries.values())
      if (e.persistence && !e.closed) out.push(docDbName(this.principal.id, e.name));
    return out;
  }

  /** The documents this store has open, by name: everything this device holds of the workshop now. */
  documents(): Map<string, Y.Doc> {
    const out = new Map<string, Y.Doc>();
    for (const e of this.entries.values()) if (!e.closed) out.set(e.name, e.doc);
    return out;
  }

  // ---------------------------------------------------------------- the tables registry over REST

  override renameTable(tableId: string, name: string): Promise<void> {
    this.renameAt.set(tableId, Date.now());
    this.latestName.set(tableId, typeof name === "string" ? name : "");
    return super.renameTable(tableId, name);
  }

  /**
   * Typing a name sends at most one request a second: wait for a pause in the typing, or a second at most, and a
   * second after the table's last rename went out.
   */
  private async renamePause(tableId: string): Promise<void> {
    const start = Date.now();
    for (;;) {
      const last = this.renameAt.get(tableId) ?? 0;
      const sent = this.renameSentAt.get(tableId) ?? -Infinity;
      const typed = Math.min(last + RENAME_QUIET_MS, start + RENAME_MAX_WAIT_MS);
      const wait = Math.max(typed, sent + RENAME_EVERY_MS) - Date.now();
      if (wait <= 0) return;
      await sleep(wait);
    }
  }

  private tablesPath(tableId?: string): string {
    const base = `/api/workshops/${encodeURIComponent(this.workshopId)}/tables`;
    return tableId === undefined ? base : `${base}/${encodeURIComponent(tableId)}`;
  }

  /** A table name as the server keeps it: cleaned, and the default name when it is empty. */
  private tableName(tableId: string, name: string): string {
    const reg = this.registryTables() ?? [];
    const i = reg.findIndex((t) => t.id === tableId);
    return normalizeTableName(cleanLine(name, LIMITS.name), i < 0 ? reg.length : i);
  }

  protected async registryRequest(op: RegistryRequest): Promise<void> {
    if (this.destroyed) throw new StoreError("unavailable", "The workshop is closed.");
    try {
      switch (op.kind) {
        case "add":
          await request(this.hub.http, "POST", this.tablesPath(), {
            id: op.tableId,
            name: this.tableName(op.tableId, op.name),
          });
          return;
        case "rename": {
          await this.renamePause(op.tableId);
          const name = this.tableName(op.tableId, this.latestName.get(op.tableId) ?? op.name);
          // Typing back to the name the registry already has needs no request.
          if ((this.registryTables() ?? []).some((t) => t.id === op.tableId && t.name === name)) return;
          this.renameSentAt.set(op.tableId, Date.now());
          await request(this.hub.http, "PATCH", this.tablesPath(op.tableId), { name });
          return;
        }
        case "move": {
          const count = (this.registryTables() ?? []).length;
          await request(this.hub.http, "PATCH", this.tablesPath(op.tableId), {
            position: clampPosition(op.position, Math.max(count, 1)),
          });
          return;
        }
        case "remove":
          await request(this.hub.http, "DELETE", this.tablesPath(op.tableId));
          return;
      }
    } catch (err) {
      throw storeErrorOf(err);
    }
  }

  // ---------------------------------------------------------------- the rest over REST

  async submitSuggestion(tableId: string, kind: SuggestionKind, text: string): Promise<void> {
    const clean = typeof text === "string" ? text.trim() : "";
    if (!clean) throw new StoreError("invalid", "Type the question or idea first.");
    if (!isId(tableId)) throw new StoreError("missing", "That table is no longer in the workshop.");
    try {
      await request(this.hub.http, "POST", `/api/workshops/${encodeURIComponent(this.workshopId)}/suggestions`, {
        tableId,
        kind,
        text: clean,
      });
    } catch (err) {
      throw storeErrorOf(err);
    }
  }

  async listWorkshops(): Promise<WorkshopSummary[]> {
    if (!this.staff) return this.started ? [this.ownSummary()] : [];
    let data: unknown;
    try {
      data = await request(this.hub.http, "GET", "/api/workshops");
    } catch (err) {
      if (this.started) return [this.ownSummary()];
      throw storeErrorOf(err);
    }
    const list = isRecord(data) ? own(data, "workshops") : null;
    const out: WorkshopSummary[] = [];
    for (const w of Array.isArray(list) ? list : []) {
      const s = summaryOf(w, this.hrefFor);
      if (s) out.push(s);
    }
    if (this.started && !out.some((w) => w.id === this.workshopId)) out.unshift(this.ownSummary());
    return out;
  }

  private ownSummary(): WorkshopSummary {
    const w = this.workshop;
    return {
      id: this.workshopId,
      client: w.client,
      date: w.date,
      session: w.session,
      notes: w.entries.length,
      updatedAt: w.updatedAt,
      href: this.hrefFor(this.workshopId),
    };
  }

  async createWorkshop(init: NewWorkshopInit = {}): Promise<CreatedWorkshop> {
    if (!this.staff) throw new StoreError("forbidden", "Only staff can create workshops.");
    const body: Record<string, unknown> = {};
    if (init.client !== undefined) body.client = cleanLine(init.client, LIMITS.name);
    if (init.date) body.date = init.date;
    if (init.session && isSessionId(init.session)) body.session = init.session;
    if (init.tables?.length) body.tables = init.tables.map((t) => ({ name: cleanLine(t.name, LIMITS.name) }));
    return this.created(await this.call("POST", "/api/workshops", body));
  }

  async importWorkshop(backup: OfflineWorkshop): Promise<CreatedWorkshop> {
    if (!this.staff) throw new StoreError("forbidden", "Only staff can create workshops.");
    return this.created(await this.call("POST", "/api/workshops/import", backup));
  }

  async mergeBackup(backup: OfflineWorkshop): Promise<MergeResult> {
    const data = await this.call("POST", `/api/workshops/${encodeURIComponent(this.workshopId)}/import`, backup);
    const added = isRecord(data) ? own(data, "added") : null;
    const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    return {
      added: count(isRecord(added) ? own(added, "entries") : 0),
      tables: count(isRecord(added) ? own(added, "tables") : 0),
      skipped: count(isRecord(data) ? own(data, "skipped") : 0),
    };
  }

  async deleteWorkshop(): Promise<{ href: string | null }> {
    await this.call("DELETE", `/api/workshops/${encodeURIComponent(this.workshopId)}`);
    return { href: "/" };
  }

  private async call(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    try {
      return await request<unknown>(this.hub.http, method, path, body);
    } catch (err) {
      throw storeErrorOf(err);
    }
  }

  private created(data: unknown): CreatedWorkshop {
    const w = isRecord(data) ? own(data, "workshop") : null;
    const id = isRecord(w) ? own(w, "id") : null;
    if (!isId(id)) throw new StoreError("failed", "The workshop server sent something unexpected. Try again.");
    return { id, href: this.hrefFor(id) };
  }

  // ---------------------------------------------------------------- closing

  override destroy(): void {
    if (this.destroyed) return;
    super.destroy();
    for (const off of this.hubOffs) off();
    this.hubOffs.length = 0;
    for (const t of this.storeTimers) clearTimeout(t);
    this.storeTimers.clear();
    for (const e of [...this.entries.values()]) this.closeDoc(e, false);
    this.entries.clear();
    this.hub.release();
  }
}

/** One workshop from GET /api/workshops, checked, as the switcher shows it. */
export function summaryOf(w: unknown, hrefFor: (id: string) => string): WorkshopSummary | null {
  if (!isRecord(w)) return null;
  const id = own(w, "id");
  if (!isId(id)) return null;
  const date = own(w, "date");
  const session = own(w, "session");
  const updatedAt = own(w, "updatedAt");
  return {
    id,
    client: cleanLine(own(w, "title"), LIMITS.name),
    date: typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
    session: isSessionId(session) ? session : "current-state",
    notes: null,
    updatedAt: typeof updatedAt === "string" ? updatedAt : "",
    href: hrefFor(id),
  };
}
