// What a facilitator's or scribe's device keeps in IndexedDB: one y-indexeddb database per document, named for
// the person and the document, and the recovery copies kept when the server refused a change. Participants keep
// nothing. Signing out deletes every database of the person who signs out.

import { isId } from "@gt/model";
import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import type { RecoveryCopy } from "../types.ts";

export const DB_PREFIX = "gt:v1:";
/** Every database of one person on this device starts with this. */
export const personPrefix = (personId: string): string => `${DB_PREFIX}${personId}:`;
export const docDbName = (personId: string, docName: string): string => `${personPrefix(personId)}${docName}`;
export const recoveryDbName = (personId: string): string => `${personPrefix(personId)}recovery`;

/** Whether this browser offers IndexedDB at all. */
export function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

const UNSYNCED_KEY = "unsynced";
/** y-indexeddb's store for values of its own, where the flag above lives. */
const CUSTOM_STORE = "custom";

/** One document kept on this device. */
export class DocPersistence {
  private readonly p: IndexeddbPersistence;
  private ok = true;

  constructor(
    readonly name: string,
    doc: Y.Doc,
  ) {
    this.p = new IndexeddbPersistence(name, doc);
    // A browser that refuses IndexedDB (some private modes) rejects here; the document then just isn't kept.
    this.p._db.catch(() => {
      this.ok = false;
    });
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

  /** Whether the document was left with changes the server had not confirmed. */
  async unsynced(): Promise<boolean> {
    if (!this.ok) return false;
    try {
      return (await this.p.get(UNSYNCED_KEY)) === 1;
    } catch {
      return false;
    }
  }

  /** Remember (or forget) that the document holds unconfirmed changes. Best effort. */
  markUnsynced(value: boolean): void {
    if (!this.ok) return;
    const op = value ? this.p.set(UNSYNCED_KEY, 1) : this.p.del(UNSYNCED_KEY);
    op.catch(() => undefined);
  }

  /** Stop keeping the document; what is stored stays. */
  destroy(): Promise<void> {
    return this.p.destroy().catch(() => undefined);
  }

  /** Stop keeping the document and delete what is stored. */
  async clear(): Promise<void> {
    await this.destroy();
    await deleteDatabase(this.name);
  }
}

/** Delete one database. Resolves when it is gone, or after a few seconds if another tab keeps it open. */
export function deleteDatabase(name: string, timeoutMs = 5000): Promise<void> {
  if (!idbAvailable()) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = done;
      req.onerror = done;
    } catch {
      done();
    }
  });
}

/** The names of this person's databases: every one the browser lists, plus the ones named here. */
export async function personDatabases(personId: string, known: Iterable<string> = []): Promise<string[]> {
  const prefix = personPrefix(personId);
  const names = new Set<string>([...known].filter((n) => n.startsWith(prefix)));
  names.add(recoveryDbName(personId));
  if (idbAvailable() && typeof indexedDB.databases === "function") {
    try {
      for (const db of await indexedDB.databases()) {
        if (typeof db.name === "string" && db.name.startsWith(prefix)) names.add(db.name);
      }
    } catch {
      // Listing is optional: the known names are still deleted.
    }
  }
  return [...names];
}

/** Delete every database of one person on this device. */
export async function deletePersonData(personId: string, known: Iterable<string> = []): Promise<void> {
  const names = await personDatabases(personId, known);
  await Promise.all(names.map((n) => deleteDatabase(n)));
}

/** Delete the databases of one workshop's documents for one person. */
export async function deleteWorkshopData(personId: string, workshopId: string, known: Iterable<string> = []) {
  const prefix = `${personPrefix(personId)}ws:${workshopId}:`;
  const names = (await personDatabases(personId, known)).filter((n) => n.startsWith(prefix));
  await Promise.all(names.map((n) => deleteDatabase(n)));
}

/** Whether a kept document's database says it holds unconfirmed changes. Never creates a database. */
function keptUnsynced(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name);
    } catch {
      resolve(false);
      return;
    }
    // The database is gone: opening it would make an empty one.
    req.onupgradeneeded = () => req.transaction?.abort();
    req.onerror = () => resolve(false);
    req.onsuccess = () => {
      const db = req.result;
      const finish = (value: boolean): void => {
        db.close();
        resolve(value);
      };
      try {
        if (!db.objectStoreNames.contains(CUSTOM_STORE)) {
          finish(false);
          return;
        }
        const get = db.transaction(CUSTOM_STORE, "readonly").objectStore(CUSTOM_STORE).get(UNSYNCED_KEY);
        get.onsuccess = () => finish(get.result === 1);
        get.onerror = () => finish(false);
      } catch {
        finish(false);
      }
    };
  });
}

/**
 * The workshops this device keeps for a person whose documents hold changes the server has not confirmed, open or
 * not, in this tab or another: what signing out would delete.
 */
export async function unsyncedWorkshops(personId: string): Promise<string[]> {
  if (!idbAvailable()) return [];
  const prefix = `${personPrefix(personId)}ws:`;
  const found = new Set<string>();
  const names = (await personDatabases(personId)).filter((n) => n.startsWith(prefix));
  await Promise.all(
    names.map(async (name) => {
      const workshopId = name.slice(prefix.length).split(":")[0] ?? "";
      if (isId(workshopId) && (await keptUnsynced(name))) found.add(workshopId);
    }),
  );
  return [...found].sort();
}

// ---------------------------------------------------------------- recovery copies

const COPIES = "copies";
/** Copies kept per workshop; older ones go. */
const KEEP_COPIES = 5;

function openRecovery(personId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(recoveryDbName(personId), 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(COPIES)) req.result.createObjectStore(COPIES);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB refused"));
    req.onblocked = () => reject(new Error("IndexedDB blocked"));
  });
}

const range = (workshopId: string): IDBKeyRange => IDBKeyRange.bound(`${workshopId}|`, `${workshopId}|￿`);

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

/** Keep a recovery copy for a workshop. Rejects when IndexedDB is not available. */
export async function saveRecoveryCopy(personId: string, workshopId: string, copy: RecoveryCopy): Promise<void> {
  if (!idbAvailable()) throw new Error("IndexedDB is not available");
  const db = await openRecovery(personId);
  try {
    const tx = db.transaction(COPIES, "readwrite");
    const store = tx.objectStore(COPIES);
    await done(store.put(copy, `${workshopId}|${copy.savedAt}`));
    const keys = (await done(store.getAllKeys(range(workshopId)))).map(String).sort();
    for (const key of keys.slice(0, Math.max(0, keys.length - KEEP_COPIES))) await done(store.delete(key));
  } finally {
    db.close();
  }
}

/** The newest recovery copy for a workshop, or null. */
export async function newestRecoveryCopy(personId: string, workshopId: string): Promise<RecoveryCopy | null> {
  if (!idbAvailable()) return null;
  let db: IDBDatabase;
  try {
    db = await openRecovery(personId);
  } catch {
    return null;
  }
  try {
    const store = db.transaction(COPIES, "readonly").objectStore(COPIES);
    const keys = (await done(store.getAllKeys(range(workshopId)))).map(String).sort();
    const last = keys[keys.length - 1];
    if (!last) return null;
    const value: unknown = await done(store.get(last));
    return isCopy(value) ? value : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function isCopy(v: unknown): v is RecoveryCopy {
  if (typeof v !== "object" || v === null) return false;
  const c = v as { savedAt?: unknown; backup?: unknown };
  return typeof c.savedAt === "string" && typeof c.backup === "object" && c.backup !== null;
}
