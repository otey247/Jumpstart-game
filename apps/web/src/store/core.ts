// What every CompanionStore shares: the reconciler loop, change coalescing, and the tables registry overlay.
// LocalStore and the hosted RemoteStore extend it and supply the documents and the registry requests.
//
// The never-revert contract (packages/model/src/reconcile.ts) is kept here:
//   - touch() calls commitLocal synchronously after the UI mutated `workshop`.
//   - Every document transaction whose origin is not "local" is absorbed synchronously in the observer,
//     patching `workshop` in place and replacing the snapshot together (absorbRemote).
//   - Refused changes are reported first, then absorbed, which puts `workshop` back in step.
//
// The registry overlay: table registry changes go to the server, never to a document. While one is on its
// way, the overlay shows it in `workshop` and in the snapshot identically, so the diff never sends it and an
// absorbed remote change never makes it flicker. The overlay for an operation is dropped once its request
// succeeded and the registry document shows the result (or that table's field changed since), or the request
// failed. Settling is per table and field: the server's answer and its registry write travel separately, so an
// unrelated registry change that arrives between them must not drop the overlay early.

import type * as Y from "yjs";
import {
  LIMITS,
  AWARENESS_VIEW_RE,
  LOCAL_ORIGIN,
  absorbRemote,
  canRead,
  canWrite,
  cleanLine,
  cloneWorkshop,
  commitLocal,
  compareTables,
  decideSuggestion as writeDecision,
  diffWorkshop,
  docAccess,
  fitUseCase,
  idleClock,
  isLocalOrigin,
  materialize,
  newId,
  normalizeBanner,
  normalizeTableName,
  nowIso,
  own,
  readBanner,
  readClock,
  readSuggestions,
  readTablesRegistry,
  writeBanner,
  writeClock,
  type DocRef,
  type DocSource,
  type Grant,
  type RegistryChange,
  type RegistryTable,
  type RoomClock,
  type Suggestion,
  type Table,
  type Workshop,
} from "@gt/model";
import { Emitter, animationFrames, type FrameScheduler } from "./emitter.ts";
import {
  StoreError,
  type CompanionStore,
  type CreatedWorkshop,
  type LiveState,
  type MergeResult,
  type NewWorkshopInit,
  type PresenceEntry,
  type Principal,
  type RecoveryCopy,
  type RegistryPending,
  type StoreCapabilities,
  type StoreEventName,
  type StoreEvents,
  type StoreMode,
  type SuggestionDecisionInput,
  type SuggestionKind,
  type SyncStatus,
  type TouchResult,
  type WorkshopSummary,
} from "./types.ts";
import type { OfflineWorkshop } from "@gt/model";

/** One table registry request, as the REST API takes it. */
export type RegistryRequest =
  | { kind: "add"; tableId: string; name: string; position: number }
  | { kind: "rename"; tableId: string; name: string }
  | { kind: "move"; tableId: string; position: number }
  | { kind: "remove"; tableId: string };

type OverlayField = "add" | "name" | "position" | "removing";

interface PendingTable {
  add?: { name: string; position: number };
  name?: string;
  position?: number;
  removing?: boolean;
  nameVersion: number;
  nameSent: number;
  positionVersion: number;
  positionSent: number;
  renaming: Promise<void> | null;
  moving: Promise<void> | null;
  /** Fields whose request succeeded, with what the registry showed for that table's field at that moment. */
  settled: Map<OverlayField, string>;
}

export interface CoreOptions {
  workshopId: string;
  grant: Grant;
  principal: Principal;
  /** Server time. Defaults to Date.now. */
  now?: () => number;
  /** Where coalesced "change" events run. Defaults to animation frames. */
  frames?: FrameScheduler;
}

/** How long an overlay waits for the registry document to show a finished request before it gives way. */
const SETTLE_TIMEOUT_MS = 8000;

export abstract class StoreCore implements CompanionStore {
  abstract readonly mode: StoreMode;
  abstract readonly capabilities: StoreCapabilities;
  readonly workshopId: string;
  readonly grant: Grant;
  readonly principal: Principal;

  /** The documents this store has open, for the reconciler. */
  protected abstract readonly src: DocSource;

  protected readonly emitter = new Emitter<StoreEvents>();
  protected destroyed = false;
  private readonly frames: FrameScheduler;
  private readonly clock: () => number;
  private live$: Workshop | null = null;
  private snapshot: Workshop | null = null;
  private frame: number | null = null;
  private status$: SyncStatus;
  private readonly pending = new Map<string, PendingTable>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  protected constructor(opts: CoreOptions, initialStatus: SyncStatus) {
    this.workshopId = opts.workshopId;
    this.grant = opts.grant;
    this.principal = opts.principal;
    this.clock = opts.now ?? (() => Date.now());
    this.frames = opts.frames ?? animationFrames;
    this.status$ = initialStatus;
    this.serverNow = this.serverNow.bind(this);
  }

  /** Materialize the workshop. Subclasses call this once their documents are open. */
  protected start(): void {
    const w = materialize(this.src, { workshopId: this.workshopId, updatedAt: nowIso(this.serverNow()) });
    this.live$ = w;
    this.snapshot = cloneWorkshop(w);
  }

  get workshop(): Workshop {
    if (!this.live$) throw new Error("The store has not started");
    return this.live$;
  }

  serverNow(): number {
    return this.clock();
  }

  get status(): SyncStatus {
    return this.status$;
  }

  protected setStatus(s: SyncStatus): void {
    if (s === this.status$) return;
    this.status$ = s;
    this.emitter.emit("status", s);
  }

  on<K extends StoreEventName>(type: K, fn: (detail: StoreEvents[K]) => void): () => void {
    return this.emitter.on(type, fn);
  }

  // ---------------------------------------------------------------- the reconciler loop

  touch(): TouchResult {
    if (this.destroyed || !this.live$ || !this.snapshot) return { rejected: [] };
    this.live$.updatedAt = nowIso(this.serverNow());
    const { result, snapshot, adjusted } = commitLocal(this.src, this.snapshot, this.live$, LOCAL_ORIGIN);
    this.snapshot = snapshot;
    for (const c of result.registry) this.routeRegistryChange(c);
    if (result.rejected.length) {
      this.emitter.emit("rejected", result.rejected);
      this.absorb(true);
    } else if (adjusted) {
      this.scheduleChange();
    }
    return { rejected: result.rejected };
  }

  /**
   * Bring `workshop` in step with the documents, in place, keeping the registry overlay. Schedules a "change"
   * render when the workshop changed, or always when `force` is set.
   */
  protected absorb(force = false): void {
    if (!this.live$ || !this.snapshot || this.destroyed) return;
    const before = this.snapshot;
    const next = absorbRemote(this.src, this.live$, {
      workshopId: this.workshopId,
      updatedAt: nowIso(this.serverNow()),
    });
    this.applyOverlay(this.live$);
    this.applyOverlay(next);
    this.snapshot = next;
    if (force || diffWorkshop(before, next).length) this.scheduleChange();
  }

  /** Watch a document: every transaction from elsewhere is absorbed at once. Returns the unwatch function. */
  protected watchDoc(ref: DocRef, doc: Y.Doc): () => void {
    const onUpdate = (_update: Uint8Array, origin: unknown): void => this.onDocUpdate(ref, origin);
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }

  protected onDocUpdate(ref: DocRef, origin: unknown): void {
    if (this.destroyed || !this.live$) return;
    if (ref.kind === "live") {
      this.emitter.emit("live", this.live);
      if (!isLocalOrigin(origin)) this.scheduleChange();
      return;
    }
    if (!isLocalOrigin(origin)) {
      this.absorb(ref.kind === "private");
      if (ref.kind === "tables") {
        this.onRegistryChanged();
        this.dropSettled();
      }
    }
    if (ref.kind === "private" && ref.tableId) this.emitter.emit("suggestions", { tableId: ref.tableId });
  }

  /** Called after an absorbed change to the tables registry (any origin but local). */
  protected onRegistryChanged(): void {}

  protected scheduleChange(): void {
    if (this.frame !== null || this.destroyed) return;
    this.frame = this.frames.request(() => {
      this.frame = null;
      if (!this.destroyed) this.emitter.emit("change", { remote: true });
    });
  }

  // ---------------------------------------------------------------- the tables registry

  /** Send one registry request. Resolve once the server accepted it. */
  protected abstract registryRequest(op: RegistryRequest): Promise<void>;

  private assertFacilitator(): void {
    if (this.grant.role !== "facilitator" || this.grant.archived)
      throw new StoreError("forbidden", "Only facilitators can change the tables.");
  }

  private pendingFor(tableId: string): PendingTable {
    let p = this.pending.get(tableId);
    if (!p) {
      p = {
        nameVersion: 0,
        nameSent: 0,
        positionVersion: 0,
        positionSent: 0,
        renaming: null,
        moving: null,
        settled: new Map(),
      };
      this.pending.set(tableId, p);
    }
    return p;
  }

  /** Run registry requests for one table one after another, whatever the outcome of the one before. */
  private chain(tableId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(tableId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(tableId, tail);
    void tail.then(() => {
      if (this.chains.get(tableId) === tail) this.chains.delete(tableId);
    });
    return run;
  }

  /** Show the overlay in `workshop` and the snapshot alike, and tell listeners. */
  private overlayChanged(tableId: string): void {
    if (this.live$) this.applyOverlay(this.live$);
    if (this.snapshot) this.applyOverlay(this.snapshot);
    this.registryChanged(tableId);
  }

  /**
   * A registry operation started, settled, or failed: tell "registry" listeners now, and views on the next frame
   * with "change", so a burst of operations (a move renumbers several tables) renders once.
   */
  private registryChanged(tableId: string): void {
    this.emitter.emit("registry", { tableId });
    this.scheduleChange();
  }

  private applyOverlay(w: Workshop): void {
    if (!this.pending.size) return;
    let moved = false;
    for (const [id, p] of this.pending) {
      let t = w.tables.find((x) => x.id === id);
      if (!t && p.add && !p.removing) {
        t = { id, name: p.add.name, position: p.add.position, players: [], useCase: fitUseCase(undefined) };
        w.tables.push(t);
        moved = true;
        if (own(w.spotlights, id) === undefined) setOwn(w.spotlights, id, null);
      }
      if (!t) continue;
      if (p.name !== undefined) t.name = p.name;
      if (p.position !== undefined && t.position !== p.position) {
        t.position = p.position;
        moved = true;
      }
    }
    if (moved) w.tables.sort(compareTables);
  }

  addTable(name?: string): Promise<Table> {
    try {
      this.assertFacilitator();
    } catch (err) {
      return Promise.reject(err);
    }
    const w = this.workshop;
    const id = newId("t");
    const position = w.tables.reduce((max, t) => Math.max(max, t.position + 1), 0);
    const tableName = normalizeTableName(name, w.tables.length);
    const p = this.pendingFor(id);
    p.add = { name: tableName, position };
    this.overlayChanged(id);
    return this.chain(id, () => this.registryRequest({ kind: "add", tableId: id, name: tableName, position })).then(
      () => {
        this.settle(id, "add");
        return this.workshop.tables.find((t) => t.id === id) ?? cloneTableOf(this.workshop, id, tableName, position);
      },
      (err: unknown) => {
        this.fail(id, "add");
        throw asStoreError(err);
      },
    );
  }

  renameTable(tableId: string, name: string): Promise<void> {
    try {
      this.assertFacilitator();
    } catch (err) {
      return Promise.reject(err);
    }
    if (!this.workshop.tables.some((t) => t.id === tableId))
      return Promise.reject(new StoreError("missing", "That table is no longer in the workshop."));
    const p = this.pendingFor(tableId);
    p.name = typeof name === "string" ? name : "";
    p.nameVersion += 1;
    p.settled.delete("name");
    this.overlayChanged(tableId);
    return this.pumpRename(tableId, p);
  }

  private pumpRename(tableId: string, p: PendingTable): Promise<void> {
    if (p.renaming) return p.renaming;
    const run = this.chain(tableId, async () => {
      while (p.nameSent < p.nameVersion) {
        const version = p.nameVersion;
        await this.registryRequest({ kind: "rename", tableId, name: p.name ?? "" });
        p.nameSent = version;
      }
    });
    p.renaming = run.then(
      () => {
        p.renaming = null;
        if (p.nameSent < p.nameVersion) return this.pumpRename(tableId, p);
        this.settle(tableId, "name");
        return undefined;
      },
      (err: unknown) => {
        p.renaming = null;
        p.nameSent = p.nameVersion;
        this.fail(tableId, "name");
        throw asStoreError(err);
      },
    );
    return p.renaming;
  }

  moveTable(tableId: string, position: number): Promise<void> {
    try {
      this.assertFacilitator();
    } catch (err) {
      return Promise.reject(err);
    }
    if (!Number.isFinite(position)) return Promise.reject(new StoreError("invalid", "That position isn't valid."));
    if (!this.workshop.tables.some((t) => t.id === tableId))
      return Promise.reject(new StoreError("missing", "That table is no longer in the workshop."));
    const p = this.pendingFor(tableId);
    p.position = position;
    p.positionVersion += 1;
    p.settled.delete("position");
    this.overlayChanged(tableId);
    return this.pumpMove(tableId, p);
  }

  private pumpMove(tableId: string, p: PendingTable): Promise<void> {
    if (p.moving) return p.moving;
    const run = this.chain(tableId, async () => {
      while (p.positionSent < p.positionVersion) {
        const version = p.positionVersion;
        await this.registryRequest({ kind: "move", tableId, position: p.position ?? 0 });
        p.positionSent = version;
      }
    });
    p.moving = run.then(
      () => {
        p.moving = null;
        if (p.positionSent < p.positionVersion) return this.pumpMove(tableId, p);
        this.settle(tableId, "position");
        return undefined;
      },
      (err: unknown) => {
        p.moving = null;
        p.positionSent = p.positionVersion;
        this.fail(tableId, "position");
        throw asStoreError(err);
      },
    );
    return p.moving;
  }

  removeTable(tableId: string): Promise<void> {
    try {
      this.assertFacilitator();
    } catch (err) {
      return Promise.reject(err);
    }
    const w = this.workshop;
    if (!w.tables.some((t) => t.id === tableId))
      return Promise.reject(new StoreError("missing", "That table is no longer in the workshop."));
    const staying = w.tables.filter((t) => t.id !== tableId && !this.pending.get(t.id)?.removing);
    if (!staying.length) return Promise.reject(new StoreError("last-table", "A workshop needs at least one table."));
    const p = this.pendingFor(tableId);
    p.removing = true;
    this.overlayChanged(tableId);
    return this.chain(tableId, () => this.registryRequest({ kind: "remove", tableId })).then(
      () => this.settle(tableId, "removing"),
      (err: unknown) => {
        this.fail(tableId, "removing");
        throw asStoreError(err);
      },
    );
  }

  pendingTable(tableId: string): RegistryPending | null {
    const p = this.pending.get(tableId);
    if (!p) return null;
    if (p.removing) return "removing";
    if (p.add) return "adding";
    if (p.position !== undefined) return "moving";
    if (p.name !== undefined) return "renaming";
    return null;
  }

  /** The registry as the documents hold it now, or null when it is not open. */
  protected registryTables(): RegistryTable[] | null {
    const ref: DocRef = { kind: "tables", workshopId: this.workshopId };
    const doc = this.src.access(ref) === "none" ? null : this.src.doc(ref);
    return doc ? readTablesRegistry(doc) : null;
  }

  private shows(reg: RegistryTable[] | null, tableId: string, p: PendingTable, field: OverlayField): boolean {
    if (!reg) return false;
    const i = reg.findIndex((t) => t.id === tableId);
    switch (field) {
      case "add":
        return i >= 0;
      case "removing":
        return i < 0;
      case "position":
        // The server takes a position past the end as the end, and the local workspace keeps it as given.
        return (
          i < 0 ||
          reg[i]!.position === p.position ||
          (p.position !== undefined && reg[i]!.position === clampPosition(p.position, reg.length))
        );
      case "name":
        return i < 0 || reg[i]!.name === normalizeTableName(cleanLine(p.name, LIMITS.name), i);
    }
  }

  /**
   * A request succeeded: drop its overlay once the registry shows it, once that table's field changes in the
   * registry (someone else's change landed after it), or when time runs out.
   */
  private settle(tableId: string, field: OverlayField): void {
    if (this.destroyed) return;
    const p = this.pending.get(tableId);
    if (!p) return;
    p.settled.set(field, registryField(this.registryTables(), tableId, field));
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const q = this.pending.get(tableId);
      if (!q || this.destroyed || !q.settled.has(field)) return;
      q.settled.delete(field);
      clearField(q, field);
      this.cleanUp(tableId, q);
      this.absorb();
      this.registryChanged(tableId);
    }, SETTLE_TIMEOUT_MS);
    this.timers.add(timer);
    this.dropSettled();
  }

  private dropSettled(): void {
    if (!this.pending.size) return;
    const reg = this.registryTables();
    const dropped: string[] = [];
    for (const [id, p] of this.pending) {
      for (const [field, seen] of p.settled) {
        if (registryField(reg, id, field) !== seen || this.shows(reg, id, p, field)) {
          p.settled.delete(field);
          clearField(p, field);
          dropped.push(id);
        }
      }
      this.cleanUp(id, p);
    }
    if (!dropped.length) return;
    this.absorb();
    for (const id of new Set(dropped)) this.registryChanged(id);
  }

  /** A request failed: drop its overlay and put `workshop` back in step with the registry. */
  private fail(tableId: string, field: OverlayField): void {
    const p = this.pending.get(tableId);
    if (p) {
      p.settled.delete(field);
      clearField(p, field);
      this.cleanUp(tableId, p);
    }
    this.absorb(true);
    this.registryChanged(tableId);
  }

  private cleanUp(tableId: string, p: PendingTable): void {
    const empty =
      !p.add &&
      p.name === undefined &&
      p.position === undefined &&
      !p.removing &&
      !p.renaming &&
      !p.moving &&
      !p.settled.size;
    if (empty) this.pending.delete(tableId);
  }

  /** A registry change found by the diff means a view changed the tables directly: send it the proper way. */
  private routeRegistryChange(c: RegistryChange): void {
    const report = (): void => {
      this.emitter.emit("rejected", [{ change: c, reason: "read-only" }]);
    };
    switch (c.kind) {
      case "table-rename":
        this.renameTable(c.table, c.name).catch(report);
        break;
      case "table-move":
        this.moveTable(c.table, c.position).catch(report);
        break;
      case "table-remove":
        this.removeTable(c.table).catch(report);
        break;
      case "table-add": {
        // The table is already in `workshop`: keep it there through the overlay while the server adds it.
        if (this.grant.role !== "facilitator" || this.grant.archived) {
          report();
          this.absorb(true);
          break;
        }
        const p = this.pendingFor(c.table.id);
        p.add = { name: c.table.name, position: c.table.position };
        this.overlayChanged(c.table.id);
        this.chain(c.table.id, () =>
          this.registryRequest({ kind: "add", tableId: c.table.id, name: c.table.name, position: c.table.position }),
        ).then(
          () => this.settle(c.table.id, "add"),
          () => {
            this.fail(c.table.id, "add");
            report();
          },
        );
        break;
      }
    }
  }

  // ---------------------------------------------------------------- live document

  private get liveRef(): DocRef {
    return { kind: "live", workshopId: this.workshopId };
  }

  get live(): LiveState {
    const doc = canRead(this.src.access(this.liveRef)) ? this.src.doc(this.liveRef) : null;
    return doc ? { clock: readClock(doc), banner: readBanner(doc) } : { clock: idleClock(), banner: null };
  }

  private writableLive(): Y.Doc | null {
    return canWrite(this.src.access(this.liveRef)) ? this.src.doc(this.liveRef) : null;
  }

  setClock(clock: RoomClock): boolean {
    const doc = this.writableLive();
    if (!doc) return false;
    writeClock(doc, clock, LOCAL_ORIGIN);
    return true;
  }

  setBanner(text: string | null): boolean {
    const doc = this.writableLive();
    if (!doc) return false;
    const banner =
      text === null ? null : normalizeBanner({ text, by: this.principal.name, at: nowIso(this.serverNow()) });
    writeBanner(doc, banner, LOCAL_ORIGIN);
    return true;
  }

  // ---------------------------------------------------------------- suggestions

  protected privateRef(tableId: string): DocRef {
    return { kind: "private", workshopId: this.workshopId, tableId };
  }

  suggestions(tableId: string): Suggestion[] {
    const ref = this.privateRef(tableId);
    if (!canRead(docAccessSafe(this.grant, ref))) return [];
    const doc = this.src.doc(ref);
    return doc ? readSuggestions(doc) : [];
  }

  /** Whether this device may write a document now, as the documents' source says (a hosted session may have ended). */
  protected writable(ref: DocRef): boolean {
    try {
      return canWrite(this.src.access(ref));
    } catch {
      return false;
    }
  }

  decideSuggestion(tableId: string, suggestionId: string, decision: SuggestionDecisionInput): boolean {
    const ref = this.privateRef(tableId);
    if (!this.writable(ref)) return false;
    const doc = this.src.doc(ref);
    if (!doc) return false;
    return writeDecision(
      doc,
      suggestionId,
      {
        status: decision.status,
        entryId: decision.status === "logged" ? decision.entryId : null,
        decidedBy: this.principal.name,
        decidedAt: nowIso(this.serverNow()),
      },
      LOCAL_ORIGIN,
    );
  }

  abstract submitSuggestion(tableId: string, kind: SuggestionKind, text: string): Promise<void>;

  presence(): PresenceEntry[] {
    return [];
  }

  /** What this device has open, for presence. RemoteStore shares it through the live document's awareness. */
  protected presenceView: string | null = null;
  /** The table whose Spotlight this device shows and runs. */
  protected shownSpotlight: string | null = null;

  setPresenceView(view: string | null): void {
    this.presenceView = view !== null && AWARENESS_VIEW_RE.test(view) ? view : null;
  }

  showSpotlight(tableId: string | null): void {
    this.shownSpotlight = tableId;
  }

  /** Checks and applies a participant's table choice locally. RemoteStore tells the server first, then calls this. */
  async setMyTable(tableId: string | null): Promise<void> {
    if (this.principal.role !== "participant") {
      throw new StoreError("forbidden", "Only participants pick their table here.");
    }
    if (tableId !== null && !(this.registryTables() ?? []).some((t) => t.id === tableId)) {
      throw new StoreError("missing", "That table is no longer in the workshop.");
    }
    if (this.principal.tableId === tableId) return;
    this.principal.tableId = tableId;
    this.scheduleChange();
  }

  /** On its own, a device drives every Spotlight it shows and may write. RemoteStore narrows it to one device. */
  drivesSpotlight(tableId: string): boolean {
    if (this.shownSpotlight !== tableId) return false;
    return this.writable({ kind: "spotlight", workshopId: this.workshopId, tableId });
  }

  /** An in-memory store has nothing waiting for a server. RemoteStore answers for its documents. */
  hasUnsyncedChanges(): boolean {
    return false;
  }

  /** An in-memory store keeps nothing on a device. RemoteStore answers for the documents it keeps. */
  storageProblem(): boolean {
    return false;
  }

  /** The recovery copy the notice shows. Only a hosted store keeps them; tests can act one out on LocalStore. */
  protected recovery$: RecoveryCopy | null = null;

  recoveryCopy(): RecoveryCopy | null {
    return this.recovery$;
  }

  recoveryDownloaded(copy: RecoveryCopy): void {
    const kept = this.recovery$;
    if (!kept || kept.savedAt !== copy.savedAt || kept.downloadedAt) return;
    this.recovery$ = { ...kept, downloadedAt: new Date().toISOString() };
    this.onRecoveryDownloaded(this.recovery$);
    this.emitter.emit("recovery", this.recovery$);
  }

  /** Keep the downloaded mark (RemoteStore saves it on the device). */
  protected onRecoveryDownloaded(_copy: RecoveryCopy): void {}

  // ---------------------------------------------------------------- workshops

  abstract listWorkshops(): Promise<WorkshopSummary[]>;
  abstract createWorkshop(init?: NewWorkshopInit): Promise<CreatedWorkshop>;
  abstract importWorkshop(backup: OfflineWorkshop): Promise<CreatedWorkshop>;
  abstract mergeBackup(backup: OfflineWorkshop): Promise<MergeResult>;
  abstract deleteWorkshop(): Promise<{ href: string | null }>;

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.frame !== null) this.frames.cancel(this.frame);
    this.frame = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.pending.clear();
    this.emitter.clear();
  }
}

/** What the registry shows for one field of one table, to tell whether that field changed since a request settled. */
function registryField(reg: RegistryTable[] | null, tableId: string, field: OverlayField): string {
  if (!reg) return "?";
  const t = reg.find((x) => x.id === tableId);
  if (!t) return "-";
  if (field === "name") return `n:${t.name}`;
  if (field === "position") return `p:${t.position}`;
  return "+";
}

/** A position as the server applies it: a whole number from 0 to the last place. */
export function clampPosition(position: number, count: number): number {
  const p = Number.isFinite(position) ? Math.trunc(position) : 0;
  return Math.max(0, Math.min(p, Math.max(0, count - 1)));
}

function clearField(p: PendingTable, field: OverlayField): void {
  if (field === "add") delete p.add;
  else if (field === "name") delete p.name;
  else if (field === "position") delete p.position;
  else p.removing = false;
}

function setOwn<T>(rec: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(rec, key, { value, writable: true, enumerable: true, configurable: true });
}

function cloneTableOf(w: Workshop, id: string, name: string, position: number): Table {
  const t = w.tables.find((x) => x.id === id);
  return t
    ? { ...t, players: [...t.players], useCase: t.useCase.map((l) => [...l]) }
    : { id, name, position, players: [], useCase: fitUseCase(undefined) };
}

function docAccessSafe(grant: Grant, ref: DocRef): ReturnType<typeof docAccess> {
  try {
    return docAccess(grant, ref);
  } catch {
    return "none";
  }
}

export function asStoreError(err: unknown): StoreError {
  if (err instanceof StoreError) return err;
  return new StoreError("failed", "That change couldn't be saved. Try again.");
}
