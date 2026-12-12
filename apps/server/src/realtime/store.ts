// Where realtime documents live between connections: the `documents` table (docs/architecture.md, "Realtime").

import * as Y from "yjs";
import { initMetaDoc, initTableDoc, readMeta, writeTablesRegistry, type DocRef, type MetaState } from "@gt/model";
import { withTransaction, type Db, type Queryable } from "../db/pool.ts";
import { DocumentFull, DocumentTooLarge } from "../http/errors.ts";
import { CostTracker, DOC_COST_BUDGET } from "./cost.ts";
import {
  getWorkshop,
  getWorkshopShared,
  isSessionId,
  listTables,
  purgeAfterFor,
  type WorkshopRow,
} from "../workshops/queries.ts";

/** The transaction origin of content the server writes into a document it is setting up. */
export const SEED_ORIGIN = "server";
/** The transaction origin of what another process stored, brought into a loaded document before it is stored. */
export const MERGE_ORIGIN = "stored";

/** Dates the workshop row takes from a meta document; anything else keeps the row's date. */
const SUPPORTED_DATE = /^20\d\d-\d\d-\d\d$/;

export interface StoredDocument {
  workshop: WorkshopRow;
  /** The stored state, or null when the document was never stored. */
  state: Uint8Array | null;
  /** The row's version (migration 003), or null when there is no row. */
  version: string | null;
}

/** Whether `persist` wrote the document, or found its workshop or table deleted and wrote nothing. */
export type PersistResult = "stored" | "gone";

async function tableExists(db: Queryable, workshopId: string, tableId: string, lock = false): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM workshop_tables WHERE workshop_id = $1 AND id = $2${lock ? " FOR KEY SHARE" : ""}`,
    [workshopId, tableId],
  );
  return rowCount === 1;
}

/**
 * Reads and writes document states. Every write happens inside a transaction that locks the row, and a document is
 * written as it is only while the row still holds what this process last read or wrote there (the row's version);
 * otherwise what another process stored is brought into the document first, so a second process holding the same
 * document never overwrites the first one's changes. Nothing is written for a workshop or table that no longer
 * exists: a store that races a deletion must not bring the document back.
 */
export class DocumentStore {
  /** Per document: the version of its row this process last read or wrote, null when there was no row. */
  private readonly versions = new WeakMap<Y.Doc, string | null>();

  constructor(
    private readonly db: Db,
    private readonly retentionDays: number,
  ) {}

  /** A document's stored state with its workshop, or null when the workshop or the document's table is gone. */
  async load(ref: DocRef, name: string): Promise<StoredDocument | null> {
    const workshop = await getWorkshop(this.db, ref.workshopId);
    if (!workshop) return null;
    if (ref.tableId !== undefined && !(await tableExists(this.db, ref.workshopId, ref.tableId))) return null;
    const { rows } = await this.db.query<{ state: Buffer; version: string }>(
      "SELECT state, version FROM documents WHERE name = $1",
      [name],
    );
    return { workshop, state: rows[0]?.state ?? null, version: rows[0]?.version ?? null };
  }

  /** Notes that `doc` holds exactly the stored state of `version` (null: no row), as read by load(). */
  track(doc: Y.Doc, version: string | null): void {
    this.versions.set(doc, version);
  }

  /**
   * Writes the content a document starts with. The meta document takes the workshop row's client, date, and
   * session; the tables registry takes the workshop's tables; a table document gets its empty players and use case.
   * The other kinds start empty.
   */
  async seed(ref: DocRef, doc: Y.Doc, workshop: WorkshopRow): Promise<void> {
    switch (ref.kind) {
      case "meta":
        initMetaDoc(
          doc,
          {
            client: workshop.title,
            date: workshop.date,
            session: workshop.session,
            createdAt: workshop.created_at.toISOString(),
          },
          SEED_ORIGIN,
        );
        return;
      case "tables":
        await this.syncRegistry(ref.workshopId, doc);
        return;
      case "table":
        initTableDoc(doc, {}, SEED_ORIGIN);
        return;
      default:
        return;
    }
  }

  /** Makes a tables registry match the workshop's tables in the database. */
  async syncRegistry(workshopId: string, doc: Y.Doc, origin: unknown = SEED_ORIGIN): Promise<void> {
    writeTablesRegistry(doc, await listTables(this.db, workshopId), origin);
  }

  /**
   * Stores a document, in one transaction that holds the workshop (and the table) against deletion and locks the
   * document row. When the row's version is the one this process last read or wrote, the document is written as it
   * is. Otherwise another process wrote the row since: its state is applied to the document first (with `merge`,
   * which by default applies it with MERGE_ORIGIN; for a loaded document this reaches the connected devices), and
   * the result is written. For a meta document, the workshop row takes its client, date, and session too.
   * `encoded` hears the size of the state written.
   */
  async persist(
    ref: DocRef,
    name: string,
    doc: Y.Doc,
    merge: (stored: Uint8Array) => void = (stored) => Y.applyUpdate(doc, stored, MERGE_ORIGIN),
    encoded?: (bytes: number) => void,
  ): Promise<PersistResult> {
    let written: string | null = null;
    const result = await withTransaction(this.db, async (tx): Promise<PersistResult> => {
      const workshop = await getWorkshopShared(tx, ref.workshopId);
      if (!workshop) return "gone";
      if (ref.tableId !== undefined && !(await tableExists(tx, ref.workshopId, ref.tableId, true))) return "gone";
      written = await this.writeRow(tx, ref, name, doc, merge, encoded);
      if (ref.kind === "meta") await this.mirrorMeta(tx, workshop, readMeta(doc));
      return "stored";
    });
    // Only a committed write counts: after a failed one the row keeps the version it had.
    if (written !== null) this.versions.set(doc, written);
    return result;
  }

  /** Writes the document's row, merging first when another process wrote it; returns the new version. */
  private async writeRow(
    tx: Queryable,
    ref: DocRef,
    name: string,
    doc: Y.Doc,
    merge: (stored: Uint8Array) => void,
    encoded?: (bytes: number) => void,
  ): Promise<string> {
    const known = this.versions.get(doc);
    const encode = () => {
      const state = Y.encodeStateAsUpdate(doc);
      encoded?.(state.byteLength);
      return state;
    };
    // Twice at most: a row another process inserts between the lookup and the insert is merged on the second pass.
    for (let attempt = 0; attempt < 2; attempt++) {
      const { rows } = await tx.query<{ version: string }>("SELECT version FROM documents WHERE name = $1 FOR UPDATE", [
        name,
      ]);
      const row = rows[0];
      if (row) {
        if (row.version !== known) {
          const stored = await tx.query<{ state: Buffer }>("SELECT state FROM documents WHERE name = $1", [name]);
          merge(stored.rows[0]!.state);
        }
        const updated = await tx.query<{ version: string }>(
          "UPDATE documents SET state = $2, updated_at = now() WHERE name = $1 RETURNING version",
          [name, encode()],
        );
        return updated.rows[0]!.version;
      }
      const inserted = await tx.query<{ version: string }>(
        `INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)
         ON CONFLICT (name) DO NOTHING RETURNING version`,
        [name, ref.workshopId, encode()],
      );
      if (inserted.rows[0]) return inserted.rows[0].version;
    }
    throw new Error("A document row changed twice while it was being stored");
  }

  /**
   * Changes a stored document without loading it into the realtime server: read, apply `fn` to a scratch document,
   * write the merged result. For servers without a live document to change. Returns false, writing nothing, when
   * the workshop or table is gone. Throws DocumentFull, writing nothing, when the document has less than `needs` of
   * its cost budget left.
   */
  async update(ref: DocRef, name: string, fn: (doc: Y.Doc) => void, needs = 0): Promise<boolean> {
    const stored = await this.load(ref, name);
    if (!stored) return false;
    const doc = new Y.Doc();
    try {
      if (stored.state) {
        const { cost } = CostTracker.fromState(stored.state);
        if (cost > DOC_COST_BUDGET) throw new StateTooCostly(name, stored.state.byteLength, cost);
        if (cost + needs > DOC_COST_BUDGET) throw new DocumentFull(name, cost);
        Y.applyUpdate(doc, stored.state);
      } else await this.seed(ref, doc, stored.workshop);
      this.track(doc, stored.version);
      fn(doc);
      return (await this.persist(ref, name, doc)) === "stored";
    } finally {
      doc.destroy();
    }
  }

  /** Stores a document's starting content when it was never stored; nothing when it is, or when it is gone. */
  async ensure(ref: DocRef, name: string): Promise<void> {
    const stored = await this.load(ref, name);
    if (!stored || stored.state) return;
    const doc = new Y.Doc();
    try {
      await this.seed(ref, doc, stored.workshop);
      this.track(doc, null);
      await this.persist(ref, name, doc);
    } finally {
      doc.destroy();
    }
  }

  /**
   * Mirrors the meta document into the workshop row, for listing and retention. The deletion date follows the
   * workshop date unless a facilitator chose it, and never moves into the past: a mistyped date must not delete a
   * workshop within the hour.
   */
  private async mirrorMeta(tx: Queryable, workshop: WorkshopRow, meta: MetaState): Promise<void> {
    const title = meta.client;
    const date = SUPPORTED_DATE.test(meta.date) ? meta.date : workshop.date;
    const session = isSessionId(meta.session) ? meta.session : workshop.session;
    if (title === workshop.title && date === workshop.date && session === workshop.session) return;
    const purgeAfter = date === workshop.date ? null : purgeAfterFor(date, this.retentionDays);
    await tx.query(
      `UPDATE workshops
          SET title = $2, date = $3, session = $4, updated_at = now(),
              purge_after = CASE WHEN $5::timestamptz IS NULL OR purge_after_set OR $5::timestamptz <= now()
                                 THEN purge_after ELSE $5::timestamptz END
        WHERE id = $1`,
      [workshop.id, title, date, session, purgeAfter],
    );
  }
}

/**
 * A stored state that may be integrated from scratch: its cost bound (cost.ts) is within DOC_COST_BUDGET.
 * Throws StateTooCostly otherwise, before Yjs reads any of it.
 */
export function loadableState(state: Uint8Array, name: string): Uint8Array {
  const { cost } = CostTracker.fromState(state);
  if (cost > DOC_COST_BUDGET) throw new StateTooCostly(name, state.byteLength, cost);
  return state;
}

/**
 * A stored document over the cost budget: loading it from scratch could keep the process busy for seconds. A REST
 * request that meets one answers 409 `document_too_large`.
 */
export class StateTooCostly extends DocumentTooLarge {
  constructor(
    doc: string,
    readonly bytes: number,
    cost: number,
  ) {
    super(doc, cost);
    this.name = "StateTooCostly";
  }
}
