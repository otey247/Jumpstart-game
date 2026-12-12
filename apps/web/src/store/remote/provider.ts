// The hosted store provider: one RemoteStore per workshop per tab, shared by every page that opens the workshop.
// A store whose last page lets go stays open for a few seconds, so moving between the companion, the control room,
// and the people page keeps the documents (and the socket) instead of opening them again.
//
// Opening a store: who is signed in (GET /api/me, or the last known answer when the server can't be reached), then
// the realtime token with the grant and the documents (or the last known grant, offline), then the store itself,
// which resolves `ready` once its documents have synced or loaded from this device.

import type { Grant } from "@gt/model";
import type { StoreLease, StoreProvider } from "../../app/store-factory.ts";
import { RemoteStore } from "../remote-store.ts";
import { StoreError } from "../types.ts";
import { ApiError, serverAway, storeErrorOf } from "./http.ts";
import type { RemoteHub } from "./hub.ts";
import { awarenessTableOf, principalFor, type Me } from "./me.ts";
import type { TokenInfo } from "./token.ts";

/** Who is signed in. `offline`: the server could not be reached and `me` is the last known answer. */
export interface Signed {
  me: Me | null;
  offline: boolean;
}

export interface RemoteStoresOptions {
  /** The tab's shared hub, created on first use. */
  hub: () => RemoteHub;
  /** Who is signed in. Rejects (with a StoreError) when it can't be told. */
  me: () => Promise<Signed>;
  /** The last known grant of this person for a workshop, to open it offline. */
  cachedGrant: (me: Me, workshopId: string) => Grant | null;
  /** A store opened: keep what opening it offline next time needs. */
  opened?: (me: Me, store: RemoteStore) => void;
  /** Nobody is signed in, or the session ended: the page should offer to sign in again. */
  signedOut?: (workshopId: string) => void;
  /** The workshop was deleted, or this person lost access to it, while it was open. */
  gone?: (workshopId: string) => void;
  hrefFor?: (workshopId: string) => string;
  /** How long a store with no page stays open. */
  graceMs?: number;
}

interface Slot {
  readonly workshopId: string;
  store: RemoteStore | null;
  opening: Promise<RemoteStore | null> | null;
  refs: number;
  timer: ReturnType<typeof setTimeout> | null;
  off: (() => void) | null;
}

const GRACE_MS = 5000;

export class RemoteStores implements StoreProvider {
  private readonly slots = new Map<string, Slot>();
  private readonly graceMs: number;

  constructor(private readonly opts: RemoteStoresOptions) {
    this.graceMs = opts.graceMs ?? GRACE_MS;
  }

  async acquire(workshopId: string): Promise<StoreLease | null> {
    let slot = this.slots.get(workshopId);
    if (!slot) {
      slot = { workshopId, store: null, opening: null, refs: 0, timer: null, off: null };
      this.slots.set(workshopId, slot);
    }
    slot.refs += 1;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    const held = slot;
    let store: RemoteStore | null;
    try {
      store = held.store ?? (await (held.opening ??= this.open(held)));
    } catch (err) {
      this.drop(held);
      throw err;
    }
    if (!store) {
      this.drop(held);
      return null;
    }
    let released = false;
    return {
      store,
      release: () => {
        if (released) return;
        released = true;
        this.drop(held);
      },
    };
  }

  /** The stores open in this tab now. */
  openStores(): RemoteStore[] {
    const out: RemoteStore[] = [];
    for (const s of this.slots.values()) if (s.store) out.push(s.store);
    return out;
  }

  /** Close every store now, whoever still holds one (signing out). */
  closeAll(): void {
    for (const s of [...this.slots.values()]) this.close(s);
    this.slots.clear();
  }

  private drop(slot: Slot): void {
    slot.refs = Math.max(0, slot.refs - 1);
    if (slot.refs > 0 || this.slots.get(slot.workshopId) !== slot || slot.opening) return;
    if (!slot.store) {
      this.slots.delete(slot.workshopId);
      return;
    }
    this.linger(slot);
  }

  private linger(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = setTimeout(() => {
      slot.timer = null;
      if (slot.refs === 0 && this.slots.get(slot.workshopId) === slot) {
        this.slots.delete(slot.workshopId);
        this.close(slot);
      }
    }, this.graceMs);
  }

  private close(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.off?.();
    slot.off = null;
    slot.store?.destroy();
    slot.store = null;
  }

  private async open(slot: Slot): Promise<RemoteStore | null> {
    const wid = slot.workshopId;
    try {
      const store = await this.create(wid);
      if (!store) return null;
      if (this.slots.get(wid) !== slot) {
        // Closed while it opened (signed out).
        store.destroy();
        return null;
      }
      slot.store = store;
      slot.off = store.on("deleted", ({ tableId }) => {
        if (tableId !== null) return;
        if (this.slots.get(wid) === slot) this.slots.delete(wid);
        // After the event has reached every listener: close the store, then let the page move on.
        queueMicrotask(() => {
          this.close(slot);
          this.opts.gone?.(wid);
        });
      });
      return store;
    } finally {
      slot.opening = null;
      if (slot.refs === 0 && this.slots.get(wid) === slot) {
        if (slot.store) this.linger(slot);
        else this.slots.delete(wid);
      }
    }
  }

  /**
   * The workshop was deleted, or this person can no longer open it, while no page had it open. What their device
   * still keeps for it that the server never confirmed goes into a recovery copy, which the Workshops page offers
   * (a guest's, the start and join pages); then the device's copy of the workshop goes, as it does when this happens
   * to an open workshop. When the copy can't be kept, everything stays where it is.
   */
  private async keepLost(me: Me, wid: string, persist: boolean): Promise<void> {
    if (!persist) return;
    try {
      const { rescueEnded } = await import("./rescue.ts");
      await rescueEnded(me.presenceId, wid, me.kind === "guest");
    } catch {
      // Tried again the next time the workshop is opened, and leaving asks first.
    }
  }

  private async create(wid: string): Promise<RemoteStore | null> {
    const signed = await this.opts.me();
    const me = signed.me;
    if (!me) {
      this.opts.signedOut?.(wid);
      return null;
    }
    // A guest's session is for one workshop.
    if (me.kind === "guest" && me.workshopId !== wid) return null;
    const hub = this.opts.hub();
    if (hub.sessionEnded && !signed.offline) hub.resume();
    let info: TokenInfo | null = null;
    if (!signed.offline) {
      try {
        info = await hub.tokenSource(wid).get();
      } catch (err) {
        if (!(err instanceof ApiError)) throw storeErrorOf(err);
        if (err.status === 401) {
          this.opts.signedOut?.(wid);
          return null;
        }
        if (err.status === 403 || err.status === 404) {
          await this.keepLost(me, wid, hub.persist);
          return null;
        }
        // No network, or the server is away (restarting, or without its database): open from what this device
        // keeps, as offline. The socket keeps trying, and the grant is fetched again once it connects.
        if (!serverAway(err)) throw storeErrorOf(err);
      }
    }
    const known = info?.grant ?? this.opts.cachedGrant(me, wid);
    if (!known) throw new StoreError("unavailable", "This workshop can't be opened without a connection.");
    const grant: Grant = { ...known, tableIds: [...known.tableIds] };
    const store = new RemoteStore({
      hub,
      workshopId: wid,
      info,
      grant,
      principal: principalFor(me, grant),
      awarenessTableId: awarenessTableOf(me, grant),
      staff: me.kind === "staff",
      ...(this.opts.hrefFor ? { hrefFor: this.opts.hrefFor } : {}),
    });
    try {
      await store.ready;
    } catch (err) {
      store.destroy();
      throw err instanceof StoreError ? err : storeErrorOf(err);
    }
    this.opts.opened?.(me, store);
    return store;
  }
}
