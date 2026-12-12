// Offline companion backups (docs/architecture.md, "Backup format"): a new workshop from a backup, a backup merged
// into a workshop, and a backup of what the caller can read.

import {
  BACKUP_MAX_BYTES,
  BACKUP_MESSAGES,
  BackupError,
  backupTooLargeMessage,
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
  type Entry,
  type Grant,
  type OfflineWorkshop,
  type Workshop,
} from "@gt/model";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import * as Y from "yjs";
import { requireWorkshopAccess, workshopNotFound } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { requireStaff } from "../auth/guards.ts";
import { auditActor } from "../auth/principal.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, conflict, DocumentTooLarge, forbidden, HttpError } from "../http/errors.ts";
import { addJsonParser } from "../http/security.ts";
import type { Turn } from "../http/work-gate.ts";
import type { TableRecord } from "../realtime/bridge.ts";
import { CostTracker, DOC_COST_BUDGET, SERVER_WRITE_RESERVE } from "../realtime/cost.ts";
import type { DocumentService } from "../realtime/documents.ts";
import { KeyedLocks } from "../realtime/lock.ts";
import { noteSize, type Bound, type NoteCount, type Totals, type WorkshopBounds } from "../realtime/bounds.ts";
import { docNotes } from "../realtime/store.ts";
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

/**
 * Room for the backup of any workshop the server holds: notes up to the bound on the bytes they take up (bounds.ts),
 * and everything else a workshop can hold at its longest, 50 tables of names, players, and use cases, under 2 MB.
 * Every import in the web app reads files up to the same size (BACKUP_MAX_BYTES), so none refuses what this takes.
 */
export const BACKUP_BODY_LIMIT = BACKUP_MAX_BYTES;

/**
 * The most values and keys a backup's JSON may hold, counted before it is parsed (security.ts, jsonValues): what
 * JSON.parse builds grows with them, and 32 MiB of empty objects would take about a gibibyte of heap. A backup at
 * BACKUP_LIMITS, 200 tables and 50,000 notes with every field written, holds about 2.3 million; this leaves room for
 * fields the server does not read, and keeps what parsing builds to about 100 MiB.
 */
export const BACKUP_JSON_VALUES = 3_000_000;

/**
 * Why a backup too large to read is refused, with what a workshop on this server can hold: the companion's message
 * gives the backup format's limits (BACKUP_LIMITS), which are higher.
 */
const tooLargeMessage = (bounds: WorkshopBounds) => backupTooLargeMessage({ tables: MAX_TABLES, notes: bounds.notes });

/** Workshop dates the server keeps, as for a new workshop. */
const SUPPORTED_DATE = /^20\d\d-\d\d-\d\d$/;

function readBackup(body: unknown, bounds: WorkshopBounds): OfflineWorkshop {
  try {
    return fromOfflineBackup(body);
  } catch (err) {
    if (!(err instanceof BackupError)) throw err;
    const message = err.message === BACKUP_MESSAGES.tooLarge ? tooLargeMessage(bounds) : err.message;
    throw badRequest("invalid_backup", message);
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

const count = (n: number) => n.toLocaleString("en-US");
/** Bytes as a person reads them: kilobytes under a megabyte, megabytes with one decimal above. */
function amount(bytes: number): string {
  if (bytes < 1_000_000) return `${count(Math.max(1, Math.round(bytes / 1_000)))} KB`;
  return `${(bytes / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB`;
}

/** What some notes add to each of a workshop's documents, by name, and in all. */
function notesByDoc(workshopId: string, entries: readonly Entry[]): { docs: Map<string, NoteCount>; total: NoteCount } {
  const docs = new Map<string, NoteCount>();
  const total: NoteCount = { notes: 0, bytes: 0 };
  for (const entry of entries) {
    const name = docName(entryDocRef(workshopId, entry));
    let doc = docs.get(name);
    if (!doc) docs.set(name, (doc = { notes: 0, bytes: 0 }));
    const bytes = noteSize(entry);
    doc.notes += 1;
    doc.bytes += bytes;
    total.notes += 1;
    total.bytes += bytes;
  }
  return { docs, total };
}

/** A table's notes, or its confidential notes, as a person knows them. */
const notesOf = (doc: string, tables: readonly TableRecord[]) =>
  `${parseDocName(doc)?.kind === "private" ? "confidential notes" : "notes"} of ${partOf(doc, tables)}`;

/**
 * Refuses a new workshop's notes past its bounds, before anything is built: its own backup must import again, and it
 * must fit in the server's memory.
 */
function checkImportBounds(
  bounds: WorkshopBounds,
  workshopId: string,
  entries: readonly Entry[],
  tables: readonly TableRecord[],
): void {
  const { docs, total } = notesByDoc(workshopId, entries);
  if (total.notes > bounds.notes) {
    throw new HttpError(
      413,
      "too_many_notes",
      `This backup has ${count(total.notes)} notes, and a workshop can have at most ${count(bounds.notes)}.`,
    );
  }
  if (total.bytes > bounds.noteBytes) {
    throw new HttpError(
      413,
      "notes_too_large",
      `This backup's notes take up ${amount(total.bytes)}, and a workshop's notes can take up at most ${amount(bounds.noteBytes)}.`,
    );
  }
  for (const [name, doc] of docs) {
    if (doc.notes <= bounds.tableNotes) continue;
    throw new HttpError(
      413,
      "table_too_large",
      `This backup has ${count(doc.notes)} ${notesOf(name, tables)}, and a table can have at most ${count(bounds.tableNotes)}.`,
    );
  }
}

/** Refuses a merge that would take a workshop past one of its bounds, saying which and by how much. */
function overBound(
  bound: Bound,
  bounds: WorkshopBounds,
  existing: { docs: Map<string, NoteCount>; total: NoteCount },
  added: { docs: Map<string, NoteCount>; total: NoteCount },
  tables: readonly TableRecord[],
): HttpError {
  if (bound === "notes") {
    return conflict(
      "too_many_notes",
      `A workshop can have at most ${count(bounds.notes)} notes. This backup would add ${count(added.total.notes)} to the ${count(existing.total.notes)} it has.`,
    );
  }
  if (bound === "note-bytes") {
    return conflict(
      "notes_too_large",
      `A workshop's notes can take up at most ${amount(bounds.noteBytes)}. This backup's would add ${amount(added.total.bytes)} to the ${amount(existing.total.bytes)} they take up now.`,
    );
  }
  if (bound === "workshop-cost") {
    return conflict(
      "workshop_full",
      "This workshop holds as much as one workshop can, so nothing was added. Add the backup to a new workshop instead.",
    );
  }
  // The fullest document past its bound, as counted here: under devices' changes another may be the one.
  let worst: [string, number, number] | null = null;
  for (const [name, add] of added.docs) {
    const has = existing.docs.get(name)?.notes ?? 0;
    if (!worst || has + add.notes > worst[1] + worst[2]) worst = [name, has, add.notes];
  }
  const [name, has, adds] = worst ?? ["", 0, 0];
  return new HttpError(
    413,
    "table_too_large",
    `A table can have at most ${count(bounds.tableNotes)} ${parseDocName(name)?.kind === "private" ? "confidential notes" : "notes"}. This backup would add ${count(adds)} to the ${count(has)} of ${partOf(name, tables)}.`,
  );
}

/** The bound a merge would pass, counted from the workshop as read, before devices' changes. */
function boundPassed(
  bounds: WorkshopBounds,
  existing: { docs: Map<string, NoteCount>; total: NoteCount },
  added: { docs: Map<string, NoteCount>; total: NoteCount },
): Bound | null {
  for (const [name, add] of added.docs) {
    if ((existing.docs.get(name)?.notes ?? 0) + add.notes > bounds.tableNotes) return "table-notes";
  }
  if (added.total.notes > 0 && existing.total.notes + added.total.notes > bounds.notes) return "notes";
  if (added.total.bytes > 0 && existing.total.bytes + added.total.bytes > bounds.noteBytes) return "note-bytes";
  return null;
}

/** The most a document from a backup may cost: its budget, less the room later suggestions and table changes need. */
const BACKUP_DOC_LIMIT = DOC_COST_BUDGET - SERVER_WRITE_RESERVE;

/**
 * Lets the server answer other requests and every room's realtime traffic before the next document of a backup.
 * Each document is bounded by its budget, a backup's documents together by the workshop's bounds: a backup at the
 * bounds (15,000 notes taking up 25 MB over 50 tables) takes about 3 seconds to import, and other requests wait at most
 * about a third of a second meanwhile.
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

const archivedWorkshop = () =>
  conflict("workshop_archived", "This workshop is archived. Reactivate it to add a backup to it.");

export const backupRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { config, db, bridge, documents, backupWork } = ctx;
  // One merge at a time per workshop: the second sees what the first added and skips it.
  const merges = new KeyedLocks<string>();
  // A backup's body is counted before it is parsed, for these routes only.
  app.removeContentTypeParser("application/json");
  const backupTooLarge = () => new HttpError(413, "backup_too_large", tooLargeMessage(ctx.bounds));
  addJsonParser(app, { values: BACKUP_JSON_VALUES, refusal: backupTooLarge });

  // A backup's body is read only for someone who may add it, and in its turn (http/work-gate.ts): reading and parsing
  // 32 MiB is the first thing that holds memory, and the request waits for its turn before it reads any. The body
  // then has to keep arriving (http/pace.ts), or the turn would last as long as its sender liked.
  const turns = new WeakMap<FastifyRequest, Turn>();
  const tooSlow = (reply: FastifyReply) => () => {
    // The rest of the body has nowhere to go, so the connection ends with the answer.
    void reply.header("connection", "close");
    return new HttpError(
      408,
      "upload_too_slow",
      "The backup arrived too slowly, so nothing was added. Check the connection and try again.",
    );
  };
  const inTurn = async (request: FastifyRequest, reply: FastifyReply, session: string) => {
    const turn = await backupWork.enter(session, reply.raw);
    turns.set(request, turn);
    return turn.body(request.raw, tooSlow(reply));
  };
  const importTurn = async (request: FastifyRequest, reply: FastifyReply) => {
    const staff = await requireStaff(request);
    return inTurn(request, reply, staff.sessionHandle);
  };
  const mergeTurn = async (request: FastifyRequest<{ Params: { wid: string } }>, reply: FastifyReply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    if (access.grant.archived) throw archivedWorkshop();
    return inTurn(request, reply, access.principal.sessionHandle);
  };
  /** Runs a request's work in the turn its preParsing hook took. */
  const working = <T>(request: FastifyRequest, run: () => Promise<T>): Promise<T> => {
    const turn = turns.get(request);
    if (!turn) throw new Error("A backup route ran without its turn");
    return turn.work(run);
  };

  const importRoute = { bodyLimit: BACKUP_BODY_LIMIT, preParsing: importTurn };
  app.post("/api/workshops/import", importRoute, (request, reply) =>
    working(request, async () => {
      const staff = await requireStaff(request);
      const plan = planImport(readBackup(request.body, ctx.bounds));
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
      checkImportBounds(ctx.bounds, id, plan.entries, tables);
      // The documents are built here and inserted with the workshop, so a failed import leaves nothing behind. Each
      // must fit its budget, with room to spare, and all of them the workshop's bound, or nothing is imported.
      const docs: Array<{ name: string; state: Uint8Array; totals: Totals }> = [];
      let cost = 0;
      const writes = importDocWrites(id, {
        ...plan,
        meta: { ...plan.meta, client, date },
        tables: plan.tables.map((t, i) => ({ ...t, name: tables[i]!.name, position: i })),
      });
      for (const write of writes) {
        const doc = new Y.Doc();
        let state: Uint8Array;
        let notes: NoteCount;
        try {
          write.apply(doc);
          state = Y.encodeStateAsUpdate(doc);
          notes = docNotes(write.ref, doc);
        } finally {
          doc.destroy();
        }
        const counted = CostTracker.fromState(state, BACKUP_DOC_LIMIT);
        if (!counted.tracker) throw tooMuchFor(write.name, tables, "nothing was imported");
        cost += counted.cost;
        docs.push({ name: write.name, state, totals: { ...notes, cost: counted.cost } });
        await nextTurn();
      }
      // A new workshop's tables get the room any workshop's tables have, under its reserve (bounds.ts).
      if (cost > ctx.bounds.cost - ctx.bounds.reserve) {
        throw new HttpError(
          413,
          "workshop_too_large",
          "This backup holds more than one workshop can hold on this server, so nothing was imported.",
        );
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
          `INSERT INTO documents (name, workshop_id, state, cost, notes, note_bytes)
         SELECT d.name, $1, d.state, d.cost, d.notes, d.bytes
           FROM unnest($2::text[], $3::bytea[], $4::float8[], $5::int[], $6::int8[]) AS d(name, state, cost, notes, bytes)`,
          [
            id,
            docs.map((d) => d.name),
            docs.map((d) => d.state),
            docs.map((d) => d.totals.cost),
            docs.map((d) => d.totals.notes),
            docs.map((d) => d.totals.bytes),
          ],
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
    }),
  );

  app.post<{ Params: { wid: string } }>(
    "/api/workshops/:wid/import",
    { bodyLimit: BACKUP_BODY_LIMIT, preParsing: mergeTurn },
    (request) =>
      working(request, async () => {
        const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
        const workshopId = access.workshop.id;
        const archived = archivedWorkshop;
        if (access.grant.archived) throw archived();
        const offline = readBackup(request.body, ctx.bounds);
        const actor = auditActor(access.principal);

        return merges.run(workshopId, async () => {
          const grant: Grant = { workshopId, role: "facilitator", tableIds: [], archived: false };
          const current = await listTables(db, workshopId);
          const existing = await readWorkshop(documents, grant, current);
          const plan = planMerge(existing, offline);
          // Within the workshop's bounds (bounds.ts), so its own backup can always be imported again, and it fits in
          // the server's memory: an export or a merge holds all of the workshop's documents at once.
          const before = notesByDoc(workshopId, existing.entries);
          const added = notesByDoc(workshopId, plan.entries);
          const passed = boundPassed(ctx.bounds, before, added);
          const allTables = (named: readonly TableRecord[]) => [...current, ...named];
          if (passed) throw overBound(passed, ctx.bounds, before, added, allTables([]));
          // Every document the merge would change must keep room to spare, or nothing is added. The new tables' names
          // here may differ from the ones they get below by a number, which the room to spare covers.
          const named = plan.tables.map((t, i) => ({
            ...t,
            name: cleanName(t.name) || `Table ${current.length + i + 1}`,
          }));
          const newTables = named.map((t, i) => ({ id: t.id, name: t.name, position: current.length + i }));
          const room = await checkRoom(
            documents,
            mergeDocWrites(workshopId, { ...plan, tables: named }).filter((write) => write.ref.kind !== "tables"),
            allTables(newTables),
          );
          // Held against what devices add meanwhile, until it is written: the notes, and what each document costs more.
          const adds = new Map<string, Totals>();
          for (const [name, notes] of added.docs) adds.set(name, { ...notes, cost: 0 });
          for (const [name, cost] of room)
            adds.set(name, { ...(added.docs.get(name) ?? { notes: 0, bytes: 0 }), cost });
          const hold = await documents.hold(workshopId, adds);
          if (hold.refused) throw overBound(hold.refused, ctx.bounds, before, added, allTables(newTables));
          try {
            const addedTables = await withTransaction(db, async (tx) => {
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
            if (addedTables.length) await bridge.onTablesChanged(workshopId);

            // Players and use cases of the tables this merge added, and the notes, in their documents. The registry
            // already follows the database.
            const names = new Map(addedTables.map((t) => [t.id, t.name]));
            const writes = mergeDocWrites(workshopId, {
              ...plan,
              tables: plan.tables.filter((t) => names.has(t.id)).map((t) => ({ ...t, name: names.get(t.id)! })),
            }).filter((write) => write.ref.kind !== "tables");
            const stored = new Set<string>();
            for (const write of writes) {
              const needs = room.get(write.name) ?? SERVER_WRITE_RESERVE;
              const written = await documents.write(write.ref, (doc) => write.apply(doc), { needs, held: true });
              if (written) stored.add(write.name);
            }
            // A note counts once its document is stored: one whose table was deleted meanwhile was not added.
            const entries = plan.entries.filter((e) => stored.has(docName(entryDocRef(workshopId, e)))).length;

            await writeAudit(db, {
              action: "workshop.imported",
              actor,
              workshopId,
              detail: { merge: true, tables: addedTables.length, entries, skipped: plan.skipped },
            });
            return { added: { tables: addedTables.length, entries }, skipped: plan.skipped };
          } finally {
            hold.release();
          }
        });
      }),
  );

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/export.json", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid);
    if (access.grant.role === "participant") {
      throw forbidden("Only facilitators and scribes can download a backup of this workshop.", "export_not_allowed");
    }
    const workshopId = access.workshop.id;
    const turn = await backupWork.enter(access.principal.sessionHandle, reply.raw);
    const file = await turn.work(async () => {
      const workshop = await readWorkshop(documents, access.grant, await listTables(db, workshopId));
      const backup = toOfflineBackup(workshop);
      await writeAudit(db, {
        action: "workshop.exported",
        actor: auditActor(access.principal),
        workshopId,
        detail: { tables: workshop.tables.length, entries: workshop.entries.length },
      });
      reply.header("content-disposition", `attachment; filename="${backupFileName(workshop)}"`);
      // The file alone goes on from here: the workshop it was made from is let go with the turn.
      return Buffer.from(JSON.stringify(backup));
    });
    // The turn is for building the file. Sending it takes as long as the client's connection does, so the turn goes
    // back first and the file has to keep leaving (http/work-gate.ts).
    return reply.type("application/json; charset=utf-8").header("content-length", file.length).send(turn.send(file));
  });
};
