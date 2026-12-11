// A set of in-memory workshops for development and tests: it plays the server. Each workshop has one full
// copy of its documents; every device store opened on it is linked to that copy, so devices see each other's
// changes exactly as relayed Yjs updates, and see each other in presence(). Not a product mode.

import { newId, normalizeOfflineWorkshop, todayIso, type Grant, type OfflineWorkshop } from "@gt/model";
import type { FrameScheduler } from "./emitter.ts";
import { LocalStore, type LocalWorkspaceHooks } from "./local-store.ts";
import { blankWorkshop, seedDocs, seedStates, type SeedKind, type SeedOptions } from "./seed.ts";
import type { CreatedWorkshop, NewWorkshopInit, Principal, WorkshopSummary } from "./types.ts";

export interface LocalWorkspaceOptions {
  now?: () => number;
  frames?: FrameScheduler;
  /** Where a workshop's Setup view lives. */
  hrefFor?: (workshopId: string) => string;
  /** Delay registry requests, to see pending states. */
  registryLatencyMs?: number;
}

const SERVER_PRINCIPAL: Principal = Object.freeze({
  id: "server",
  name: "",
  role: "facilitator",
  tableIds: [],
  tableId: null,
}) as Principal;

export class LocalWorkspace implements LocalWorkspaceHooks {
  private readonly copies = new Map<string, LocalStore>();
  private readonly devices = new Map<string, Set<LocalStore>>();
  private readonly now: () => number;
  private readonly hrefFor: (id: string) => string;

  constructor(private readonly opts: LocalWorkspaceOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.hrefFor = opts.hrefFor ?? ((id) => `/w/${id}/setup`);
  }

  /** Add a workshop from seeded document states. Returns its id. */
  seed(kind: SeedKind, workshopId: string = newId("ws"), seedOpts: SeedOptions = {}): string {
    this.add(workshopId, seedStates(workshopId, kind, { now: this.now(), ...seedOpts }));
    return workshopId;
  }

  has(workshopId: string): boolean {
    return this.copies.has(workshopId);
  }

  /** The devices open on a workshop. */
  openDevices(workshopId: string): LocalStore[] {
    return [...(this.devices.get(workshopId) ?? [])];
  }

  /** The workshop's full copy (the server's view). */
  copy(workshopId: string): LocalStore | null {
    return this.copies.get(workshopId) ?? null;
  }

  /** A device store for one person, linked to the workshop's copy. */
  open(
    workshopId: string,
    grant: Omit<Grant, "workshopId">,
    principal: Principal,
    device: { deviceId?: string } = {},
  ): LocalStore {
    const copy = this.copies.get(workshopId);
    if (!copy) throw new Error("No such workshop");
    const store = new LocalStore({
      workshopId,
      grant: { ...grant, workshopId },
      principal,
      ...(device.deviceId ? { deviceId: device.deviceId } : {}),
      states: copy.encodeDocs(),
      ...(this.opts.frames ? { frames: this.opts.frames } : {}),
      ...(this.opts.registryLatencyMs ? { registryLatencyMs: this.opts.registryLatencyMs } : {}),
      now: this.now,
      workspace: this,
      hrefFor: this.hrefFor,
    });
    const unlink = store.link(copy);
    const set = this.devices.get(workshopId) ?? new Set<LocalStore>();
    set.add(store);
    this.devices.set(workshopId, set);
    const destroy = store.destroy.bind(store);
    store.destroy = () => {
      unlink();
      set.delete(store);
      destroy();
    };
    return store;
  }

  // ---------------------------------------------------------------- LocalWorkspaceHooks

  list(): WorkshopSummary[] {
    return [...this.copies.values()]
      .map((s) => {
        const w = s.workshop;
        return {
          id: w.id,
          client: w.client,
          date: w.date,
          session: w.session,
          notes: w.entries.length,
          updatedAt: w.updatedAt || w.createdAt,
          href: this.hrefFor(w.id),
        };
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  create(init: NewWorkshopInit = {}): CreatedWorkshop {
    const id = newId("ws");
    const base = blankWorkshop(id, { now: this.now() });
    const offline = normalizeOfflineWorkshop({
      ...base,
      client: init.client ?? "",
      date: init.date ?? todayIso(this.now()),
      session: init.session ?? base.session,
      tables: init.tables?.length
        ? init.tables.map((t) => ({ id: newId("t"), name: t.name, players: [] }))
        : base.tables,
    });
    this.add(id, seedDocs(id, offline));
    return { id, href: this.hrefFor(id) };
  }

  importAsNew(backup: OfflineWorkshop): CreatedWorkshop {
    const id = newId("ws");
    const offline = normalizeOfflineWorkshop({ ...backup, id });
    this.add(id, seedDocs(id, offline));
    return { id, href: this.hrefFor(id) };
  }

  remove(workshopId: string): { href: string | null } {
    for (const device of [...(this.devices.get(workshopId) ?? [])]) device.destroy();
    this.devices.delete(workshopId);
    this.copies.get(workshopId)?.destroy();
    this.copies.delete(workshopId);
    const next = this.list()[0];
    if (next) return { href: next.href };
    const created = this.create();
    return { href: created.href };
  }

  destroy(): void {
    for (const set of this.devices.values()) for (const d of [...set]) d.destroy();
    this.devices.clear();
    for (const s of this.copies.values()) s.destroy();
    this.copies.clear();
  }

  private add(workshopId: string, states: Map<string, Uint8Array>): void {
    this.copies.get(workshopId)?.destroy();
    const copy = new LocalStore({
      workshopId,
      grant: { workshopId, role: "facilitator", tableIds: [], archived: false },
      principal: SERVER_PRINCIPAL,
      states,
      now: this.now,
      hrefFor: this.hrefFor,
      relay: true,
    });
    this.copies.set(workshopId, copy);
  }
}
