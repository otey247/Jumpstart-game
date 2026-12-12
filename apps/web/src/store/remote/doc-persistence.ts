// One document kept on this device: a y-indexeddb database named for the person and the document (persistence.ts
// names and deletes them), with the flag and the list of changes the server has not confirmed. Tabs of one person
// share the database; each tab keeps its own flag and list in it.

import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { randomToken } from "@gt/model";
import { hasPending, noPending, parsePending, pendingText, type Pending } from "./pending.ts";
import { PENDING_KEY, UNSYNCED_KEY, deleteDatabase, forgetTabs, keptValues, tabOf } from "./persistence.ts";

/** What the store says about a kept document whose database another tab deleted. */
export interface KeepingHooks {
  /** Another tab deleted the database: nothing of the document is kept on this device for now. */
  lost?(): void;
  /** Whether a change made here now should keep the document on this device again. */
  keepAgain?(): boolean;
}

/** One document kept on this device. */
export class DocPersistence {
  private p: IndexeddbPersistence;
  private ok = true;
  private stopped = false;
  /**
   * Another tab of the same person deleted the database (the workshop refused that tab's changes, or the document
   * went), which closes it here too: a write to it would throw. Nothing is kept until a change here keeps the
   * document again, as it is then.
   */
  private detached = false;
  private unsyncedNow = false;
  private pendingNow: Pending | null = null;
  /** The name this tab keeps its flag and list under. */
  private readonly tab = `:${randomToken(12)}`;
  /**
   * The flags and lists in the database as the document loaded: the document this tab holds has what other tabs
   * left unconfirmed there. Read with the stored updates, so nothing a tab marks later counts as loaded.
   */
  private readonly seen: Promise<Array<[IDBValidKey, unknown]>>;
  /**
   * The other tabs' flags as this tab saw them. Once the server confirms everything this tab holds, it has their
   * changes too, so their flags and lists go, each unless that tab marked a change since (every change marks anew).
   */
  private readonly others = new Map<string, unknown>();

  constructor(
    readonly name: string,
    private readonly doc: Y.Doc,
    private readonly hooks: KeepingHooks = {},
  ) {
    this.p = this.open();
    this.seen = this.p._db.then(keptValues).then(
      (values) => {
        for (const [name, value] of values) {
          const flag = tabOf(UNSYNCED_KEY, name);
          const tab = flag ?? tabOf(PENDING_KEY, name);
          if (tab === null || tab === this.tab) continue;
          if (flag !== null) this.others.set(tab, value);
          else if (!this.others.has(tab)) this.others.set(tab, undefined);
        }
        return values;
      },
      () => [],
    );
  }

  private open(): IndexeddbPersistence {
    const p = new IndexeddbPersistence(this.name, this.doc);
    p._db.then(
      (db) => db.addEventListener("versionchange", () => this.lost(p)),
      // A browser that refuses IndexedDB (some private modes) rejects here; the document then just isn't kept.
      () => {
        this.ok = false;
      },
    );
    return p;
  }

  private lost(p: IndexeddbPersistence): void {
    if (this.stopped || this.detached || p !== this.p) return;
    this.detached = true;
    this.others.clear();
    // Off the document, so its changes stop going to the closed database.
    p.destroy().catch(() => undefined);
    this.hooks.lost?.();
  }

  /** A change made here after another tab deleted the database: keep the document again, all of it as it is now. */
  private keepAgain(): void {
    if (!this.detached || this.stopped || !this.hooks.keepAgain?.()) return;
    this.detached = false;
    this.p = this.open();
    if (this.unsyncedNow) this.p.set(this.key(UNSYNCED_KEY), randomToken(8)).catch(() => undefined);
    if (this.pendingNow) this.p.set(this.key(PENDING_KEY), pendingText(this.pendingNow)).catch(() => undefined);
  }

  private key(key: string): string {
    return `${key}${this.tab}`;
  }

  /** Resolves true once the stored updates are in the document, false if the database can't open in time. */
  loaded(timeoutMs: number): Promise<boolean> {
    if (this.p.synced) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      const done = (v: boolean): void => {
        clearTimeout(timer);
        resolve(v);
      };
      this.p.whenSynced.then(
        () => done(true),
        () => done(false),
      );
      this.p._db.catch(() => done(false));
    });
  }

  /** Whether the document was left with changes the server had not confirmed, by this tab or another. */
  async unsynced(): Promise<boolean> {
    if (!this.ok) return false;
    const values = await this.seen;
    return values.some(([name, value]) => tabOf(UNSYNCED_KEY, name) !== null && value != null);
  }

  /**
   * Mark that the document holds unconfirmed changes, anew with every change, or (false) that the server confirmed
   * everything it holds. A new mark keeps the list again too: another tab that read an older mark never takes this
   * change for one it confirmed, and forgets neither. Best effort.
   */
  markUnsynced(value: boolean): void {
    this.unsyncedNow = value;
    if (value) this.keepAgain();
    if (!this.ok || this.detached) return;
    if (!value) {
      this.forget().catch(() => undefined);
      return;
    }
    this.p.set(this.key(UNSYNCED_KEY), randomToken(8)).catch(() => undefined);
    const list = this.pendingNow;
    if (list && hasPending(list)) this.p.set(this.key(PENDING_KEY), pendingText(list)).catch(() => undefined);
  }

  private async forget(): Promise<void> {
    const own = this.p.del(this.key(UNSYNCED_KEY));
    await this.seen;
    const theirs = new Map(this.others);
    this.others.clear();
    await own;
    if (theirs.size && !this.detached) await forgetTabs(await this.p._db, theirs);
  }

  /**
   * Every tab's list of unconfirmed changes together, or null when none was kept. A tab that left the flag with no
   * list of what changed counts everything in the document.
   */
  async pending(): Promise<Pending | null> {
    if (!this.ok) return null;
    const flagged = new Set<string>();
    const listed = new Set<string>();
    let union: Pending | null = null;
    for (const [name, value] of await this.seen) {
      const flag = tabOf(UNSYNCED_KEY, name);
      if (flag !== null && value != null) flagged.add(flag);
      const tab = tabOf(PENDING_KEY, name);
      const list = tab === null ? null : parsePending(value);
      if (tab === null || !list) continue;
      listed.add(tab);
      union ??= noPending();
      for (const id of list.entries) union.entries.add(id);
      union.table ||= list.table;
      union.meta ||= list.meta;
      union.all ||= list.all;
    }
    if (!union) return null;
    for (const tab of flagged) if (!listed.has(tab)) union.all = true;
    return union;
  }

  /** Keep this tab's list of unconfirmed changes, or (null) forget it. Best effort. */
  savePending(p: Pending | null): void {
    this.pendingNow = p;
    if (p) this.keepAgain();
    if (!this.ok || this.detached) return;
    const op = p ? this.p.set(this.key(PENDING_KEY), pendingText(p)) : this.p.del(this.key(PENDING_KEY));
    op.catch(() => undefined);
  }

  /** Stop keeping the document; what is stored stays. */
  destroy(): Promise<void> {
    this.stopped = true;
    return this.p.destroy().catch(() => undefined);
  }

  /** Stop keeping the document and delete what is stored. */
  async clear(): Promise<void> {
    await this.destroy();
    await deleteDatabase(this.name);
  }
}
