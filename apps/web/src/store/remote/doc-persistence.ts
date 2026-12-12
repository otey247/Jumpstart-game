// One document kept on this device: a y-indexeddb database named for the person and the document (persistence.ts
// names and deletes them), with the flag and the list of changes the server has not confirmed. Tabs of one person
// share the database; each tab keeps its own flag and list in it.

import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { randomToken } from "@gt/model";
import { hasPending, noPending, parsePending, pendingText, type Pending } from "./pending.ts";
import { PENDING_KEY, UNSYNCED_KEY, deleteDatabase, forgetTabs, keptValues, tabOf, writeMarks } from "./persistence.ts";

/** What the store says about a kept document whose database another tab deleted, or that the device won't keep. */
export interface KeepingHooks {
  /** Another tab deleted the database: nothing of the document is kept on this device for now. */
  lost?(): void;
  /** Whether a change made here now should keep the document on this device again. */
  keepAgain?(): boolean;
  /**
   * Whether the device keeps what this document marks changed: false when a write to its database failed (the device
   * is full, or the browser refuses to store anything), true again once one went through.
   */
  keeping?(ok: boolean): void;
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
  /** The last write of a mark or a list failed: the device isn't keeping this document's changes. */
  private failing = false;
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
        if (this.unsyncedNow) this.wrote(p, false);
      },
    );
    return p;
  }

  /** Whether the device keeps this document's changes, as far as the last write of a mark or a list says. */
  get keeps(): boolean {
    return !this.failing;
  }

  private wrote(p: IndexeddbPersistence, ok: boolean): void {
    // A write to a database this tab closed, or another tab deleted, fails for that reason, not for the device's.
    if (p !== this.p || this.stopped || this.detached || this.failing === !ok) return;
    this.failing = !ok;
    this.hooks.keeping?.(ok);
  }

  /**
   * Write this tab's marks and lists, and delete others, in one transaction of its own. y-indexeddb's own set() and
   * del() resolve as the request succeeds, before the transaction is through, and a full device can fail it only
   * then. The same failure takes the document's updates with it, so this is how the store learns of both.
   */
  private write(puts: ReadonlyArray<[string, string]>, dels: readonly string[] = []): Promise<void> {
    const p = this.p;
    return p._db
      .then((db) => writeMarks(db, puts, dels))
      .then(
        () => this.wrote(p, true),
        () => this.wrote(p, false),
      );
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
    const puts: Array<[string, string]> = [];
    if (this.unsyncedNow) puts.push([this.key(UNSYNCED_KEY), randomToken(8)]);
    if (this.pendingNow) puts.push([this.key(PENDING_KEY), pendingText(this.pendingNow)]);
    if (puts.length) void this.write(puts);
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
   * change for one it confirmed, and forgets neither. A write the device refuses is reported through `keeping`.
   */
  markUnsynced(value: boolean): void {
    this.unsyncedNow = value;
    if (value) this.keepAgain();
    if (this.detached) return;
    if (!this.ok) {
      if (value) this.wrote(this.p, false);
      return;
    }
    if (!value) {
      this.forget().catch(() => undefined);
      return;
    }
    const puts: Array<[string, string]> = [[this.key(UNSYNCED_KEY), randomToken(8)]];
    const list = this.pendingNow;
    if (list && hasPending(list)) puts.push([this.key(PENDING_KEY), pendingText(list)]);
    void this.write(puts);
  }

  private async forget(): Promise<void> {
    const own = this.write([], [this.key(UNSYNCED_KEY)]);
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

  /** Keep this tab's list of unconfirmed changes, or (null) forget it. */
  savePending(p: Pending | null): void {
    this.pendingNow = p;
    if (p) this.keepAgain();
    if (!this.ok || this.detached) return;
    void (p ? this.write([[this.key(PENDING_KEY), pendingText(p)]]) : this.write([], [this.key(PENDING_KEY)]));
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
