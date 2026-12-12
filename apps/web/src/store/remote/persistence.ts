// What a facilitator's or scribe's device keeps in IndexedDB: one y-indexeddb database per document, named for
// the person and the document, with the list of changes the server has not confirmed (doc-persistence.ts keeps
// them); and the recovery copies of changes the workshop didn't take, with a short list in localStorage of the
// copies not downloaded yet, so a page can offer them after the session that made them has ended. Participants keep
// nothing. Signing out deletes every database of the person who signs out. Nothing here loads the document
// libraries, so the pages that only list or delete what is kept stay small.

import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  GAME_INFO,
  compareEntries,
  fromOfflineBackup,
  isId,
  isRecord,
  isoTime,
  nowIso,
  own,
  type Entry,
  type OfflineTable,
  type OfflineWorkshop,
} from "@gt/model";
import type { RecoveryCopy, RecoveryHeld } from "../types.ts";

export const DB_PREFIX = "gt:v1:";
/** Every database of one person on this device starts with this. */
export const personPrefix = (personId: string): string => `${DB_PREFIX}${personId}:`;
export const docDbName = (personId: string, docName: string): string => `${personPrefix(personId)}${docName}`;
export const recoveryDbName = (personId: string): string => `${personPrefix(personId)}recovery`;

/** Whether this browser offers IndexedDB at all. */
export function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

let askedToPersist = false;

/**
 * Ask the browser, once per page, to keep what this device stores for the workshop when the device runs short of
 * space (it may clear a site's data otherwise). A browser that doesn't offer this, or says no, changes nothing.
 */
export function askToPersist(): void {
  if (askedToPersist) return;
  askedToPersist = true;
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (storage && typeof storage.persist === "function") storage.persist().catch(() => undefined);
  } catch {
    // Not offered here.
  }
}

/** The flag a kept document's database holds while it has changes the server has not confirmed. */
export const UNSYNCED_KEY = "unsynced";
/** The list of those changes, kept beside the flag. */
export const PENDING_KEY = "pending";
/** y-indexeddb's store for values of its own, where the flag and the list live. */
const CUSTOM_STORE = "custom";

/**
 * Tabs of one person share a document's database, so each tab keeps its own flag and list, under the key followed
 * by its own name: a tab whose changes the server confirmed never takes another tab's flag with it, and the
 * document opened later counts what every tab left. A key alone was kept before tabs had their own; it counts the
 * same. Returns which tab a name in the database's own store belongs to ("" for none), or null when it isn't the
 * key's.
 */
export function tabOf(key: string, name: IDBValidKey): string | null {
  if (typeof name !== "string") return null;
  if (name === key) return "";
  return name.startsWith(`${key}:`) ? name.slice(key.length) : null;
}

/** Every name and value in a kept document's own store, read together. */
export function keptValues(db: IDBDatabase): Promise<Array<[IDBValidKey, unknown]>> {
  return new Promise((resolve, reject) => {
    const out: Array<[IDBValidKey, unknown]> = [];
    const req = db.transaction(CUSTOM_STORE, "readonly").objectStore(CUSTOM_STORE).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(out);
        return;
      }
      out.push([cursor.key, cursor.value]);
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

/** Resolves once a transaction is through, and rejects when it failed or was aborted (a full device aborts it). */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB refused"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB refused"));
  });
}

/**
 * Write values into a kept document's own store, and delete others, in one transaction. Resolves once it is through:
 * a device that is full can accept each request and still refuse the transaction.
 */
export function writeMarks(
  db: IDBDatabase,
  puts: ReadonlyArray<[string, string]>,
  dels: readonly string[] = [],
): Promise<void> {
  const tx = db.transaction(CUSTOM_STORE, "readwrite");
  const done = committed(tx);
  const store = tx.objectStore(CUSTOM_STORE);
  for (const [key, value] of puts) store.put(value, key);
  for (const key of dels) store.delete(key);
  return done;
}

/** Delete these tabs' flags and lists from a kept document's own store, each only while its flag is as given. */
export function forgetTabs(db: IDBDatabase, flags: ReadonlyMap<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CUSTOM_STORE, "readwrite");
    const store = tx.objectStore(CUSTOM_STORE);
    for (const [tab, flag] of flags) {
      const get = store.get(`${UNSYNCED_KEY}${tab}`);
      get.onsuccess = () => {
        if (get.result !== flag) return;
        store.delete(`${UNSYNCED_KEY}${tab}`);
        store.delete(`${PENDING_KEY}${tab}`);
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB refused"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB refused"));
  });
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

/** Whether a kept document's database says it holds unconfirmed changes, any tab's. Never creates a database. */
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
        keptValues(db).then(
          (values) => finish(values.some(([name, value]) => tabOf(UNSYNCED_KEY, name) !== null && value != null)),
          () => finish(false),
        );
      } catch {
        finish(false);
      }
    };
  });
}

/**
 * The documents this device keeps for a person that hold changes the server has not confirmed, by workshop: the
 * names of their databases, open or not, in this tab or another. Signing out would delete them.
 */
export async function unsyncedDatabases(personId: string): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  if (!idbAvailable()) return found;
  const prefix = `${personPrefix(personId)}ws:`;
  const names = (await personDatabases(personId)).filter((n) => n.startsWith(prefix)).sort();
  await Promise.all(
    names.map(async (name) => {
      const workshopId = name.slice(prefix.length).split(":")[0] ?? "";
      if (!isId(workshopId) || !(await keptUnsynced(name))) return;
      const list = found.get(workshopId);
      if (list) list.push(name);
      else found.set(workshopId, [name]);
    }),
  );
  return found;
}

/**
 * The workshops this device keeps for a person whose documents hold changes the server has not confirmed, open or
 * not, in this tab or another: what signing out would delete.
 */
export async function unsyncedWorkshops(personId: string): Promise<string[]> {
  return [...(await unsyncedDatabases(personId)).keys()].sort();
}

// ---------------------------------------------------------------- recovery copies

const COPIES = "copies";
/** Copies kept per workshop; older downloaded ones go. A copy not downloaded yet always stays. */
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

const copyKey = (workshopId: string, savedAt: string): string => `${workshopId}|${savedAt}`;

/** The copies kept for a workshop, oldest first, with their keys. A damaged one is left out. */
async function copiesIn(store: IDBObjectStore, workshopId: string): Promise<Array<[string, RecoveryCopy]>> {
  const keys = (await done(store.getAllKeys(range(workshopId)))).map(String).sort();
  const out: Array<[string, RecoveryCopy]> = [];
  for (const key of keys) {
    const copy = copyOf(await done(store.get(key)));
    if (copy) out.push([key, copy]);
  }
  return out;
}

/**
 * Keep the copies of a workshop few: the oldest downloaded ones go. Resolves whether a copy not downloaded yet is
 * still kept (another tab of the same person keeps its own).
 */
async function tidy(store: IDBObjectStore, workshopId: string): Promise<boolean> {
  const copies = await copiesIn(store, workshopId);
  let extra = copies.length - KEEP_COPIES;
  for (const [key, copy] of copies) {
    if (extra <= 0) break;
    if (copy.downloadedAt === null) continue;
    await done(store.delete(key));
    extra--;
  }
  return copies.some(([, c]) => c.downloadedAt === null);
}

/**
 * Keep a recovery copy for a workshop: a copy with the same savedAt is replaced (changes collect in one copy until it
 * is downloaded). Resolves, once the device has it, whether any copy of the workshop is still not downloaded. Rejects
 * when IndexedDB is not available or the device won't keep the copy (it is full, say).
 */
export async function saveRecoveryCopy(personId: string, workshopId: string, copy: RecoveryCopy): Promise<boolean> {
  if (!idbAvailable()) throw new Error("IndexedDB is not available");
  const db = await openRecovery(personId);
  try {
    const tx = db.transaction(COPIES, "readwrite");
    const through = committed(tx);
    // Reported below; a request that fails first must not leave this one unheard.
    through.catch(() => undefined);
    const store = tx.objectStore(COPIES);
    await done(store.put(copy, copyKey(workshopId, copy.savedAt)));
    const waiting = await tidy(store, workshopId);
    await through;
    return waiting;
  } finally {
    db.close();
  }
}

/**
 * Whether the device holds everything `copy` holds for a workshop, read back from its copies (two tabs' copies can
 * have been merged into one under another name since it was kept). What a document held unconfirmed is deleted from
 * the device only after this says its copy is there.
 */
export async function holdsCopy(personId: string, workshopId: string, copy: RecoveryCopy): Promise<boolean> {
  if (!idbAvailable()) return false;
  let db: IDBDatabase;
  try {
    db = await openRecovery(personId);
  } catch {
    return false;
  }
  try {
    const copies = await copiesIn(db.transaction(COPIES, "readonly").objectStore(COPIES), workshopId);
    const notes = new Set<string>();
    const tables = new Set<string>();
    let meta = false;
    for (const [, c] of copies) {
      for (const e of c.backup.workshop.entries) if (c.held.entries.includes(e.id)) notes.add(e.id);
      for (const id of c.held.tables) tables.add(id);
      meta ||= c.held.meta;
    }
    return (
      copy.held.entries.every((id) => notes.has(id)) &&
      copy.held.tables.every((id) => tables.has(id)) &&
      (meta || !copy.held.meta)
    );
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * Remove a recovery copy whose changes have all reached the workshop. Resolves whether any copy of the workshop is
 * still not downloaded.
 */
export async function deleteRecoveryCopy(personId: string, workshopId: string, savedAt: string): Promise<boolean> {
  if (!idbAvailable()) return false;
  const db = await openRecovery(personId);
  try {
    const store = db.transaction(COPIES, "readwrite").objectStore(COPIES);
    await done(store.delete(copyKey(workshopId, savedAt)));
    return await tidy(store, workshopId);
  } finally {
    db.close();
  }
}

/**
 * Copies not downloaded yet, as one: every note, table and detail they hold, each as the newest copy that holds it
 * has it. Two tabs of one person each keep a copy of their own.
 */
export function mergeCopies(parts: readonly RecoveryCopy[], savedAt: string): RecoveryCopy {
  const sorted = [...parts].sort((a, b) => (a.savedAt < b.savedAt ? -1 : a.savedAt > b.savedAt ? 1 : 0));
  const last = sorted[sorted.length - 1];
  if (!last) throw new Error("No copies to merge");
  const entries = new Map<string, Entry>();
  const named = new Map<string, OfflineTable>();
  const changed = new Map<string, OfflineTable>();
  const held = { entries: new Set<string>(), tables: new Set<string>(), meta: false };
  let details = last.backup.workshop;
  for (const c of sorted) {
    const w = c.backup.workshop;
    for (const t of w.tables) {
      named.set(t.id, t);
      if (c.held.tables.includes(t.id)) changed.set(t.id, t);
    }
    for (const e of w.entries) entries.set(e.id, e);
    for (const id of c.held.entries) held.entries.add(id);
    for (const id of c.held.tables) held.tables.add(id);
    if (c.held.meta) {
      held.meta = true;
      details = w;
    }
  }
  const newest = last.backup.workshop;
  return {
    savedAt,
    downloadedAt: null,
    held: { entries: [...held.entries], tables: [...held.tables], meta: held.meta },
    backup: {
      ...last.backup,
      workshop: {
        ...newest,
        client: details.client,
        date: details.date,
        session: details.session,
        challenge: { front: details.challenge.front.map((l) => [...l]) },
        tables: [...named.keys()].map((id) => changed.get(id) ?? named.get(id)!),
        entries: [...entries.values()].sort(compareEntries),
      },
    },
  };
}

/** A name for a new copy: now, and after every copy kept for the workshop. */
function newStamp(copies: ReadonlyArray<[string, RecoveryCopy]>): string {
  let t = Date.now();
  const last = copies.map(([, c]) => Date.parse(c.savedAt)).filter(Number.isFinite);
  if (last.length) t = Math.max(t, Math.max(...last) + 1);
  return new Date(t).toISOString();
}

/**
 * The recovery copy to offer for a workshop: the copies not downloaded yet, as one (two tabs each keep their own),
 * or else the newest downloaded one, or null. Copies merged into one are kept as that one. With `take`, an open page
 * takes the copies over: they are kept as one under a new name that only this page adds to, so a copy another tab
 * adds to later is kept beside it, never written over.
 */
export async function newestRecoveryCopy(
  personId: string,
  workshopId: string,
  opts: { take?: boolean } = {},
): Promise<RecoveryCopy | null> {
  if (!idbAvailable()) return null;
  let db: IDBDatabase;
  try {
    db = await openRecovery(personId);
  } catch {
    return null;
  }
  try {
    const store = db.transaction(COPIES, "readwrite").objectStore(COPIES);
    const copies = await copiesIn(store, workshopId);
    const open = copies.filter(([, c]) => c.downloadedAt === null);
    if (open.length > (opts.take ? 0 : 1)) {
      const one = mergeCopies(
        open.map(([, c]) => c),
        newStamp(copies),
      );
      for (const [key] of open) await done(store.delete(key));
      await done(store.put(one, copyKey(workshopId, one.savedAt)));
      return one;
    }
    return open[0]?.[1] ?? copies[copies.length - 1]?.[1] ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Every recovery copy this device keeps for a person, by workshop, oldest first: what the device itself says, whatever
 * the list of copies not downloaded yet names (two tabs writing that list at once can drop a name from it). Never
 * creates the database, and merges nothing.
 */
export async function recoveryCopies(personId: string): Promise<Map<string, RecoveryCopy[]>> {
  const out = new Map<string, RecoveryCopy[]>();
  if (!idbAvailable()) return out;
  const db = await new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(recoveryDbName(personId));
    } catch {
      resolve(null);
      return;
    }
    // No copy was ever kept: opening would make an empty database.
    req.onupgradeneeded = () => req.transaction?.abort();
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
    req.onsuccess = () => resolve(req.result);
  });
  if (!db) return out;
  try {
    if (!db.objectStoreNames.contains(COPIES)) return out;
    const store = db.transaction(COPIES, "readonly").objectStore(COPIES);
    const keys = (await done(store.getAllKeys())).map(String).sort();
    for (const key of keys) {
      const workshopId = key.split("|")[0] ?? "";
      const copy = isId(workshopId) ? copyOf(await done(store.get(key))) : null;
      if (!copy) continue;
      const list = out.get(workshopId);
      if (list) list.push(copy);
      else out.set(workshopId, [copy]);
    }
  } catch {
    // What could be read is returned.
  } finally {
    db.close();
  }
  return out;
}

/**
 * A kept copy, checked, with its backup normalized as an uploaded one is. A copy kept before copies listed what they
 * hold counts all of its notes as held.
 */
function copyOf(v: unknown): RecoveryCopy | null {
  if (!isRecord(v)) return null;
  const savedAt = isoTime(own(v, "savedAt"));
  const backup = own(v, "backup");
  if (!savedAt || !isRecord(backup)) return null;
  let workshop: OfflineWorkshop;
  try {
    workshop = fromOfflineBackup(backup);
  } catch {
    return null;
  }
  const held = own(v, "held");
  const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((x): x is string => isId(x)) : []);
  const heldOf: RecoveryHeld = isRecord(held)
    ? { entries: ids(own(held, "entries")), tables: ids(own(held, "tables")), meta: own(held, "meta") === true }
    : { entries: workshop.entries.map((e) => e.id), tables: [], meta: false };
  return {
    savedAt,
    downloadedAt: isoTime(own(v, "downloadedAt")) || null,
    held: heldOf,
    backup: {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      game: { name: GAME_INFO.name, version: GAME_INFO.version },
      exportedAt: isoTime(own(backup, "exportedAt")) || nowIso(),
      workshop,
    },
  };
}

// ---------------------------------------------------------------- copies not downloaded yet

/**
 * The copies on this device that are not downloaded yet: whose, for which workshop, and whether that person was a
 * guest (a guest can't sign in again, so the start and join pages offer a guest's copy after the session ended).
 * Ids only: what a copy holds stays in IndexedDB.
 */
export interface KeptCopyRef {
  personId: string;
  workshopId: string;
  guest: boolean;
}

const KEPT_KEY = "gt:recovery:v1";
const MAX_KEPT = 20;

function keptStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The copies not downloaded yet, as this device lists them. */
export function keptCopyRefs(): KeptCopyRef[] {
  let raw: unknown;
  try {
    const text = keptStorage()?.getItem(KEPT_KEY);
    raw = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: KeptCopyRef[] = [];
  for (const r of raw) {
    if (!isRecord(r)) continue;
    const personId = own(r, "personId");
    const workshopId = own(r, "workshopId");
    if (!isId(personId) || !isId(workshopId)) continue;
    out.push({ personId, workshopId, guest: own(r, "guest") === true });
  }
  return out.slice(-MAX_KEPT);
}

function writeKept(list: KeptCopyRef[]): void {
  try {
    const s = keptStorage();
    if (!s) return;
    if (list.length) s.setItem(KEPT_KEY, JSON.stringify(list.slice(-MAX_KEPT)));
    else s.removeItem(KEPT_KEY);
  } catch {
    // Full or blocked storage: the copy itself is still kept, and offered where its person opens the workshop.
  }
}

/** List a copy that is not downloaded yet. */
export function rememberKeptCopy(ref: KeptCopyRef): void {
  const list = keptCopyRefs().filter((r) => r.personId !== ref.personId || r.workshopId !== ref.workshopId);
  writeKept([...list, ref]);
}

/** Take a copy off the list: downloaded, settled, or its person signed out. Without a workshop, all of theirs. */
export function forgetKeptCopy(personId: string, workshopId?: string): void {
  const list = keptCopyRefs();
  const rest = list.filter((r) => r.personId !== personId || (workshopId !== undefined && r.workshopId !== workshopId));
  if (rest.length !== list.length) writeKept(rest);
}

/**
 * Mark a listed copy downloaded, on a page with no store for it. The list keeps naming the workshop while a copy of
 * it is still not downloaded (another tab kept one).
 */
export async function markCopyDownloaded(ref: KeptCopyRef, copy: RecoveryCopy): Promise<void> {
  forgetKeptCopy(ref.personId, ref.workshopId);
  const waiting = await saveRecoveryCopy(ref.personId, ref.workshopId, {
    ...copy,
    downloadedAt: new Date().toISOString(),
  }).catch(() => false);
  if (waiting) rememberKeptCopy(ref);
}
