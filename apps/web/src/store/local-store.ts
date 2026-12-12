// LocalStore: an in-memory CompanionStore for development and tests. Not a product mode.
//
// It holds the workshop's documents that its grant can read, plays the server's part for the tables registry
// (applied to the tables document with a non-local origin, as the server's writes arrive), and can be linked
// to another LocalStore by relaying Yjs updates, to act out two devices on one workshop. Linked devices see each
// other in presence() and agree on one device to drive each Spotlight, the way connected devices do.

import * as Y from "yjs";
import {
  docAccess,
  docName,
  initTableDoc,
  mergeDocWrites,
  newId,
  normalizeSuggestion,
  nowIso,
  parseDocName,
  planMerge,
  randomToken,
  readTablesRegistry,
  removeRegistryTable,
  tableDocRefs,
  upsertRegistryTable,
  writeSuggestion,
  type DocRef,
  type DocSource,
  type Grant,
  type OfflineWorkshop,
} from "@gt/model";
import { StoreCore, type RegistryRequest } from "./core.ts";
import type { FrameScheduler } from "./emitter.ts";
import { SERVER_ORIGIN, blankWorkshop, seedDocs } from "./seed.ts";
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
  type SyncStatus,
  type WorkshopSummary,
} from "./types.ts";

export { SERVER_ORIGIN };

/** Workshops beyond the open one, for the switcher: the dev workspace implements it. */
export interface LocalWorkspaceHooks {
  list(): WorkshopSummary[];
  create(init?: NewWorkshopInit): CreatedWorkshop;
  importAsNew(backup: OfflineWorkshop): CreatedWorkshop;
  remove(workshopId: string): { href: string | null };
}

export interface LocalStoreOptions {
  workshopId: string;
  grant: Grant;
  principal: Principal;
  /** Document states to start from, by document name (see seedDocs). Only documents the grant can read are kept. */
  states?: ReadonlyMap<string, Uint8Array>;
  now?: () => number;
  frames?: FrameScheduler;
  /** Delay every registry request by this many milliseconds, to see pending states. */
  registryLatencyMs?: number;
  /** Fail registry requests (for tests of the failure path). */
  failRegistry?: boolean;
  workspace?: LocalWorkspaceHooks;
  /** Where a workshop's Setup view lives. */
  hrefFor?: (workshopId: string) => string;
  /** This device's id: presence and the choice of the device that drives a Spotlight use it. New by default. */
  deviceId?: string;
  /**
   * A stand-in for the server that only relays updates between devices (the dev workspace's copy). It is not a
   * device: it never appears in presence() and never drives a Spotlight.
   */
  relay?: boolean;
}

/** Suggestions one device can send in a minute, as the server allows one session. */
const SUGGESTIONS_PER_MINUTE = 10;
const MINUTE_MS = 60_000;

interface RelayOrigin {
  readonly relayFrom: LocalStore;
}

type DocListener = (name: string, doc: Y.Doc) => void;

export class LocalStore extends StoreCore {
  readonly mode = "local" as const;
  readonly capabilities: StoreCapabilities;
  protected readonly src: DocSource;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly unwatch = new Map<string, () => void>();
  private readonly docListeners = new Set<DocListener>();
  private readonly links = new Set<() => void>();
  private readonly latency: number;
  private readonly workspace: LocalWorkspaceHooks | null;
  private readonly hrefFor: (id: string) => string;
  failRegistry: boolean;
  readonly deviceId: string;
  readonly relay: boolean;
  /** The people list last reported with "presence", so an unchanged list is not reported again. */
  private presenceSeen = "";
  /** When this device sent its recent suggestions (server time), for the per-minute limit. */
  private readonly sentAt: number[] = [];

  constructor(opts: LocalStoreOptions) {
    super(opts, "local");
    this.deviceId = opts.deviceId ?? `d_${randomToken(16)}`;
    this.relay = !!opts.relay;
    this.latency = Math.max(0, opts.registryLatencyMs ?? 0);
    this.failRegistry = !!opts.failRegistry;
    this.workspace = opts.workspace ?? null;
    this.hrefFor = opts.hrefFor ?? ((id) => `/w/${id}/setup`);
    this.capabilities = {
      createWorkshops: !!this.workspace && opts.grant.role === "facilitator",
      deleteWorkshop: opts.grant.role === "facilitator" && !opts.grant.archived,
    };
    this.src = { doc: (ref) => this.docFor(ref), access: (ref) => docAccess(this.grant, ref) };
    for (const [name, state] of opts.states ?? []) {
      const ref = parseDocName(name);
      if (!ref || ref.workshopId !== opts.workshopId || docAccess(opts.grant, ref) === "none") continue;
      Y.applyUpdate(this.ensureDoc(ref), state, SERVER_ORIGIN);
    }
    for (const kind of ["meta", "tables", "live"] as const) this.ensureDoc({ kind, workshopId: this.workshopId });
    this.start();
  }

  /** Act out a connection problem (tests): LocalStore itself is always "local". */
  simulateStatus(status: SyncStatus): void {
    this.setStatus(status);
  }

  /** Act out the workshop being archived or reactivated while it is open (tests). */
  simulateArchived(archived: boolean): void {
    this.grant.archived = archived;
    this.capabilities.deleteWorkshop = this.grant.role === "facilitator" && !archived;
    this.emitter.emit("change", { remote: true });
  }

  /** Act out a recovery copy being kept, or (null) every change in it reaching the workshop (tests). */
  simulateRecovery(copy: RecoveryCopy | null): void {
    this.recovery$ = copy;
    this.emitter.emit("recovery", copy);
  }

  private storageBad = false;

  override storageProblem(): boolean {
    return this.storageBad;
  }

  /** Act out the device failing to keep changes, or keeping them again (tests). */
  simulateStorageProblem(bad: boolean): void {
    this.storageBad = bad;
    this.emitter.emit("storage", bad);
  }

  // ---------------------------------------------------------------- documents

  private ensureDoc(ref: DocRef): Y.Doc {
    const name = docName(ref);
    let doc = this.docs.get(name);
    if (doc) return doc;
    doc = new Y.Doc({ gc: true });
    this.docs.set(name, doc);
    this.unwatch.set(name, this.watchDoc(ref, doc));
    for (const fn of [...this.docListeners]) fn(name, doc);
    return doc;
  }

  private dropDoc(name: string): void {
    const doc = this.docs.get(name);
    if (!doc) return;
    this.unwatch.get(name)?.();
    this.unwatch.delete(name);
    this.docs.delete(name);
    doc.destroy();
  }

  /** The DocSource lookup: a table's documents only while the registry lists the table. */
  private docFor(ref: DocRef): Y.Doc | null {
    if (this.destroyed || docAccess(this.grant, ref) === "none") return null;
    let name: string;
    try {
      name = docName(ref);
    } catch {
      return null;
    }
    if (ref.tableId !== undefined && !this.registryIds().has(ref.tableId)) return null;
    return this.docs.get(name) ?? this.ensureDoc(ref);
  }

  private registryIds(): Set<string> {
    const doc = this.docs.get(docName({ kind: "tables", workshopId: this.workshopId }));
    return new Set(doc ? readTablesRegistry(doc).map((t) => t.id) : []);
  }

  /** Every document this store holds, encoded (for tests and the dev workspace). */
  encodeDocs(): Map<string, Uint8Array> {
    return new Map([...this.docs].map(([name, doc]) => [name, Y.encodeStateAsUpdate(doc)]));
  }

  /** The document names this store holds. */
  docNames(): string[] {
    return [...this.docs.keys()].sort();
  }

  protected override onRegistryChanged(): void {
    // The server deletes a removed table's documents with it.
    const keep = this.registryIds();
    for (const name of [...this.docs.keys()]) {
      const ref = parseDocName(name);
      if (ref?.tableId !== undefined && !keep.has(ref.tableId) && this.pendingTable(ref.tableId) !== "adding")
        this.dropDoc(name);
    }
  }

  // ---------------------------------------------------------------- the server's part

  protected async registryRequest(op: RegistryRequest): Promise<void> {
    if (this.latency) await new Promise((r) => setTimeout(r, this.latency));
    else await Promise.resolve();
    if (this.destroyed) throw new StoreError("unavailable", "The workshop is closed.");
    if (this.failRegistry) throw new StoreError("failed", "That change couldn't be saved. Try again.");
    const registry = this.ensureDoc({ kind: "tables", workshopId: this.workshopId });
    const known = this.registryIds();
    switch (op.kind) {
      case "add":
        for (const ref of tableDocRefs(this.workshopId, op.tableId)) {
          if (docAccess(this.grant, ref) === "none") continue;
          const doc = this.ensureDoc(ref);
          if (ref.kind === "table") initTableDoc(doc, {}, SERVER_ORIGIN);
        }
        upsertRegistryTable(registry, { id: op.tableId, name: op.name, position: op.position }, SERVER_ORIGIN);
        return;
      case "rename":
        if (!known.has(op.tableId)) throw new StoreError("missing", "That table is no longer in the workshop.");
        upsertRegistryTable(registry, { id: op.tableId, name: op.name }, SERVER_ORIGIN);
        return;
      case "move":
        if (!known.has(op.tableId)) throw new StoreError("missing", "That table is no longer in the workshop.");
        upsertRegistryTable(registry, { id: op.tableId, position: op.position }, SERVER_ORIGIN);
        return;
      case "remove":
        if (!known.has(op.tableId)) return;
        if (known.size < 2) throw new StoreError("last-table", "A workshop needs at least one table.");
        removeRegistryTable(registry, op.tableId, SERVER_ORIGIN);
        return;
    }
  }

  async submitSuggestion(tableId: string, kind: SuggestionKind, text: string): Promise<void> {
    const suggestion = normalizeSuggestion({
      id: newId("sg"),
      kind,
      text,
      name: this.principal.name,
      at: nowIso(this.serverNow()),
      status: "new",
    });
    if (!suggestion) throw new StoreError("invalid", "Type the question or idea first.");
    if (!this.registryIds().has(tableId)) throw new StoreError("missing", "That table is no longer in the workshop.");
    const now = this.serverNow();
    while (this.sentAt.length && now - this.sentAt[0]! >= MINUTE_MS) this.sentAt.shift();
    if (this.sentAt.length >= SUGGESTIONS_PER_MINUTE) {
      throw new StoreError("unavailable", "You've sent a lot in the last minute. Wait a minute and try again.");
    }
    const ref: DocRef = { kind: "private", workshopId: this.workshopId, tableId };
    // The server writes suggestions; a participant's device cannot read the table's private document, so
    // a linked device that can stands in for the server.
    const holder = docAccess(this.grant, ref) !== "none" ? this : this.linkedHolder(ref);
    if (!holder) throw new StoreError("unavailable", "Nobody at that table can receive it right now.");
    writeSuggestion(holder.ensureDoc(ref), suggestion, SERVER_ORIGIN);
    this.sentAt.push(now);
  }

  private readonly peers = new Set<LocalStore>();

  private linkedHolder(ref: DocRef): LocalStore | null {
    for (const peer of this.peers) if (docAccess(peer.grant, ref) !== "none") return peer;
    return null;
  }

  // ---------------------------------------------------------------- linking two devices

  /**
   * Relay Yjs updates between this store and another, both ways, for every document both can read (each side
   * only ever receives what its grant may read). Returns the function that unlinks them.
   */
  link(other: LocalStore): () => void {
    if (other === this || other.workshopId !== this.workshopId) throw new Error("Link two stores of one workshop");
    const a = this.relayTo(other);
    const b = other.relayTo(this);
    this.peers.add(other);
    other.peers.add(this);
    for (const name of new Set([...this.docs.keys(), ...other.docs.keys()])) {
      const mine = this.docs.get(name);
      const theirs = other.docs.get(name);
      if (mine) other.receive(name, Y.encodeStateAsUpdate(mine), this);
      if (theirs) this.receive(name, Y.encodeStateAsUpdate(theirs), other);
    }
    const unlink = (): void => {
      if (!this.links.has(unlink)) return;
      a();
      b();
      this.peers.delete(other);
      other.peers.delete(this);
      this.links.delete(unlink);
      other.links.delete(unlink);
      for (const store of new Set([...this.reach(), ...other.reach()])) store.reportPresence();
    };
    this.links.add(unlink);
    other.links.add(unlink);
    for (const store of this.reach()) store.reportPresence();
    return unlink;
  }

  /** The same as link(): relay updates between two devices of one workshop. */
  linkTo(other: LocalStore): () => void {
    return this.link(other);
  }

  private relayTo(peer: LocalStore): () => void {
    const offs = new Map<Y.Doc, () => void>();
    const attach: DocListener = (name, doc) => {
      if (offs.has(doc)) return;
      const onUpdate = (update: Uint8Array, origin: unknown): void => {
        if (isRelayFrom(origin, peer)) return;
        peer.receive(name, update, this);
      };
      doc.on("update", onUpdate);
      offs.set(doc, () => doc.off("update", onUpdate));
    };
    for (const [name, doc] of this.docs) attach(name, doc);
    this.docListeners.add(attach);
    return () => {
      this.docListeners.delete(attach);
      for (const off of offs.values()) off();
      offs.clear();
    };
  }

  // ---------------------------------------------------------------- presence and Spotlight driving

  /** Every store linked with this one, directly or through others (relays included), and this one. */
  private reach(): Set<LocalStore> {
    const seen = new Set<LocalStore>([this]);
    const queue: LocalStore[] = [this];
    for (let i = 0; i < queue.length; i++) {
      for (const peer of queue[i]!.peers) {
        if (seen.has(peer) || peer.destroyed) continue;
        seen.add(peer);
        queue.push(peer);
      }
    }
    return seen;
  }

  /** The devices linked with this one, this one included, in device id order. Relays are not devices. */
  private linkedDevices(): LocalStore[] {
    return [...this.reach()]
      .filter((s) => !s.relay && !s.destroyed)
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  }

  private presenceEntry(): PresenceEntry {
    const p = this.principal;
    // As the server reports it: a guest's table, a staff scribe's only table, or none.
    const tableId = p.tableId ?? (p.role === "scribe" && p.tableIds.length === 1 ? p.tableIds[0]! : null);
    return { id: p.id, name: p.name, role: p.role, tableId, view: this.presenceView };
  }

  /**
   * The people on the devices linked with this one, this device's person included, one entry per person (their
   * own entry from this device). Empty for a store that is not linked to anything: it cannot see the room.
   */
  override presence(): PresenceEntry[] {
    if (this.destroyed || this.relay || this.peers.size === 0) return [];
    const people = new Map<string, PresenceEntry>();
    for (const device of this.linkedDevices()) {
      const id = device.principal.id;
      if (!people.has(id) || device === this) people.set(id, device.presenceEntry());
    }
    return [...people.values()];
  }

  /** Emit "presence" when this device's list of people changed since it last did. */
  private reportPresence(): void {
    if (this.destroyed || this.relay) return;
    const list = this.presence();
    const key = JSON.stringify(list);
    if (key === this.presenceSeen) return;
    this.presenceSeen = key;
    this.emitter.emit("presence", list);
  }

  private reportPresenceAround(): void {
    for (const store of this.reach()) store.reportPresence();
  }

  override setPresenceView(view: string | null): void {
    const before = this.presenceView;
    super.setPresenceView(view);
    if (this.presenceView !== before) this.reportPresenceAround();
  }

  override async setMyTable(tableId: string | null): Promise<void> {
    await super.setMyTable(tableId);
    this.reportPresenceAround();
  }

  /** Shows this table's Spotlight and may write it: StoreCore's rule for a device on its own. */
  private mayDrive(tableId: string): boolean {
    return !this.destroyed && !this.relay && super.drivesSpotlight(tableId);
  }

  /**
   * Of the linked devices that show this table's Spotlight and may write it, the one with the lowest device id
   * drives it. Asked again on every tick, so another device takes over as soon as the driver leaves.
   */
  override drivesSpotlight(tableId: string): boolean {
    if (!this.mayDrive(tableId)) return false;
    return !this.linkedDevices().some((d) => d !== this && d.deviceId < this.deviceId && d.mayDrive(tableId));
  }

  private receive(name: string, update: Uint8Array, from: LocalStore): void {
    if (this.destroyed) return;
    const ref = parseDocName(name);
    if (!ref || ref.workshopId !== this.workshopId || docAccess(this.grant, ref) === "none") return;
    const origin: RelayOrigin = { relayFrom: from };
    Y.applyUpdate(this.ensureDoc(ref), update, origin);
  }

  // ---------------------------------------------------------------- workshops

  async listWorkshops(): Promise<WorkshopSummary[]> {
    if (this.workspace) return this.workspace.list();
    const w = this.workshop;
    return [
      {
        id: w.id,
        client: w.client,
        date: w.date,
        session: w.session,
        notes: w.entries.length,
        updatedAt: w.updatedAt,
        href: this.hrefFor(w.id),
      },
    ];
  }

  async createWorkshop(init?: NewWorkshopInit): Promise<CreatedWorkshop> {
    if (!this.workspace || !this.capabilities.createWorkshops)
      throw new StoreError("unsupported", "New workshops can't be created here.");
    return this.workspace.create(init);
  }

  async importWorkshop(backup: OfflineWorkshop): Promise<CreatedWorkshop> {
    if (!this.workspace || !this.capabilities.createWorkshops)
      throw new StoreError("unsupported", "A backup can't be added as a new workshop here.");
    return this.workspace.importAsNew(backup);
  }

  async mergeBackup(backup: OfflineWorkshop): Promise<MergeResult> {
    if (this.grant.role !== "facilitator" || this.grant.archived)
      throw new StoreError("forbidden", "Only facilitators can merge a backup into the workshop.");
    const plan = planMerge(this.workshop, backup);
    for (const write of mergeDocWrites(this.workshopId, plan, SERVER_ORIGIN)) write.apply(this.ensureDoc(write.ref));
    return { added: plan.entries.length, skipped: plan.skipped, tables: plan.tables.length };
  }

  async deleteWorkshop(): Promise<{ href: string | null }> {
    if (!this.capabilities.deleteWorkshop)
      throw new StoreError("forbidden", "Only facilitators can delete the workshop.");
    if (this.workspace) return this.workspace.remove(this.workshopId);
    this.reset();
    return { href: null };
  }

  /** Clear every document and start again with one blank table, as the server would for a new workshop. */
  reset(): void {
    const fresh = seedDocs(this.workshopId, blankWorkshop(this.workshopId, { now: this.serverNow() }));
    for (const [name, doc] of [...this.docs]) {
      const ref = parseDocName(name);
      if (ref?.tableId !== undefined) {
        this.dropDoc(name);
        continue;
      }
      doc.transact(() => {
        for (const key of doc.share.keys()) {
          const map = doc.getMap(key);
          for (const k of [...map.keys()]) map.delete(k);
        }
      }, SERVER_ORIGIN);
    }
    for (const [name, state] of fresh) {
      const ref = parseDocName(name);
      if (!ref || docAccess(this.grant, ref) === "none") continue;
      Y.applyUpdate(this.ensureDoc(ref), state, SERVER_ORIGIN);
    }
    this.absorb(true);
  }

  override destroy(): void {
    if (this.destroyed) return;
    for (const unlink of [...this.links]) unlink();
    super.destroy();
    for (const name of [...this.docs.keys()]) this.dropDoc(name);
    this.docListeners.clear();
  }
}

function isRelayFrom(origin: unknown, store: LocalStore): boolean {
  return typeof origin === "object" && origin !== null && (origin as Partial<RelayOrigin>).relayFrom === store;
}
