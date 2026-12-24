// Finishes moves and deletes that span two documents, and removes the copies concurrent moves leave behind
// (docs/architecture.md, "Moves and deletes").
//
// A device that moves a note writes it whole into its new document and leaves the old copy where it is; one that
// deletes a note says so with a mark (@gt/model, moves.ts). This is the server's part, in two passes over the
// workshop's table and private documents:
//
// 1. The copy that is the note takes what only its other copies hold, the copies a delete mark takes with it are
//    deleted, and the documents the notes now live in are stored.
// 2. Every other copy of a note that is stored is deleted and leaves a tombstone, the late fields the first pass
//    dealt with are cleared, and each document's markers are kept within their bounds.
//
// Every step is one stored write to one document. A restart between two steps leaves a state every reader already
// shows as one note, and the next pass over the workshop goes on from it. The second pass plans again inside each
// write, with every document in hand, so nothing changes between its plan and its steps.
//
// Several people may move one note at the same time: their copies are linked through the ones they moved, and this
// makes them one note at once. A device on an earlier build, two people who each put a deleted note back, or a move
// one half of which never arrived can leave copies that nothing links. Every device already shows one of them
// (entryCopies, the first); this removes the others, so a public copy of a note marked confidential does not stay
// readable, and later edits are not split. Such a copy only counts as left over once it has stayed for a grace
// period, and not while a device of the workshop is still sending what it changed offline: its moves arrive document
// by document.
//
// Whoever cannot open a document that a copy of a note left for sees nothing of the note, wherever its other copies
// are: it may have been marked confidential. Once the note is known to be public, because that move gave way to
// another one or nothing came of it within `staleMs`, the mark or tombstone that says so is marked over, or dropped.

import * as Y from "yjs";
import {
  MAP,
  MARKER_LIMITS,
  deleteEntry,
  docName,
  duplicateEdits,
  entryCopies,
  entryItem,
  hasEntry,
  isId,
  isMarkerKey,
  leavingFor,
  markersToDrop,
  normalizeDeleteMark,
  normalizeLeaveMark,
  normalizeTombstone,
  parseMarkerKey,
  planCopySteps,
  planSourceSteps,
  readLife,
  readMoveLink,
  removeEntry,
  sameItem,
  staleLeaveMarks,
  type DocRef,
  type EntryDocs,
  type EntryHome,
  type EntryOrigin,
  type ItemRef,
  type SettleStep,
  writeDuplicateEdits,
} from "@gt/model";
import type { Db } from "../db/pool.ts";
import { DocumentFull, DocumentTooLarge, WorkshopFull } from "../http/errors.ts";
import { listTables } from "../workshops/queries.ts";
import { CostTracker, DOC_COST_BUDGET, SERVER_WRITE_RESERVE } from "./cost.ts";

export interface DedupeSettings {
  /** Wait after a change before looking at the notes it touched. */
  debounceMs: number;
  /** How long an unlinked duplicate must stay before a copy is removed. */
  graceMs: number;
  /** The longest an unlinked duplicate waits for the workshop's devices to finish syncing. */
  settleMs: number;
  /** How long a leave mark nothing came of stays before it is dropped. Default DEDUPE_STALE_MS. */
  staleMs?: number;
}

export const DEFAULT_DEDUPE_SETTINGS: DedupeSettings = { debounceMs: 500, graceMs: 2_000, settleMs: 10_000 };

/**
 * A move writes to two documents, and a device that comes back online sends them one after the other, under load
 * seconds apart. A leave mark only counts as left behind once the other write is this late.
 */
export const DEDUPE_STALE_MS = 60_000;

export interface DedupeWrite {
  /** Passed to the realtime server's hooks with the server's own connection. */
  context: Record<string, unknown>;
  /** Cost units the write needs left in its document and under its workshop's bounds. */
  needs?: number;
}

export interface DedupeDeps {
  db: Db;
  /** The loaded document with this name, or null. */
  liveDoc(name: string): Y.Doc | null;
  /**
   * A copy of a document as it is stored, for a document that is not loaded; null when its table or workshop is
   * gone. Throws DocumentTooLarge for a stored document over its cost budget.
   */
  snapshot(ref: DocRef): Promise<Y.Doc | null>;
  /** Changes a document as the server and stores it; false when its table or workshop is gone. */
  write(ref: DocRef, fn: (doc: Y.Doc) => void, options: DedupeWrite): Promise<boolean>;
  /** Stores a loaded document now; true when it is stored, or was not loaded. */
  store(ref: DocRef): Promise<boolean>;
  /** Whether a device of the workshop is still syncing what it changed while away. */
  settling(workshopId: string): boolean;
  warn(obj: object, msg: string): void;
}

/** The transaction context of the server's own steps, which are not looked at again. */
export const DEDUPE_CONTEXT = Object.freeze({ dedupe: true });

export function isDedupeOrigin(origin: unknown): boolean {
  const context = typeof origin === "object" && origin !== null ? (origin as { context?: unknown }).context : null;
  return typeof context === "object" && context !== null && (context as { dedupe?: unknown }).dedupe === true;
}

interface WorkshopCheck {
  /** Entry ids to look at. */
  ids: Set<string>;
  /** Entry id → when it was first seen as an unlinked duplicate. */
  suspects: Map<string, number>;
  /** Entry id → passes in a row that left something to do for it. */
  rounds: Map<string, number>;
  /** Entry ids whose pass was refused for lack of room: tried again with the workshop's next change. */
  blocked: Set<string>;
  /** Entry id → when a leave mark of it was first seen with nothing come of it. */
  stale: Map<string, number>;
  timer: NodeJS.Timeout | null;
  /** When the timer fires. */
  dueAt: number;
  running: boolean;
  /** When the check started waiting for devices to sync, or null. */
  waitingSince: number | null;
  /** Checks in a row that failed (the database was out of reach), and when one was last logged. */
  failures: number;
  loggedAt: number;
}

/** After a failed check, the next waits 1 s, then twice as long each time, up to this. */
export const DEDUPE_MAX_RETRY_MS = 60_000;

/**
 * The most passes in a row over one note that each leave something to do. A move takes two; more than this means
 * documents that never settle (hostile markers), and the note is left as every reader already shows it.
 */
export const DEDUPE_MAX_ROUNDS = 8;

/** What a document holds that a pass may have to deal with. */
interface DocFacts {
  confidential: boolean;
  /** The notes it holds, with which life of the note each is. */
  ids: Map<string, number>;
  /** The notes it holds a delete mark for, with the highest life that was deleted. */
  deleted: Map<string, number>;
  /** The notes it holds a late field for. */
  late: Set<string>;
  /** The notes that are leaving it. */
  leaving: Set<string>;
  /** The notes a copy of which went from it to a confidential document: ones that still count, and ones that are over. */
  hidden: Set<string>;
  over: Set<string>;
  /** Whether it holds markers to drop. */
  drop: boolean;
}

interface StoredFacts extends DocFacts {
  updatedAt: number;
}

function factsOf(doc: Y.Doc, confidential: boolean, now: number): DocFacts {
  const facts: DocFacts = {
    ids: new Map(),
    deleted: new Map(),
    late: new Set(),
    leaving: new Set(),
    hidden: new Set(),
    over: new Set(),
    drop: false,
    confidential,
  };
  const raise = (m: Map<string, number>, id: string, life: number): void =>
    void m.set(id, Math.max(m.get(id) ?? 0, life));
  for (const [key, raw] of doc.getMap(MAP.entries).entries()) {
    if (!isMarkerKey(key)) {
      if (hasEntry(doc, key)) facts.ids.set(key, readLife(doc, key));
      continue;
    }
    const parsed = parseMarkerKey(key);
    if (!parsed) continue;
    const { id } = parsed;
    if (parsed.kind === "late") {
      facts.late.add(id);
    } else if (parsed.kind === "deleted") {
      raise(facts.deleted, id, normalizeDeleteMark(raw)?.life ?? 0);
    } else if (parsed.kind === "leaving") {
      if (sameItem(entryItem(doc, id), parsed.item)) facts.leaving.add(id);
      else if (parsed.to.confidential) (normalizeLeaveMark(raw)?.over ? facts.over : facts.hidden).add(id);
    } else {
      for (const to of normalizeTombstone(raw)?.to ?? []) {
        if (to.confidential) (to.over ? facts.over : facts.hidden).add(id);
      }
    }
  }
  facts.drop = markersToDrop(doc, MARKER_LIMITS.perDocument, now).length > 0;
  return facts;
}

const homeRef = (workshopId: string, home: EntryHome): DocRef => ({
  kind: home.confidential ? "private" : "table",
  workshopId,
  tableId: home.tableId,
});

const sameHome = (a: EntryHome, b: EntryHome): boolean => a.tableId === b.tableId && a.confidential === b.confidential;

/** A note that was moved into a table's documents, a copy in another table's documents it was moved out of, and the move. */
export interface MovedIn {
  id: string;
  from: EntryOrigin;
  move: ItemRef;
}

/** The most old copies of a removed table's notes that are looked for: more than a table's documents hold. */
const MAX_MOVED_IN = 5_000;

/**
 * The notes one of a table's documents holds that were moved there from another table. A note moved within the
 * table (marked confidential, or no longer) is not listed: both its copies are the table's.
 */
export function movedInto(doc: Y.Doc, tableId: string): MovedIn[] {
  const out: MovedIn[] = [];
  for (const key of doc.getMap(MAP.entries).keys()) {
    if (out.length >= MAX_MOVED_IN) break;
    const link = isId(key) ? readMoveLink(doc, key) : null;
    if (!link) continue;
    for (const { tableId: from, confidential, item } of [link, ...link.also]) {
      if (from !== tableId) out.push({ id: key, from: { tableId: from, confidential, item }, move: link.move });
    }
  }
  return out;
}

/** A document the pass read is no longer what is stored: plan again from what is. */
class StaleView extends Error {}

/**
 * A workshop's table and private documents for one pass: the loaded ones as they are, the others as they are
 * stored. A document that was loaded since its copy was read may have changed, so its copy is read again before it
 * is used (`refresh`); `doc` throws StaleView for one that was not.
 */
class WorkshopView implements EntryDocs {
  homes: EntryHome[] = [];
  private readonly copies = new Map<string, Y.Doc>();
  /** Documents loaded at some time since their copy was read. */
  private readonly touched = new Set<string>();

  constructor(
    private readonly deps: DedupeDeps,
    readonly workshopId: string,
  ) {}

  nameOf(home: EntryHome): string {
    return docName(homeRef(this.workshopId, home));
  }

  async open(homes: readonly EntryHome[]): Promise<void> {
    for (const home of homes) {
      const name = this.nameOf(home);
      if (this.deps.liveDoc(name)) {
        this.touched.add(name);
        this.homes.push(home);
        continue;
      }
      const copy = await this.deps.snapshot(homeRef(this.workshopId, home));
      // The table went meanwhile: its notes went with it.
      if (!copy) continue;
      this.copies.set(name, copy);
      this.homes.push(home);
    }
  }

  /** A document of the workshop was loaded. */
  loaded(name: string): void {
    this.touched.add(name);
  }

  /** Read again the stored copy of each document that was loaded and no longer is. */
  async refresh(): Promise<void> {
    for (const home of [...this.homes]) {
      const name = this.nameOf(home);
      if (!this.touched.has(name) || this.deps.liveDoc(name)) continue;
      this.copies.get(name)?.destroy();
      this.copies.delete(name);
      this.touched.delete(name);
      const copy = await this.deps.snapshot(homeRef(this.workshopId, home));
      if (!copy) {
        this.homes = this.homes.filter((h) => !sameHome(h, home));
        continue;
      }
      this.copies.set(name, copy);
    }
  }

  doc(home: EntryHome): Y.Doc | null {
    // A table that is gone, or was never there: no document.
    if (!this.homes.some((h) => sameHome(h, home))) return null;
    const name = this.nameOf(home);
    const live = this.deps.liveDoc(name);
    if (live) {
      this.touched.add(name);
      return live;
    }
    const copy = this.copies.get(name);
    if (!copy || this.touched.has(name)) throw new StaleView();
    return copy;
  }

  close(): void {
    for (const copy of this.copies.values()) copy.destroy();
    this.copies.clear();
  }
}

export class DuplicateCleaner {
  private readonly checks = new Map<string, WorkshopCheck>();
  /** What documents that are not loaded hold, by document name, as of the row's updated_at. */
  private readonly stored = new Map<string, StoredFacts>();
  /** The passes that are running, by workshop. */
  private readonly views = new Map<string, WorkshopView>();
  private stopped = false;

  constructor(
    private readonly deps: DedupeDeps,
    private readonly settings: DedupeSettings = DEFAULT_DEDUPE_SETTINGS,
  ) {}

  /** Notes, or markers about them, were written to a table or private document of the workshop. */
  note(workshopId: string, ids: Iterable<string>): void {
    if (this.stopped) return;
    let check = this.checks.get(workshopId);
    if (!check) {
      check = {
        ids: new Set(),
        suspects: new Map(),
        rounds: new Map(),
        blocked: new Set(),
        stale: new Map(),
        timer: null,
        dueAt: 0,
        running: false,
        waitingSince: null,
        failures: 0,
        loggedAt: 0,
      };
      this.checks.set(workshopId, check);
    }
    for (const id of ids) {
      check.ids.add(id);
      // Someone changed it: whatever kept it from settling may be gone.
      check.rounds.delete(id);
    }
    // A change may have made the room a refused pass needed.
    for (const id of check.blocked) check.ids.add(id);
    check.blocked.clear();
    if (!check.ids.size || check.running) return;
    // A timer that waits out a leave mark's time is too far off for a change.
    if (check.timer && check.dueAt - Date.now() > this.settings.debounceMs) {
      clearTimeout(check.timer);
      check.timer = null;
    }
    if (!check.timer) this.schedule(workshopId, check, this.settings.debounceMs);
  }

  /** A document was loaded: a pass over its workshop reads it from now on, not its stored copy. */
  loaded(workshopId: string, name: string): void {
    this.views.get(workshopId)?.loaded(name);
  }

  /** Forgets a workshop's pending checks and cached rows (it was deleted). */
  forgetWorkshop(workshopId: string): void {
    const check = this.checks.get(workshopId);
    if (check?.timer) clearTimeout(check.timer);
    this.checks.delete(workshopId);
    const prefix = `ws:${workshopId}:`;
    for (const name of this.stored.keys()) if (name.startsWith(prefix)) this.stored.delete(name);
  }

  /**
   * A table was removed, and these notes had been moved into it: each went with the table. The copy a note was moved
   * out of goes too, where the server had not taken it away yet, with a delete mark, so the note does not come back
   * in the table it was moved from once its leave mark has waited out its time. The next pass deletes whatever else
   * that mark takes with it.
   *
   * Only a copy whose own document says it left for the removed table goes: a link alone, which whoever could write
   * that table could make up, deletes nothing. A copy that someone else moved to another table at the same time stays
   * for that move to finish.
   */
  async tableRemoved(workshopId: string, moved: readonly MovedIn[]): Promise<void> {
    for (const { id, from, move } of moved) {
      if (this.stopped) return;
      const ref = homeRef(workshopId, from);
      this.stored.delete(docName(ref));
      try {
        await this.deps.write(
          ref,
          (doc) => {
            if (!sameItem(entryItem(doc, id), from.item)) return;
            const leaving = leavingFor(doc, id, from.item);
            const mark = leaving.find((l) => sameItem(l.move, move));
            if (!mark) return;
            if (leaving.length === 1) deleteEntry(doc, id);
            else doc.getMap(MAP.entries).delete(mark.key);
          },
          { context: {} },
        );
      } catch (err) {
        this.deps.warn({ err, workshopId }, "Could not delete the old copy of a note moved to a removed table");
      }
    }
  }

  /** Forgets what one document was read to hold. */
  forgetDocument(name: string): void {
    this.stored.delete(name);
  }

  stop(): void {
    this.stopped = true;
    for (const check of this.checks.values()) if (check.timer) clearTimeout(check.timer);
    this.checks.clear();
  }

  /**
   * Whether a check is waiting or running: tests wait for this to settle. A leave mark that waits out its time is
   * not counted.
   */
  get idle(): boolean {
    for (const check of this.checks.values()) if (check.running || check.ids.size) return false;
    return true;
  }

  private get staleMs(): number {
    return this.settings.staleMs ?? DEDUPE_STALE_MS;
  }

  private schedule(workshopId: string, check: WorkshopCheck, delay: number): void {
    if (this.stopped) return;
    check.dueAt = Date.now() + delay;
    check.timer = setTimeout(() => {
      check.timer = null;
      void this.run(workshopId, check);
    }, delay);
    check.timer.unref();
  }

  private async run(workshopId: string, check: WorkshopCheck): Promise<void> {
    if (this.stopped || this.checks.get(workshopId) !== check) return;
    const now = Date.now();
    // Leave marks that have waited out their time are looked at again.
    for (const [id, since] of check.stale) if (now - since >= this.staleMs) check.ids.add(id);
    if (!check.ids.size) {
      this.next(workshopId, check);
      return;
    }
    check.running = true;
    const ids = check.ids;
    check.ids = new Set();
    try {
      await this.clean(workshopId, check, ids);
      check.failures = 0;
    } catch (err) {
      if (err instanceof DocumentFull || err instanceof WorkshopFull || err instanceof DocumentTooLarge) {
        // No room for the server's own steps, or a document it cannot open. Every reader shows each note once all
        // the same; the pass is tried again with the workshop's next change.
        for (const id of ids) check.blocked.add(id);
        if (now - check.loggedAt >= 60_000) {
          check.loggedAt = now;
          this.deps.warn({ workshopId, reason: err.code }, "Could not finish moving notes: the workshop is full");
        }
      } else {
        // Try again later: the copies stay until a check succeeds, and every device already shows one of them.
        // While the database is out of reach, every check fails: wait longer each time, and log the first failure
        // of a run and then one a minute, instead of one every half second for each workshop in use.
        for (const id of ids) check.ids.add(id);
        check.failures += 1;
        if (check.failures === 1 || now - check.loggedAt >= 60_000) {
          check.loggedAt = now;
          this.deps.warn({ err, workshopId, failures: check.failures }, "Could not finish moving notes");
        }
      }
    } finally {
      check.running = false;
    }
    if (this.stopped || this.checks.get(workshopId) !== check) return;
    this.next(workshopId, check);
  }

  /** Schedule the next check, or forget the workshop when nothing is left to look at. */
  private next(workshopId: string, check: WorkshopCheck): void {
    if (check.timer) return;
    if (check.ids.size) {
      this.schedule(workshopId, check, this.nextDelay(check));
    } else if (check.stale.size) {
      const due = Math.min(...check.stale.values()) + this.staleMs;
      this.schedule(workshopId, check, Math.max(due - Date.now(), this.settings.debounceMs));
    } else if (!check.suspects.size && !check.blocked.size) {
      this.checks.delete(workshopId);
    }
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
    const now = Date.now();
    const facts = await this.facts(workshopId, homes, now);
    const some = (of: (f: DocFacts) => { has(id: string): boolean }, id: string): boolean =>
      facts.some((f) => of(f).has(id));
    // Most notes are in one document with nothing said about them: there is nothing to do, and nothing to load.
    const work: string[] = [];
    for (const id of ids) {
      const copies = facts.filter((f) => f.ids.has(id));
      const deleted = Math.max(-1, ...facts.map((f) => f.deleted.get(id) ?? -1));
      const [only] = copies;
      const finish =
        only !== undefined &&
        (only.ids.get(id)! <= deleted ||
          only.leaving.has(id) ||
          // What its other copies left for says it is confidential while it is not, or the other way around.
          some((f) => (only.confidential ? f.over : f.hidden), id));
      if (copies.length >= 2 || some((f) => f.late, id) || finish) work.push(id);
      else this.settled(check, id);
    }
    // Leave marks that have waited out their time go in this pass.
    const due = new Set(work.filter((id) => now - (check.stale.get(id) ?? now) >= this.staleMs));
    const settling = this.deps.settling(workshopId);
    if (!settling) check.waitingSince = null;
    if (!work.length && !facts.some((f) => f.drop)) return;

    const view = new WorkshopView(this.deps, workshopId);
    this.views.set(workshopId, view);
    try {
      await view.open(homes);
      let more: boolean;
      try {
        more = await this.settle(view, work, now, due);
      } catch (err) {
        if (!(err instanceof StaleView)) throw err;
        more = true;
      }
      for (const id of work) {
        if (more) {
          this.again(workshopId, check, id);
          continue;
        }
        check.rounds.delete(id);
        let ends: EntryHome[];
        let stale: boolean;
        try {
          await view.refresh();
          ends = entryCopies(view, id);
          stale = staleLeaveMarks(view, id).length > 0;
        } catch (err) {
          if (!(err instanceof StaleView)) throw err;
          this.again(workshopId, check, id);
          continue;
        }
        if (!stale) check.stale.delete(id);
        else if (!check.stale.has(id) || due.has(id)) check.stale.set(id, now);
        if (ends.length < 2) {
          check.suspects.delete(id);
          continue;
        }
        // Copies nothing links. A device that is still sending what it changed while away may be about to say how
        // they came to be.
        if (settling && now - (check.waitingSince ??= now) < this.settings.settleMs) {
          check.ids.add(id);
          continue;
        }
        const since = check.suspects.get(id);
        if (since === undefined || now - since < this.settings.graceMs) {
          if (since === undefined) check.suspects.set(id, now);
          check.ids.add(id);
          continue;
        }
        check.suspects.delete(id);
        if (!(await this.removeDuplicates(view, id, ends))) check.ids.add(id);
      }
    } finally {
      this.views.delete(workshopId);
      view.close();
    }
  }

  private settled(check: WorkshopCheck, id: string): void {
    check.suspects.delete(id);
    check.rounds.delete(id);
    check.stale.delete(id);
  }

  /** Look at a note again, unless that was done too often in a row. */
  private again(workshopId: string, check: WorkshopCheck, id: string): void {
    const rounds = (check.rounds.get(id) ?? 0) + 1;
    if (rounds > DEDUPE_MAX_ROUNDS) {
      check.rounds.delete(id);
      this.deps.warn({ workshopId, rounds }, "A moved note did not settle; left as it is");
      return;
    }
    check.rounds.set(id, rounds);
    check.ids.add(id);
  }

  /** Both passes over the notes in `work`. True when something is left to do. */
  private async settle(
    view: WorkshopView,
    work: readonly string[],
    now: number,
    due: ReadonlySet<string>,
  ): Promise<boolean> {
    const { workshopId } = view;
    const step = async (home: EntryHome, fn: (doc: Y.Doc) => void): Promise<boolean> => {
      const ref = homeRef(workshopId, home);
      this.stored.delete(docName(ref));
      return this.deps.write(ref, fn, { context: DEDUPE_CONTEXT, needs: SERVER_WRITE_RESERVE });
    };

    await view.refresh();
    const first = planCopySteps(view, work, now);
    let again = false;
    for (const s of first.steps) {
      let done = false;
      const written = await step(s.home, (doc) => {
        done = s.run(doc);
      });
      if (!written || !done) again = true;
    }
    // A step that found its document changed: the second pass waits for the first to be planned again.
    if (again) return true;

    // An old copy only goes once what took its place would survive a restart.
    await view.refresh();
    const kept = new Set<string>();
    const keptKey = (home: EntryHome, id: string, item: ItemRef): string =>
      `${view.nameOf(home)} ${id} ${item[0]} ${item[1]}`;
    for (const home of first.targets) {
      if (!view.homes.some((h) => sameHome(h, home))) continue;
      const doc = view.doc(home);
      for (const id of work) {
        const item = doc && entryItem(doc, id);
        if (item) kept.add(keptKey(home, id, item));
      }
      if (!(await this.deps.store(homeRef(workshopId, home)))) return true;
    }
    const opts = {
      now,
      stored: (home: EntryHome, id: string, item: ItemRef): boolean => kept.has(keptKey(home, id, item)),
      stale: (id: string): boolean => due.has(id),
    };

    await view.refresh();
    const second = planSourceSteps(view, work, first.late, opts);
    let more = second.more;
    const targets: EntryHome[] = [];
    for (const s of second.steps) if (!targets.some((h) => sameHome(h, s.home))) targets.push(s.home);
    for (const home of targets) {
      await view.refresh();
      let done = true;
      const written = await step(home, (doc) => {
        // Planned again with the document in hand: nothing changes between this plan and its steps.
        let steps: SettleStep[];
        try {
          const plan = planSourceSteps(view, work, first.late, opts);
          more ||= plan.more;
          steps = plan.steps;
        } catch (err) {
          if (!(err instanceof StaleView)) throw err;
          done = false;
          return;
        }
        for (const s of steps) if (sameHome(s.home, home) && !s.run(doc)) done = false;
      });
      if (!written || !done) more = true;
    }
    return more;
  }

  /**
   * Remove every copy of a note but the one every reader shows, once that one holds what someone changed on the
   * others. False when the shown copy changed meanwhile: look again.
   */
  private async removeDuplicates(view: WorkshopView, id: string, ends: readonly EntryHome[]): Promise<boolean> {
    const kept = ends[0]!;
    const keptName = view.nameOf(kept);
    // Someone may have moved the note to the place that loses and gone on editing it there, offline: those changes
    // go into the note first, in a stored write, so they do not go with the duplicate.
    const edits = duplicateEdits(view, id);
    if (edits) {
      if (!sameHome(edits.home, kept)) return false;
      const ref = homeRef(view.workshopId, kept);
      this.stored.delete(docName(ref));
      let done = false;
      const written = await this.deps.write(
        ref,
        (doc) => {
          done = writeDuplicateEdits(doc, id, edits);
        },
        { context: DEDUPE_CONTEXT, needs: SERVER_WRITE_RESERVE },
      );
      if (!written || !done) return false;
    }
    for (const copy of ends) {
      if (copy === kept) continue;
      const ref = homeRef(view.workshopId, copy);
      this.stored.delete(docName(ref));
      await this.deps.write(
        ref,
        (doc) => {
          // The kept copy may have moved on meanwhile; then this copy is no longer a duplicate of it.
          const keptDoc = this.deps.liveDoc(keptName);
          if (keptDoc && !hasEntry(keptDoc, id)) return;
          removeEntry(doc, id);
        },
        { context: DEDUPE_CONTEXT },
      );
    }
    return true;
  }

  /** What each document holds: read from the loaded ones, else from stored rows. */
  private async facts(workshopId: string, homes: readonly EntryHome[], now: number): Promise<DocFacts[]> {
    const found: DocFacts[] = [];
    const unloaded = new Map<string, EntryHome>();
    for (const home of homes) {
      const name = docName(homeRef(workshopId, home));
      const live = this.deps.liveDoc(name);
      if (live) found.push(factsOf(live, home.confidential, now));
      else unloaded.set(name, home);
    }
    if (!unloaded.size) return found;
    const { rows } = await this.deps.db.query<{ name: string; updated_at: Date }>(
      "SELECT name, updated_at FROM documents WHERE workshop_id = $1 AND name = ANY($2)",
      [workshopId, [...unloaded.keys()]],
    );
    for (const row of rows) {
      const facts = await this.storedFacts(
        row.name,
        unloaded.get(row.name)!.confidential,
        row.updated_at.getTime(),
        now,
      );
      if (facts) found.push(facts);
    }
    return found;
  }

  private async storedFacts(
    name: string,
    confidential: boolean,
    updatedAt: number,
    now: number,
  ): Promise<DocFacts | null> {
    const cached = this.stored.get(name);
    if (cached && cached.updatedAt === updatedAt) return cached;
    const { rows } = await this.deps.db.query<{ state: Buffer; updated_at: Date }>(
      "SELECT state, updated_at FROM documents WHERE name = $1",
      [name],
    );
    const row = rows[0];
    if (!row) return null;
    const doc = new Y.Doc();
    try {
      // A document over the cost budget is not read here (nor loaded anywhere): a pass that needs it finds out.
      if (CostTracker.fromState(row.state).cost > DOC_COST_BUDGET) return null;
      Y.applyUpdate(doc, row.state);
      const facts: StoredFacts = { ...factsOf(doc, confidential, now), updatedAt: row.updated_at.getTime() };
      this.stored.set(name, facts);
      return facts;
    } finally {
      doc.destroy();
    }
  }
}
