import { docName, isId, newId, tableDocRefs } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess, workshopNotFound } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { auditActor } from "../auth/principal.ts";
import { handlesOf } from "../auth/sessions.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction, type Queryable } from "../db/pool.ts";
import { badRequest, conflict, notFound } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import type { TableRecord } from "../realtime/bridge.ts";
import { cleanName } from "../text.ts";
import { listTables, lockWorkshop, MAX_TABLES } from "../workshops/queries.ts";

const AddTable = z.strictObject({
  id: z.string({ error: "Send the table id as text." }).optional(),
  name: z.string({ error: "Enter the table name as text." }).optional(),
});

const ChangeTable = z.strictObject({
  name: z.string({ error: "Enter the table name as text." }).optional(),
  position: z
    .int({ error: "The position must be a whole number." })
    .min(0, { error: "The position must be 0 or more." })
    .optional(),
});

export const tableNotFound = () => notFound("That table is not in this workshop.", "table_not_found");

/**
 * Locks the workshop for a change to its tables. An archived workshop is read-only, and the tables registry is part
 * of what everyone reads.
 */
async function lockForTableChange(tx: Queryable, workshopId: string): Promise<void> {
  const status = await lockWorkshop(tx, workshopId);
  if (status === null) throw workshopNotFound();
  if (status === "archived")
    throw conflict("workshop_archived", "This workshop is archived. Reactivate it to change its tables.");
}

/** The names of a table's documents, deleted with the table. */
const tableDocNames = (workshopId: string, tableId: string) => tableDocRefs(workshopId, tableId).map(docName);

export const tableRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { db, bridge } = ctx;

  app.post<{ Params: { wid: string } }>("/api/workshops/:wid/tables", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(AddTable, request.body);
    if (body.id !== undefined && !isId(body.id)) {
      throw badRequest(
        "invalid_table_id",
        "A table id uses letters, digits, dashes, and underscores, up to 64 characters.",
        "id",
      );
    }
    const workshopId = access.workshop.id;
    const table = await withTransaction(db, async (tx) => {
      await lockForTableChange(tx, workshopId);
      const { rows } = await tx.query<{ count: number; next: number }>(
        `SELECT count(*)::int AS count, COALESCE(max(position) + 1, 0)::int AS next
           FROM workshop_tables WHERE workshop_id = $1`,
        [workshopId],
      );
      const { count, next } = rows[0]!;
      if (count >= MAX_TABLES) throw conflict("too_many_tables", `A workshop can have at most ${MAX_TABLES} tables.`);
      const id = body.id ?? newId("t");
      const name = cleanName(body.name ?? "") || `Table ${count + 1}`;
      const inserted = await tx.query<TableRecord>(
        `INSERT INTO workshop_tables (workshop_id, id, name, position) VALUES ($1, $2, $3, $4)
         ON CONFLICT (workshop_id, id) DO NOTHING RETURNING id, name, position`,
        [workshopId, id, name, next],
      );
      if (!inserted.rows[0]) throw conflict("table_exists", "This workshop already has a table with that id.");
      await writeAudit(tx, {
        action: "table.added",
        actor: auditActor(access.principal),
        workshopId,
        detail: { tableId: id },
      });
      return inserted.rows[0];
    });
    await bridge.onTablesChanged(workshopId);
    reply.code(201);
    return { table, tables: await listTables(db, workshopId) };
  });

  app.patch<{ Params: { wid: string; tid: string } }>("/api/workshops/:wid/tables/:tid", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(ChangeTable, request.body);
    const workshopId = access.workshop.id;
    const tableId = request.params.tid;
    const changed = await withTransaction(db, async (tx) => {
      await lockForTableChange(tx, workshopId);
      const tables = await listTables(tx, workshopId);
      const index = tables.findIndex((t) => t.id === tableId);
      const table = tables[index];
      if (!table) throw tableNotFound();
      let changed = false;
      if (body.name !== undefined) {
        const name = cleanName(body.name);
        if (!name) throw badRequest("invalid_request", "Enter a table name.", "name");
        if (name !== table.name) {
          await tx.query("UPDATE workshop_tables SET name = $3 WHERE workshop_id = $1 AND id = $2", [
            workshopId,
            tableId,
            name,
          ]);
          changed = true;
        }
      }
      if (body.position !== undefined) {
        const target = Math.min(body.position, tables.length - 1);
        if (target !== index) {
          // Renumber every table 0..n-1 in the new order. The position key is deferred, so the swap is safe.
          const order = tables.filter((t) => t.id !== tableId);
          order.splice(target, 0, table);
          await tx.query(
            `UPDATE workshop_tables AS t SET position = u.position
               FROM unnest($2::text[], $3::int[]) AS u(id, position)
              WHERE t.workshop_id = $1 AND t.id = u.id AND t.position <> u.position`,
            [workshopId, order.map((t) => t.id), order.map((_, i) => i)],
          );
          changed = true;
        }
      }
      return changed;
    });
    if (changed) await bridge.onTablesChanged(workshopId);
    const tables = await listTables(db, workshopId);
    return { table: tables.find((t) => t.id === tableId) ?? null, tables };
  });

  app.delete<{ Params: { wid: string; tid: string } }>("/api/workshops/:wid/tables/:tid", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const workshopId = access.workshop.id;
    const tableId = request.params.tid;
    if (!isId(tableId)) throw tableNotFound();
    const docNames = tableDocNames(workshopId, tableId);

    const { ended, members, stored } = await withTransaction(db, async (tx) => {
      await lockForTableChange(tx, workshopId);
      const tables = await listTables(tx, workshopId);
      const table = tables.find((t) => t.id === tableId);
      if (!table) throw tableNotFound();
      if (tables.length === 1) throw conflict("last_table", "A workshop needs at least one table.");

      // Scribe sessions for this table end; participants following it go back to choosing a table.
      const sessions = await tx.query<{ id_hash: Buffer }>(
        `DELETE FROM sessions
          WHERE workshop_id = $1 AND kind = 'guest'
            AND ((role = 'scribe' AND table_id = $2)
                 OR join_code_id IN (SELECT id FROM join_codes WHERE workshop_id = $1 AND table_id = $2))
          RETURNING id_hash`,
        [workshopId, tableId],
      );
      await tx.query(
        "UPDATE sessions SET table_id = NULL WHERE workshop_id = $1 AND kind = 'guest' AND table_id = $2",
        [workshopId, tableId],
      );
      const members = await tx.query<{ user_id: string | null }>(
        `UPDATE workshop_members SET table_ids = array_remove(table_ids, $2)
          WHERE workshop_id = $1 AND $2 = ANY(table_ids) RETURNING user_id`,
        [workshopId, tableId],
      );
      // The table's scribe codes go with it (foreign key cascade).
      await tx.query("DELETE FROM workshop_tables WHERE workshop_id = $1 AND id = $2", [workshopId, tableId]);
      await tx.query("UPDATE workshop_tables SET position = position - 1 WHERE workshop_id = $1 AND position > $2", [
        workshopId,
        table.position,
      ]);
      // The rows as they go: the realtime server reads from them which notes had just been moved to this table.
      const rows = await tx.query<{ name: string; state: Buffer }>(
        "DELETE FROM documents WHERE name = ANY($1) RETURNING name, state",
        [docNames],
      );
      await writeAudit(tx, {
        action: "table.removed",
        actor: auditActor(access.principal),
        workshopId,
        detail: { tableId, scribeSessionsEnded: sessions.rowCount ?? 0 },
      });
      return {
        ended: handlesOf(sessions.rows),
        members: members.rows.map((m) => m.user_id).filter((id): id is string => id !== null),
        stored: new Map<string, Uint8Array>(rows.rows.map((row) => [row.name, row.state])),
      };
    });

    await bridge.onSessionsEnded(ended);
    await bridge.onTableDeleted(workshopId, tableId, stored);
    // A document store that raced the deletion could have written a row back; the hook has unloaded the documents.
    await db
      .query("DELETE FROM documents WHERE name = ANY($1)", [docNames])
      .catch((err: unknown) => request.log.error({ err }, "Could not clear the documents of a deleted table"));
    await bridge.onTablesChanged(workshopId);
    for (const userId of members) await bridge.onMemberAccessChanged(workshopId, userId);
    return reply.code(204).send();
  });
};
