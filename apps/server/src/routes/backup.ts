// Offline companion backups (docs/architecture.md, "Backup format"): a new workshop from a backup, a backup merged
// into a workshop, and a backup of what the caller can read.

import {
  BACKUP_LIMITS,
  BackupError,
  docAccess,
  docName,
  entryDocRef,
  fromOfflineBackup,
  importDocWrites,
  materialize,
  mergeDocWrites,
  newId,
  parseDocName,
  planImport,
  planMerge,
  tableDocRefs,
  toOfflineBackup,
  writeTablesRegistry,
  type DocRef,
  type DocWrite,
  type Grant,
  type OfflineWorkshop,
  type Workshop,
} from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import * as Y from "yjs";
import { requireWorkshopAccess, workshopNotFound } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { requireStaff } from "../auth/guards.ts";
import { auditActor } from "../auth/principal.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, conflict, DocumentTooLarge, forbidden, HttpError } from "../http/errors.ts";
import type { TableRecord } from "../realtime/bridge.ts";
import { CostTracker, DOC_COST_BUDGET, SERVER_WRITE_RESERVE } from "../realtime/cost.ts";
import type { DocumentService } from "../realtime/documents.ts";
import { KeyedLocks } from "../realtime/lock.ts";
import { cleanName, normalizeEmail } from "../text.ts";
import {
  listTables,
  lockWorkshop,
  MAX_TABLES,
  purgeAfterFor,
  todayUtc,
  WORKSHOP_COLUMNS,
  workshopDto,
  type WorkshopRow,
} from "../workshops/queries.ts";

/** Backups are JSON files of up to a few megabytes. */
export const BACKUP_BODY_LIMIT = 10 * 1024 * 1024;

/** Workshop dates the server keeps, as for a new workshop. */
const SUPPORTED_DATE = /^20\d\d-\d\d-\d\d$/;

function readBackup(body: unknown): OfflineWorkshop {
  try {
    return fromOfflineBackup(body);
  } catch (err) {
    if (err instanceof BackupError) throw badRequest("invalid_backup", err.message);
    throw err;
  }
}

/** The backup file name the offline companion uses: ground-truth-<client>-<date>-backup.json. */
export function backupFileName(workshop: Pick<Workshop, "client" | "date">): string {
  const slug =
    workshop.client
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 60)
      .replace(/^-+|-+$/g, "") || "workshop";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(workshop.date) ? workshop.date : todayUtc();
  return `ground-truth-${slug}-${date}-backup.json`;
}

/** The part of a workshop a document holds, as a person knows it: its table, by name, or the workshop itself. */
function partOf(doc: string, tables: readonly TableRecord[]): string {
  const tableId = parseDocName(doc)?.tableId;
  const table = tableId === undefined ? undefined : tables.find((t) => t.id === tableId);
  return table ? `the table "${table.name}"` : "the workshop itself";
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The most a document from a backup may cost: its budget, less the room later suggestions and table changes need. */
const BACKUP_DOC_LIMIT = DOC_COST_BUDGET - SERVER_WRITE_RESERVE;

/**
 * Lets the server answer other requests and every room's realtime traffic before the next document of a backup.
 * Each document is bounded by its budget, a backup's documents together only by its size: in one go, 10 MiB of short
 * notes over 50 tables held the server for 2 seconds to build and count, and a merge of one note into each table for 3.
 */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const tooMuchFor = (doc: string, tables: readonly TableRecord[], outcome: string) =>
  new HttpError(
    413,
    "table_too_large",
    `The backup holds more for ${partOf(doc, tables)} than one table can hold, so ${outcome}.`,
  );

/**
 * What each write adds to its document, in cost units, once checked: every document stays within BACKUP_DOC_LIMIT
 * with its write applied. Throws table_too_large, naming the table, before anything is written. Each write is built
 * on a scratch document and its state merged with the document's own, so Yjs never integrates either.
 */
async function checkRoom(
  documents: DocumentService,
  writes: readonly DocWrite[],
  tables: readonly TableRecord[],
): Promise<Map<string, number>> {
  const states = await documents.states(writes.map((w) => w.ref));
  const added = new Map<string, number>();
  for (const write of writes) {
    const scratch = new Y.Doc();
    let update: Uint8Array;
    try {
      write.apply(scratch);
      update = Y.encodeStateAsUpdate(scratch);
    } finally {
      scratch.destroy();
    }
    const existing = states.get(write.name) ?? null;
    const before = existing ? CostTracker.fromState(existing, Infinity).cost : 0;
    const after = CostTracker.fromState(existing ? Y.mergeUpdates([existing, update]) : update, BACKUP_DOC_LIMIT);
    if (!after.tracker) throw tooMuchFor(write.name, tables, "nothing was added");
    added.set(write.name, Math.max(0, after.cost - before));
    await nextTurn();
  }
  return added;
}

/**
 * The workshop as `grant` can read it, from the live documents. The tables come from the database rather than the
 * registry document, which follows it. A document over its cost budget is refused, naming its table.
 */
async function readWorkshop(
  documents: DocumentService,
  grant: Grant,
  tables: readonly TableRecord[],
): Promise<Workshop> {
  const workshopId = grant.workshopId;
  const meta: DocRef = { kind: "meta", workshopId };
  const refs = [meta, ...tables.flatMap((t) => tableDocRefs(workshopId, t.id))].filter(
    (ref) => docAccess(grant, ref) !== "none",
  );
  const registry = new Y.Doc();
  try {
    writeTablesRegistry(registry, tables);
    return await documents.read(refs, (docs) =>
      materialize(
        {
          doc: (ref) => (ref.kind === "tables" ? registry : (docs.get(docName(ref)) ?? null)),
          access: (ref) => docAccess(grant, ref),
        },
        { workshopId },
      ),
    );
  } catch (err) {
    if (!(err instanceof DocumentTooLarge)) throw err;
    throw new DocumentTooLarge(
      err.doc,
      err.cost,
      `${capitalized(partOf(err.doc, tables))} holds more than the server can open at once, so this workshop can't be read in full. An administrator can recover it.`,
    );
  } finally {
    registry.destroy();
  }
}

export const backupRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { config, db, bridge, documents } = ctx;
  // One merge at a time per workshop: the second sees what the first added and skips it.
  const merges = new KeyedLocks<string>();

  app.post("/api/workshops/import", { bodyLimit: BACKUP_BODY_LIMIT }, async (request, reply) => {
    const staff = await requireStaff(request);
    const plan = planImport(readBackup(request.body));
    if (plan.tables.length > MAX_TABLES) {
      throw badRequest(
        "too_many_tables",
        `A workshop can have at most ${MAX_TABLES} tables, and this backup has ${plan.tables.length}.`,
      );
    }
    const id = newId("ws");
    const date = SUPPORTED_DATE.test(plan.meta.date) ? plan.meta.date : todayUtc();
    // Deleted as any workshop of that date would be; a backup older than that is kept as long as a new workshop.
    const byDate = purgeAfterFor(date, config.retentionDays);
    const purgeAfter = byDate.getTime() > Date.now() ? byDate : purgeAfterFor(todayUtc(), config.retentionDays);
    const client = cleanName(plan.meta.client);
    const tables: TableRecord[] = plan.tables.map((t, position) => ({
      id: t.id,
      name: cleanName(t.name) || `Table ${position + 1}`,
      position,
    }));
    // The documents are built here and inserted with the workshop, so a failed import leaves nothing behind. Each
    // must fit its budget, with room to spare, or nothing is imported.
    const docs: Array<{ name: string; state: Uint8Array }> = [];
    const writes = importDocWrites(id, {
      ...plan,
      meta: { ...plan.meta, client, date },
      tables: plan.tables.map((t, i) => ({ ...t, name: tables[i]!.name, position: i })),
    });
    for (const write of writes) {
      const doc = new Y.Doc();
      let state: Uint8Array;
      try {
        write.apply(doc);
        state = Y.encodeStateAsUpdate(doc);
      } finally {
        doc.destroy();
      }
      if (!CostTracker.fromState(state, BACKUP_DOC_LIMIT).tracker) {
        throw tooMuchFor(write.name, tables, "nothing was imported");
      }
      docs.push({ name: write.name, state });
      await nextTurn();
    }

    const row = await withTransaction(db, async (tx) => {
      const { rows } = await tx.query<WorkshopRow>(
        `INSERT INTO workshops (id, title, date, session, created_by, purge_after)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${WORKSHOP_COLUMNS}`,
        [id, client, date, plan.meta.session, staff.userId, purgeAfter],
      );
      await tx.query(
        `INSERT INTO workshop_tables (workshop_id, id, name, position)
         SELECT $1, t.id, t.name, t.position FROM unnest($2::text[], $3::text[], $4::int[]) AS t(id, name, position)`,
        [id, tables.map((t) => t.id), tables.map((t) => t.name), tables.map((t) => t.position)],
      );
      await tx.query(
        `INSERT INTO workshop_members (workshop_id, email, user_id, role, added_by)
         VALUES ($1, $2, $3, 'facilitator', $3)`,
        [id, normalizeEmail(staff.email), staff.userId],
      );
      await tx.query(
        `INSERT INTO documents (name, workshop_id, state)
         SELECT d.name, $1, d.state FROM unnest($2::text[], $3::bytea[]) AS d(name, state)`,
        [id, docs.map((d) => d.name), docs.map((d) => d.state)],
      );
      await writeAudit(tx, {
        action: "workshop.imported",
        actor: auditActor(staff),
        workshopId: id,
        detail: { tables: tables.length, entries: plan.entries.length },
      });
      return rows[0]!;
    });

    reply.code(201);
    return {
      workshop: workshopDto(row, tables, { role: "facilitator", tableIds: [], tableId: null, viaAdmin: false }),
    };
  });

  app.post<{ Params: { wid: string } }>(
    "/api/workshops/:wid/import",
    { bodyLimit: BACKUP_BODY_LIMIT },
    async (request) => {
      const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
      const workshopId = access.workshop.id;
      const archived = () =>
        conflict("workshop_archived", "This workshop is archived. Reactivate it to add a backup to it.");
      if (access.grant.archived) throw archived();
      const offline = readBackup(request.body);
      const actor = auditActor(access.principal);

      return merges.run(workshopId, async () => {
        const grant: Grant = { workshopId, role: "facilitator", tableIds: [], archived: false };
        const current = await listTables(db, workshopId);
        const existing = await readWorkshop(documents, grant, current);
        const plan = planMerge(existing, offline);
        // No more notes than one backup can carry, so the workshop's own backup can always be imported again. It also
        // bounds the memory a merge or an export needs: the workshop's documents are all in memory at once.
        if (existing.entries.length + plan.entries.length > BACKUP_LIMITS.entries) {
          const count = (n: number) => n.toLocaleString("en-US");
          throw conflict(
            "too_many_notes",
            `A workshop can have at most ${count(BACKUP_LIMITS.entries)} notes. This backup would add ${count(plan.entries.length)} to the ${count(existing.entries.length)} it has.`,
          );
        }
        // Every document the merge would change must keep room to spare, or nothing is added. The new tables' names
        // here may differ from the ones they get below by a number, which the room to spare covers.
        const named = plan.tables.map((t, i) => ({
          ...t,
          name: cleanName(t.name) || `Table ${current.length + i + 1}`,
        }));
        const room = await checkRoom(
          documents,
          mergeDocWrites(workshopId, { ...plan, tables: named }).filter((write) => write.ref.kind !== "tables"),
          [...current, ...named.map((t, i) => ({ id: t.id, name: t.name, position: current.length + i }))],
        );

        const added = await withTransaction(db, async (tx) => {
          const status = await lockWorkshop(tx, workshopId);
          if (status === null) throw workshopNotFound();
          if (status === "archived") throw archived();
          if (!plan.tables.length) return [];
          const { rows } = await tx.query<{ count: number; next: number }>(
            `SELECT count(*)::int AS count, COALESCE(max(position) + 1, 0)::int AS next
               FROM workshop_tables WHERE workshop_id = $1`,
            [workshopId],
          );
          const { count, next } = rows[0]!;
          if (count + plan.tables.length > MAX_TABLES) {
            throw conflict(
              "too_many_tables",
              `A workshop can have at most ${MAX_TABLES} tables. This backup would add ${plan.tables.length} to the ${count} it has.`,
            );
          }
          const records: TableRecord[] = plan.tables.map((t, i) => ({
            id: t.id,
            name: cleanName(t.name) || `Table ${count + i + 1}`,
            position: next + i,
          }));
          const inserted = await tx.query<TableRecord>(
            `INSERT INTO workshop_tables (workshop_id, id, name, position)
             SELECT $1, t.id, t.name, t.position FROM unnest($2::text[], $3::text[], $4::int[]) AS t(id, name, position)
             ON CONFLICT (workshop_id, id) DO NOTHING RETURNING id, name, position`,
            [workshopId, records.map((t) => t.id), records.map((t) => t.name), records.map((t) => t.position)],
          );
          for (const table of inserted.rows) {
            await writeAudit(tx, { action: "table.added", actor, workshopId, detail: { tableId: table.id } });
          }
          return inserted.rows;
        });
        if (added.length) await bridge.onTablesChanged(workshopId);

        // Players and use cases of the tables this merge added, and the notes, in their documents. The registry
        // already follows the database.
        const names = new Map(added.map((t) => [t.id, t.name]));
        const writes = mergeDocWrites(workshopId, {
          ...plan,
          tables: plan.tables.filter((t) => names.has(t.id)).map((t) => ({ ...t, name: names.get(t.id)! })),
        }).filter((write) => write.ref.kind !== "tables");
        const stored = new Set<string>();
        for (const write of writes) {
          const needs = room.get(write.name) ?? SERVER_WRITE_RESERVE;
          if (await documents.write(write.ref, (doc) => write.apply(doc), { needs })) stored.add(write.name);
        }
        // A note counts once its document is stored: one whose table was deleted meanwhile was not added.
        const entries = plan.entries.filter((e) => stored.has(docName(entryDocRef(workshopId, e)))).length;

        await writeAudit(db, {
          action: "workshop.imported",
          actor,
          workshopId,
          detail: { merge: true, tables: added.length, entries, skipped: plan.skipped },
        });
        return { added: { tables: added.length, entries }, skipped: plan.skipped };
      });
    },
  );

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/export.json", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid);
    if (access.grant.role === "participant") {
      throw forbidden("Only facilitators and scribes can download a backup of this workshop.", "export_not_allowed");
    }
    const workshopId = access.workshop.id;
    const workshop = await readWorkshop(documents, access.grant, await listTables(db, workshopId));
    const backup = toOfflineBackup(workshop);
    await writeAudit(db, {
      action: "workshop.exported",
      actor: auditActor(access.principal),
      workshopId,
      detail: { tables: workshop.tables.length, entries: workshop.entries.length },
    });
    reply.header("content-disposition", `attachment; filename="${backupFileName(workshop)}"`);
    return backup;
  });
};
