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
//   - Awareness: the live document carries what this device has open; a table's Spotlight document says this
//     device shows it. The device with the lowest client id among those that show it and may write it drives it.

import { HocuspocusProvider } from "@hocuspocus/provider";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { isSessionId } from "@gt/content";
import {
  GAME_INFO,
  LIMITS,
  canWrite,
  cleanLine,
  docAccess,
  docName,
  isId,
  isLocalOrigin,
  isRecord,
  normalizeTableName,
  own,
  tableDocRefs,
  toOfflineBackup,
  workshopDocRefs,
  type Access,
  type DocRef,
  type DocSource,
  type Grant,
  type OfflineWorkshop,
} from "@gt/model";
import { StoreCore, clampPosition, type RegistryRequest } from "./core.ts";
import type { FrameScheduler } from "./emitter.ts";
import { ApiError, request, storeErrorOf } from "./remote/http.ts";
import type { BudgetSocket, RemoteHub } from "./remote/hub.ts";
import {
  DocPersistence,
  deleteWorkshopData,
  docDbName,
  newestRecoveryCopy,
  saveRecoveryCopy,
} from "./remote/persistence.ts";
import { drivesFrom, presenceFrom, samePresence } from "./remote/presence.ts";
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
  private recovery$: RecoveryCopy | null = null;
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
    this.offlineOpen = opts.info === null || !hub.online;
    this.src = {
      doc: (ref) => {
        const e = this.entries.get(docName(ref));
        return e && e.ready && !e.closed ? e.doc : null;
      },
      access: (ref) => accessOf(this.grant, ref),
    };
    hub.retain();
    this.hubOffs.push(
      hub.on("change", () => this.refreshStatus()),
      hub.on("connect", () => {
        this.unreachable = false;
        this.refreshStatus();
      }),
      hub.on("access-changed", () => void this.refreshAccess()),
    );
    this.ready = this.boot(opts.info);
    // A failed open is reported through `ready`; nothing else waits on it.
    this.ready.catch(() => undefined);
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
    // A table added or removed while the documents opened.
    this.openTableDocs();
    // Only a device that keeps workshops keeps recovery copies; looking for one would create the database.
    if (this.persist) {
      void newestRecoveryCopy(this.principal.id, this.workshopId).then((copy) => {
        if (copy && !this.recovery$) this.recovery$ = copy;
      });
    }
    this.refreshStatus();
    this.refreshPresence();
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
      this.refreshStatus();
    });
    provider.on("authenticated", () => {
      if (e.closed) return;
      e.authTries = 0;
      // The server dropped this device's awareness when the connection closed; say it again with a new clock.
      if (e.awareness) {
        const state = e.awareness.getLocalState();
        if (state !== null) e.awareness.setLocalState({ ...state });
      }
    });
    provider.on("authenticationFailed", ({ reason }: { reason: string }) => this.authFailed(e, reason));
    provider.on("close", ({ event }: { event?: { code?: unknown; reason?: unknown } }) => {
      const action = docCloseAction(event);
      if (action === null || e.closed) return;
      // The server closed this document: nothing more of it goes out on this socket.
      this.letGo(e);
      if (action === "refused") void this.updateRefused(e);
      else this.docDeleted(e);
    });
    provider.on("unsyncedChanges", ({ number }: { number: number }) => {
      if (number === 0 && provider.isSynced) this.setDirty(e, false);
    });
    const onUpdate = (_u: Uint8Array, origin: unknown): void => {
      if (isLocalOrigin(origin) && canWrite(accessOf(this.grant, ref))) this.setDirty(e, true);
    };
    doc.on("update", onUpdate);
    e.offs.push(() => doc.off("update", onUpdate));
    if (awareness && ref.kind === "live") {
      const onChange = (): void => this.refreshPresence();
      awareness.on("change", onChange);
      e.offs.push(() => awareness.off("change", onChange));
    }

    if (this.persist) {
      const p = new DocPersistence(docDbName(this.principal.id, name), doc);
      e.persistence = p;
      void p.loaded(LOAD_TIMEOUT_MS).then(async (ok) => {
        if (e.closed) return;
        if (ok) e.dirty = e.dirty || (await p.unsynced());
        if (e.closed) return;
        e.loaded = true;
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
    if (e.dirty === dirty || e.closed) return;
    e.dirty = dirty;
    e.persistence?.markUnsynced(dirty);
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
        this.closeDoc(e, true);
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
        if (!this.entries.has(name)) this.openDoc(name, ref);
      }
    }
    for (const e of [...this.entries.values()]) {
      const tid = e.ref.tableId;
      if (tid === undefined || want.has(e.name)) continue;
      // A table this device is still adding is not in the registry yet.
      if (this.pendingTable(tid) === "adding") continue;
      this.closeDoc(e, true);
    }
    if (this.shownSpotlight) this.showSpotlight(this.shownSpotlight);
  }

  protected override onRegistryChanged(): void {
    if (!this.started || this.gone) return;
    this.openTableDocs();
    this.refreshStatus();
  }

  // ---------------------------------------------------------------- the server's closes

  /**
   * The server refused an update from this device and closed the document. Keep a recovery copy of what this
   * device has first, then drop the document and its local copy (the refused content would be sent again) and
   * open it fresh from the server.
   */
  private async updateRefused(e: DocEntry): Promise<void> {
    if (e.closed || this.destroyed) return;
    const { name, ref } = e;
    // What this device shows now, before the document is dropped.
    const copy: RecoveryCopy | null = this.started
      ? { savedAt: new Date().toISOString(), backup: toOfflineBackup(this.workshop, GAME_INFO, this.serverNow()) }
      : null;
    this.setDirty(e, false);
    const p = e.persistence;
    e.persistence = null;
    this.closeDoc(e, false);
    if (copy) {
      this.recovery$ = copy;
      if (this.persist) await saveRecoveryCopy(this.principal.id, this.workshopId, copy).catch(() => undefined);
      if (!this.destroyed) this.emitter.emit("recovery", copy);
    }
    if (p) await p.clear();
    if (this.destroyed || this.gone || this.entries.has(name)) return;
    // The workshop keeps showing what it had until the fresh copy has synced and is absorbed.
    this.openDoc(name, ref);
    this.refreshStatus();
  }

  private docDeleted(e: DocEntry): void {
    if (e.closed || this.destroyed) return;
    const tableId = e.ref.tableId;
    if (tableId === undefined) {
      this.lostWorkshop();
      return;
    }
    this.closeDoc(e, true);
    if (this.started) this.absorb(true);
    this.refreshStatus();
    this.emitter.emit("deleted", { tableId });
  }

  /** The workshop was deleted, or this person can no longer open it: stop, and remove this device's copy. */
  private lostWorkshop(): void {
    if (this.gone || this.destroyed) return;
    this.gone = true;
    const names = [...this.entries.values()].map((e) => docDbName(this.principal.id, e.name));
    for (const e of [...this.entries.values()]) this.closeDoc(e, true);
    void deleteWorkshopData(this.principal.id, this.workshopId, names);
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
      this.applyGrant(info.grant);
      const listed = new Set(info.docs.map((d) => d.name));
      for (const d of info.docs) if (!this.entries.has(d.name)) this.openDoc(d.name, d.ref);
      for (const e of [...this.entries.values()]) if (!listed.has(e.name)) this.closeDoc(e, true);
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
    // Without a connection there is no one to agree with: StoreCore's rule decides.
    if (!e || !e.awareness || !e.provider.isSynced || this.hub.socketState !== "connected") return true;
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

  override recoveryCopy(): RecoveryCopy | null {
    return this.recovery$;
  }

  /** The names of the databases this store keeps on the device (for sign-out). */
  databaseNames(): string[] {
    return [...this.entries.values()].map((e) => docDbName(this.principal.id, e.name));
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
