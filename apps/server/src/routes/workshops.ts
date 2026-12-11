import { newId } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess, workshopNotFound, type WorkshopAccess } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { requireStaff } from "../auth/guards.ts";
import { auditActor, type Principal } from "../auth/principal.ts";
import { handlesOf } from "../auth/sessions.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import type { TableRecord } from "../realtime/bridge.ts";
import { cleanName, normalizeEmail } from "../text.ts";
import {
  listTables,
  lockWorkshop,
  MAX_RETENTION_DAYS,
  MAX_TABLES,
  purgeAfterFor,
  SESSION_IDS,
  startOfDay,
  todayUtc,
  WORKSHOP_COLUMNS,
  workshopDto,
  type CallerAccess,
  type MemberRole,
  type WorkshopRow,
} from "../workshops/queries.ts";

const CreateWorkshop = z.strictObject({
  client: z.string({ error: "Enter the client's name as text." }).optional(),
  date: z.iso.date({ error: "Enter the workshop date as YYYY-MM-DD." }).optional(),
  session: z.enum(SESSION_IDS, { error: "Pick one of the session decks." }).optional(),
  tables: z
    .array(z.strictObject({ name: z.string({ error: "Enter each table name as text." }).optional() }), {
      error: "List the tables, each with a name.",
    })
    .min(1, { error: "A workshop needs at least one table." })
    .max(MAX_TABLES, { error: `A workshop can have at most ${MAX_TABLES} tables.` })
    .optional(),
});

const DateOrInstant = z.union([z.iso.datetime({ offset: true }), z.iso.date()], {
  error: "Enter the deletion date as YYYY-MM-DD or an ISO date and time.",
});

const ChangeWorkshop = z.strictObject({
  status: z.enum(["active", "archived"], { error: "The status must be active or archived." }).optional(),
  purgeAfter: DateOrInstant.optional(),
});

/** Workshop dates stay within this century, so every derived date is an ordinary timestamp. */
const SUPPORTED_DATE = /^20\d\d-/;

export function callerAccess(access: WorkshopAccess & { principal: Principal }): CallerAccess {
  return {
    role: access.grant.role,
    tableIds: access.grant.tableIds,
    tableId: access.principal.kind === "guest" ? access.principal.tableId : null,
    viaAdmin: access.viaAdmin,
  };
}

interface ListedRow extends WorkshopRow {
  member_role: MemberRole | null;
  table_ids: string[] | null;
  tables: TableRecord[];
}

export const workshopRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { config, db, bridge } = ctx;

  app.get("/api/workshops", async (request) => {
    const staff = await requireStaff(request);
    const { rows } = await db.query<ListedRow>(
      `SELECT w.id, w.title, w.date, w.status, w.session, w.purge_after, w.purge_after_set, w.created_at, w.updated_at,
              m.role AS member_role, m.table_ids,
              COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'position', t.position)
                                        ORDER BY t.position, t.id)
                          FROM workshop_tables t WHERE t.workshop_id = w.id), '[]'::json) AS tables
         FROM workshops w
         LEFT JOIN LATERAL (
           SELECT role, table_ids FROM workshop_members
            WHERE workshop_id = w.id AND (user_id = $1 OR (user_id IS NULL AND email = $2))
            ORDER BY role = 'facilitator' DESC LIMIT 1
         ) m ON true
        WHERE m.role IS NOT NULL OR $3::boolean
        ORDER BY w.date DESC, w.created_at DESC
        LIMIT 500`,
      [staff.userId, staff.email, staff.isAdmin],
    );
    return {
      workshops: rows.map((row) => {
        // As grantFor decides: administrators act as facilitators everywhere, members by their role.
        const role = staff.isAdmin ? "facilitator" : (row.member_role ?? "facilitator");
        return workshopDto(row, row.tables, {
          role,
          tableIds: role === "scribe" ? (row.table_ids ?? []) : [],
          tableId: null,
          viaAdmin: row.member_role === null,
        });
      }),
    };
  });

  app.post("/api/workshops", async (request, reply) => {
    const staff = await requireStaff(request);
    const body = parseBody(CreateWorkshop, request.body);
    const date = body.date ?? todayUtc();
    if (!SUPPORTED_DATE.test(date)) throw badRequest("invalid_date", "Pick a workshop date in this century.", "date");
    const purgeAfter = purgeAfterFor(date, config.retentionDays);
    if (purgeAfter.getTime() <= Date.now()) {
      throw badRequest(
        "date_too_old",
        `Pick a workshop date within the last ${config.retentionDays} days: older workshop data is deleted.`,
        "date",
      );
    }
    const client = cleanName(body.client ?? "");
    const session = body.session ?? SESSION_IDS[0];
    const tables: TableRecord[] = (body.tables ?? [{}]).map((table, position) => ({
      id: newId("t"),
      name: cleanName(table.name ?? "") || `Table ${position + 1}`,
      position,
    }));
    const id = newId("ws");

    const row = await withTransaction(db, async (tx) => {
      const { rows } = await tx.query<WorkshopRow>(
        `INSERT INTO workshops (id, title, date, session, created_by, purge_after)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${WORKSHOP_COLUMNS}`,
        [id, client, date, session, staff.userId, purgeAfter],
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
      await writeAudit(tx, {
        action: "workshop.created",
        actor: auditActor(staff),
        workshopId: id,
        detail: { tables: tables.length, session },
      });
      return rows[0]!;
    });

    await bridge.onWorkshopCreated({ id, client, date, session, createdAt: row.created_at.toISOString() }, tables);
    reply.code(201);
    return {
      workshop: workshopDto(row, tables, { role: "facilitator", tableIds: [], tableId: null, viaAdmin: false }),
    };
  });

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid);
    const tables = await listTables(db, access.workshop.id);
    return { workshop: workshopDto(access.workshop, tables, callerAccess(access)) };
  });

  app.patch<{ Params: { wid: string } }>("/api/workshops/:wid", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(ChangeWorkshop, request.body);
    const { workshop } = access;

    let purgeAfter: Date | null = null;
    if (body.purgeAfter !== undefined) {
      purgeAfter = /^\d{4}-\d{2}-\d{2}$/.test(body.purgeAfter)
        ? startOfDay(body.purgeAfter)
        : new Date(body.purgeAfter);
      const latest = purgeAfterFor(workshop.date, MAX_RETENTION_DAYS);
      if (purgeAfter.getTime() <= Date.now()) {
        throw badRequest("purge_date_past", "Pick a deletion date in the future.", "purgeAfter");
      }
      if (purgeAfter.getTime() > latest.getTime()) {
        throw badRequest(
          "purge_date_too_late",
          `Workshop data can be kept until ${latest.toISOString().slice(0, 10)} at the latest, ${MAX_RETENTION_DAYS} days after the workshop date.`,
          "purgeAfter",
        );
      }
    }
    const status = body.status !== undefined && body.status !== workshop.status ? body.status : null;
    if (purgeAfter !== null && purgeAfter.getTime() === workshop.purge_after.getTime()) purgeAfter = null;

    let row = workshop;
    if (status !== null || purgeAfter !== null) {
      const updated = await withTransaction(db, async (tx) => {
        const { rows } = await tx.query<WorkshopRow>(
          `UPDATE workshops
              SET status = COALESCE($2, status), purge_after = COALESCE($3, purge_after),
                  purge_after_set = purge_after_set OR $3::timestamptz IS NOT NULL, updated_at = now()
            WHERE id = $1 RETURNING ${WORKSHOP_COLUMNS}`,
          [workshop.id, status, purgeAfter],
        );
        if (!rows[0]) return null;
        const actor = auditActor(access.principal);
        if (status !== null) {
          const action = status === "archived" ? "workshop.archived" : "workshop.reactivated";
          await writeAudit(tx, { action, actor, workshopId: workshop.id });
        }
        if (purgeAfter !== null) {
          await writeAudit(tx, {
            action: "workshop.retention_changed",
            actor,
            workshopId: workshop.id,
            detail: { purgeAfter: purgeAfter.toISOString() },
          });
        }
        return rows[0];
      });
      if (!updated) throw workshopNotFound();
      row = updated;
      if (status !== null) await bridge.onWorkshopStatusChanged(workshop.id, status === "archived");
    }
    const tables = await listTables(db, workshop.id);
    const grant = { ...access.grant, archived: row.status === "archived" };
    return { workshop: workshopDto(row, tables, callerAccess({ ...access, grant, workshop: row })) };
  });

  app.delete<{ Params: { wid: string } }>("/api/workshops/:wid", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const workshopId = access.workshop.id;
    const ended = await withTransaction(db, async (tx) => {
      if ((await lockWorkshop(tx, workshopId)) === null) return null;
      // Guest sessions would go with the workshop anyway; deleting them first tells us whose connections to close.
      const sessions = await tx.query<{ id_hash: Buffer }>(
        "DELETE FROM sessions WHERE workshop_id = $1 RETURNING id_hash",
        [workshopId],
      );
      await tx.query("DELETE FROM workshops WHERE id = $1", [workshopId]);
      // Only the workshop id is recorded: the audit trail outlives the workshop.
      await writeAudit(tx, { action: "workshop.deleted", actor: auditActor(access.principal), workshopId });
      return handlesOf(sessions.rows);
    });
    if (ended === null) throw workshopNotFound();
    await bridge.onSessionsEnded(ended);
    await bridge.onWorkshopDeleted(workshopId);
    return reply.code(204).send();
  });
};
