// Removes copies of an entry left in several documents by concurrent moves (docs/architecture.md, "Realtime").
//
// Moving a note deletes it from one document and writes it into another. Two people moving the same note at once,
// or one marking it confidential while another moves it, leave a copy in each target document. Every device
// already shows one copy (materialize: the confidential copy first, then the lowest table id); this removes the
// others, so a public copy of a note marked confidential does not stay readable, and later edits are not split.
//
// A copy only counts as left over once it has stayed for a grace period (a move in progress writes the new copy
// before the old one is deleted), and not while a device of the workshop is still sending what it changed offline:
// its moves arrive document by document.

import * as Y from "yjs";
import { docName, hasEntry, keptEntryCopy, MAP, removeEntry, type DocRef, type EntryHome } from "@gt/model";
import type { Db } from "../db/pool.ts";
import { listTables } from "../workshops/queries.ts";
import { CostTracker, DOC_COST_BUDGET } from "./cost.ts";

export interface DedupeSettings {
  /** Wait after a change before looking for copies. */
  debounceMs: number;
  /** How long a duplicate must stay before a copy is removed. */
  graceMs: number;
  /** The longest a check waits for the workshop's devices to finish syncing. */
  settleMs: number;
}

export const DEFAULT_DEDUPE_SETTINGS: DedupeSettings = { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 };

export interface DedupeDeps {
  db: Db;
  /** The loaded document with this name, or null. */
  liveDoc(name: string): Y.Doc | null;
  /** Changes a document as the server; false when its table or workshop is gone. */
  write(ref: DocRef, fn: (doc: Y.Doc) => void, context: Record<string, unknown>): Promise<boolean>;
  /** Whether a device of the workshop is still syncing what it changed while away. */
  settling(workshopId: string): boolean;
  warn(obj: object, msg: string): void;
}

/** The transaction context of the server's own deletions, which are not checked again. */
export const DEDUPE_CONTEXT = Object.freeze({ dedupe: true });

export function isDedupeOrigin(origin: unknown): boolean {
  const context = typeof origin === "object" && origin !== null ? (origin as { context?: unknown }).context : null;
  return typeof context === "object" && context !== null && (context as { dedupe?: unknown }).dedupe === true;
}

interface WorkshopCheck {
  /** Entry ids to look at. */
  ids: Set<string>;
  /** Entry id → when it was first seen in more than one document. */
  suspects: Map<string, number>;
  timer: NodeJS.Timeout | null;
  running: boolean;
  /** When the check started waiting for devices to sync, or null. */
  waitingSince: number | null;
  /** Checks in a row that failed (the database was out of reach), and when one was last logged. */
  failures: number;
  loggedAt: number;
}

/** After a failed check, the next waits 1 s, then twice as long each time, up to this. */
export const DEDUPE_MAX_RETRY_MS = 60_000;

interface StoredIds {
  updatedAt: number;
  ids: Set<string>;
}

const homeRef = (workshopId: string, home: EntryHome): DocRef => ({
  kind: home.confidential ? "private" : "table",
  workshopId,
  tableId: home.tableId,
});

export class DuplicateCleaner {
  private readonly checks = new Map<string, WorkshopCheck>();
  /** Entry ids of documents that are not loaded, by document name, as of the row's updated_at. */
  private readonly stored = new Map<string, StoredIds>();
  private stopped = false;

  constructor(
    private readonly deps: DedupeDeps,
    private readonly settings: DedupeSettings = DEFAULT_DEDUPE_SETTINGS,
  ) {}

  /** Entries were added to or replaced in a table or private document of the workshop. */
  note(workshopId: string, ids: Iterable<string>): void {
    if (this.stopped) return;
    let check = this.checks.get(workshopId);
    if (!check) {
      check = {
        ids: new Set(),
        suspects: new Map(),
        timer: null,
        running: false,
        waitingSince: null,
        failures: 0,
        loggedAt: 0,
      };
      this.checks.set(workshopId, check);
    }
    for (const id of ids) check.ids.add(id);
    if (check.ids.size && !check.timer && !check.running) this.schedule(workshopId, check, this.settings.debounceMs);
  }

  /** Forgets a workshop's pending checks and cached rows (it was deleted). */
  forgetWorkshop(workshopId: string): void {
    const check = this.checks.get(workshopId);
    if (check?.timer) clearTimeout(check.timer);
    this.checks.delete(workshopId);
    const prefix = `ws:${workshopId}:`;
    for (const name of this.stored.keys()) if (name.startsWith(prefix)) this.stored.delete(name);
  }

  /** Forgets the cached entry ids of one document. */
  forgetDocument(name: string): void {
    this.stored.delete(name);
  }

  stop(): void {
    this.stopped = true;
    for (const check of this.checks.values()) if (check.timer) clearTimeout(check.timer);
    this.checks.clear();
  }

  /** Whether a check is waiting or running: tests wait for this to settle. */
  get idle(): boolean {
    for (const check of this.checks.values()) if (check.timer || check.running || check.ids.size) return false;
    return true;
  }

  private schedule(workshopId: string, check: WorkshopCheck, delay: number): void {
    if (this.stopped) return;
    check.timer = setTimeout(() => {
      check.timer = null;
      void this.run(workshopId, check);
    }, delay);
    check.timer.unref();
  }

  private async run(workshopId: string, check: WorkshopCheck): Promise<void> {
    if (this.stopped || this.checks.get(workshopId) !== check) return;
    const now = Date.now();
    if (this.deps.settling(workshopId)) {
      check.waitingSince ??= now;
      if (now - check.waitingSince < this.settings.settleMs) {
        this.schedule(workshopId, check, this.settings.debounceMs);
        return;
      }
    }
    check.waitingSince = null;
    check.running = true;
    const ids = check.ids;
    check.ids = new Set();
    try {
      await this.clean(workshopId, check, ids);
      check.failures = 0;
    } catch (err) {
      // Try again later: the copies stay until a check succeeds, and every device already shows one of them. While
      // the database is out of reach, every check fails: wait longer each time, and log the first failure of a run
      // and then one a minute, instead of one every half second for each workshop in use.
      for (const id of ids) check.ids.add(id);
      check.failures += 1;
      if (check.failures === 1 || now - check.loggedAt >= 60_000) {
        check.loggedAt = now;
        this.deps.warn({ err, workshopId, failures: check.failures }, "Could not remove duplicated notes");
      }
    } finally {
      check.running = false;
    }
    if (this.stopped || this.checks.get(workshopId) !== check) return;
    if (check.ids.size) this.schedule(workshopId, check, this.nextDelay(check));
    else if (!check.suspects.size) this.checks.delete(workshopId);
  }

  /** The time until the first suspect's grace ends, or the debounce when there is none; longer after failures. */
  private nextDelay(check: WorkshopCheck): number {
    if (check.failures) return Math.min(DEDUPE_MAX_RETRY_MS, 1_000 * 2 ** (check.failures - 1));
    const now = Date.now();
    let delay = this.settings.debounceMs;
    for (const since of check.suspects.values()) delay = Math.min(delay, since + this.settings.graceMs - now);
    return Math.max(delay, 10);
  }

  private async clean(workshopId: string, check: WorkshopCheck, ids: Set<string>): Promise<void> {
    const tables = await listTables(this.deps.db, workshopId);
    const homes: EntryHome[] = tables.flatMap((t) => [
      { tableId: t.id, confidential: true },
      { tableId: t.id, confidential: false },
    ]);
    const copies = await this.locate(workshopId, homes, ids);
    const now = Date.now();
    for (const id of ids) {
      const found = copies.get(id) ?? [];
      if (found.length < 2) {
        check.suspects.delete(id);
        continue;
      }
      const since = check.suspects.get(id);
      if (since === undefined || now - since < this.settings.graceMs) {
        if (since === undefined) check.suspects.set(id, now);
        check.ids.add(id);
        continue;
      }
      check.suspects.delete(id);
      const kept = keptEntryCopy(found)!;
      const keptName = docName(homeRef(workshopId, kept));
      for (const copy of found) {
        if (copy === kept) continue;
        const ref = homeRef(workshopId, copy);
        await this.deps.write(
          ref,
          (doc) => {
            // The kept copy may have moved on meanwhile; then this copy is no longer a duplicate of it.
            const keptDoc = this.deps.liveDoc(keptName);
            if (keptDoc && !hasEntry(keptDoc, id)) return;
            removeEntry(doc, id);
          },
          DEDUPE_CONTEXT,
        );
        this.stored.delete(docName(ref));
      }
    }
  }

  /** Where each entry id has a copy: in loaded documents, else in stored rows. */
  private async locate(
    workshopId: string,
    homes: readonly EntryHome[],
    ids: ReadonlySet<string>,
  ): Promise<Map<string, EntryHome[]>> {
    const found = new Map<string, EntryHome[]>();
    const add = (id: string, home: EntryHome) => {
      const list = found.get(id);
      if (list) list.push(home);
      else found.set(id, [home]);
    };
    const unloaded: Array<{ name: string; home: EntryHome }> = [];
    for (const home of homes) {
      const name = docName(homeRef(workshopId, home));
      const live = this.deps.liveDoc(name);
      if (live) {
        for (const id of ids) if (hasEntry(live, id)) add(id, home);
      } else {
        unloaded.push({ name, home });
      }
    }
    if (!unloaded.length) return found;
    const { rows } = await this.deps.db.query<{ name: string; updated_at: Date }>(
      "SELECT name, updated_at FROM documents WHERE workshop_id = $1 AND name = ANY($2)",
      [workshopId, unloaded.map((u) => u.name)],
    );
    const updated = new Map(rows.map((r) => [r.name, r.updated_at.getTime()]));
    for (const { name, home } of unloaded) {
      const updatedAt = updated.get(name);
      if (updatedAt === undefined) continue;
      const entryIds = await this.storedIds(name, updatedAt);
      for (const id of ids) if (entryIds.has(id)) add(id, home);
    }
    return found;
  }

  private async storedIds(name: string, updatedAt: number): Promise<Set<string>> {
    const cached = this.stored.get(name);
    if (cached && cached.updatedAt === updatedAt) return cached.ids;
    const { rows } = await this.deps.db.query<{ state: Buffer; updated_at: Date }>(
      "SELECT state, updated_at FROM documents WHERE name = $1",
      [name],
    );
    const ids = new Set<string>();
    const row = rows[0];
    if (row) {
      const doc = new Y.Doc();
      try {
        // A document over the cost budget is not read (nor loaded anywhere): its notes are treated as absent, which
        // keeps every copy elsewhere.
        if (CostTracker.fromState(row.state).cost > DOC_COST_BUDGET) return ids;
        Y.applyUpdate(doc, row.state);
        for (const id of doc.getMap(MAP.entries).keys()) if (hasEntry(doc, id)) ids.add(id);
      } finally {
        doc.destroy();
      }
      this.stored.set(name, { updatedAt: row.updated_at.getTime(), ids });
    }
    return ids;
  }
}
