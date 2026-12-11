// Where realtime documents live between connections: the `documents` table (docs/architecture.md, "Realtime").

import * as Y from "yjs";
import { initMetaDoc, initTableDoc, readMeta, writeTablesRegistry, type DocRef, type MetaState } from "@gt/model";
import { withTransaction, type Db, type Queryable } from "../db/pool.ts";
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

/** Dates the workshop row takes from a meta document; anything else keeps the row's date. */
const SUPPORTED_DATE = /^20\d\d-\d\d-\d\d$/;

export interface StoredDocument {
  workshop: WorkshopRow;
  /** The stored state, or null when the document was never stored. */
  state: Uint8Array | null;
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
 * Reads and writes document states. Every write merges with what is stored, inside a transaction that locks the row,
 * so a second process holding the same document never overwrites the first one's changes. Nothing is written for a
 * workshop or table that no longer exists: a store that races a deletion must not bring the document back.
 */
export class DocumentStore {
  constructor(
    private readonly db: Db,
    private readonly retentionDays: number,
  ) {}

  /** A document's stored state with its workshop, or null when the workshop or the document's table is gone. */
  async load(ref: DocRef, name: string): Promise<StoredDocument | null> {
    const workshop = await getWorkshop(this.db, ref.workshopId);
    if (!workshop) return null;
    if (ref.tableId !== undefined && !(await tableExists(this.db, ref.workshopId, ref.tableId))) return null;
    const { rows } = await this.db.query<{ state: Buffer }>("SELECT state FROM documents WHERE name = $1", [name]);
    return { workshop, state: rows[0]?.state ?? null };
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
   * Stores a document: its state merged with the stored state, in one transaction that holds the workshop (and the
   * table) against deletion and locks the document row. For a meta document, the workshop row takes its client,
   * date, and session too.
   */
  async persist(ref: DocRef, name: string, doc: Y.Doc): Promise<PersistResult> {
    const update = Y.encodeStateAsUpdate(doc);
    const meta = ref.kind === "meta" ? readMeta(doc) : null;
    return withTransaction(this.db, async (tx) => {
      const workshop = await getWorkshopShared(tx, ref.workshopId);
      if (!workshop) return "gone";
      if (ref.tableId !== undefined && !(await tableExists(tx, ref.workshopId, ref.tableId, true))) return "gone";
      await writeMerged(tx, name, ref.workshopId, update);
      if (meta) await this.mirrorMeta(tx, workshop, meta);
      return "stored";
    });
  }

  /**
   * Changes a stored document without loading it into the realtime server: read, apply `fn` to a scratch document,
   * write the merged result. For servers without a live document to change. Returns false, writing nothing, when
   * the workshop or table is gone.
   */
  async update(ref: DocRef, name: string, fn: (doc: Y.Doc) => void): Promise<boolean> {
    const stored = await this.load(ref, name);
    if (!stored) return false;
    const doc = new Y.Doc();
    try {
      if (stored.state) Y.applyUpdate(doc, stored.state);
      else await this.seed(ref, doc, stored.workshop);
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
 * Two document states merged as a document merges them, then garbage-collected: content either one deleted is
 * dropped. Y.mergeUpdates would keep it: it does not collect garbage, and which side's copy of a range it keeps
 * depends on how the two encode it, so deleted note text could stay in the database for good.
 */
function mergeStates(stored: Uint8Array, update: Uint8Array): Uint8Array {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, stored);
    Y.applyUpdate(doc, update);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** Writes `update` into a document row, merged with what is stored. */
async function writeMerged(tx: Queryable, name: string, workshopId: string, update: Uint8Array): Promise<void> {
  const inserted = await tx.query(
    "INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING",
    [name, workshopId, update],
  );
  if (inserted.rowCount === 1) return;
  const { rows } = await tx.query<{ state: Buffer }>("SELECT state FROM documents WHERE name = $1 FOR UPDATE", [name]);
  const stored = rows[0];
  if (!stored) {
    // Deleted between the two statements (a table deletion's cleanup): nothing is left to merge with.
    await tx.query("INSERT INTO documents (name, workshop_id, state) VALUES ($1, $2, $3)", [name, workshopId, update]);
    return;
  }
  await tx.query("UPDATE documents SET state = $2, updated_at = now() WHERE name = $1", [
    name,
    mergeStates(stored.state, update),
  ]);
}
