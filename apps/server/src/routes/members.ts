import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess, workshopNotFound } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { auditActor } from "../auth/principal.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction, type Queryable } from "../db/pool.ts";
import { badRequest, conflict, notFound } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import { normalizeEmail } from "../text.ts";
import { lockWorkshop, MAX_TABLES, type MemberRole } from "../workshops/queries.ts";

const RoleField = z.enum(["facilitator", "scribe"], { error: "The role must be facilitator or scribe." });
const TableIdsField = z
  .array(z.string({ error: "List table ids as text." }), { error: "List the tables as an array of table ids." })
  .max(MAX_TABLES, { error: `A scribe can have at most ${MAX_TABLES} tables.` });

const AddMember = z.strictObject({
  email: z.email({ error: "Enter a valid email address." }).max(320, { error: "Enter a shorter email address." }),
  role: RoleField,
  tableIds: TableIdsField.optional(),
});

const ChangeMember = z.strictObject({
  role: RoleField.optional(),
  tableIds: TableIdsField.optional(),
});

interface MemberRow {
  email: string;
  user_id: string | null;
  name: string | null;
  role: MemberRole;
  table_ids: string[];
  created_at: Date;
}

export interface MemberDto {
  email: string;
  /** Null until the person signs in for the first time. */
  userId: string | null;
  name: string | null;
  role: MemberRole;
  /** The tables a scribe writes; empty for facilitators, who write every table. */
  tableIds: string[];
  /** True until the person signs in and the membership binds to their account. */
  pending: boolean;
  addedAt: string;
}

const toDto = (row: MemberRow): MemberDto => ({
  email: row.email,
  userId: row.user_id,
  name: row.name,
  role: row.role,
  tableIds: row.table_ids,
  pending: row.user_id === null,
  addedAt: row.created_at.toISOString(),
});

const MEMBER_SELECT = `SELECT m.email, m.user_id, u.name, m.role, m.table_ids, m.created_at
                         FROM workshop_members m LEFT JOIN users u ON u.id = m.user_id`;

const memberNotFound = () => notFound("That person is not a member of this workshop.", "member_not_found");
const lastFacilitator = () =>
  conflict("last_facilitator", "A workshop needs at least one facilitator. Add another facilitator first.");

async function getMember(db: Queryable, workshopId: string, email: string): Promise<MemberRow | null> {
  const { rows } = await db.query<MemberRow>(`${MEMBER_SELECT} WHERE m.workshop_id = $1 AND m.email = $2`, [
    workshopId,
    email,
  ]);
  return rows[0] ?? null;
}

async function facilitatorCount(db: Queryable, workshopId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM workshop_members WHERE workshop_id = $1 AND role = 'facilitator'",
    [workshopId],
  );
  return rows[0]!.n;
}

/**
 * The tables a member writes: none for facilitators (they write every table), and at least one existing table for a
 * scribe. Duplicates are dropped.
 */
async function memberTables(
  db: Queryable,
  workshopId: string,
  role: MemberRole,
  tableIds: string[],
): Promise<string[]> {
  if (role === "facilitator") return [];
  const unique = [...new Set(tableIds)];
  if (unique.length === 0) throw badRequest("tables_required", "Pick at least one table for a scribe.", "tableIds");
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM workshop_tables WHERE workshop_id = $1 AND id = ANY($2::text[])",
    [workshopId, unique],
  );
  if (rows.length !== unique.length) {
    throw badRequest("table_not_found", "Pick tables from this workshop.", "tableIds");
  }
  return unique;
}

async function lockMembers(tx: Queryable, workshopId: string): Promise<void> {
  if ((await lockWorkshop(tx, workshopId)) === null) throw workshopNotFound();
}

export const memberRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { db, bridge } = ctx;

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/members", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const { rows } = await db.query<MemberRow>(
      `${MEMBER_SELECT} WHERE m.workshop_id = $1 ORDER BY m.role = 'facilitator' DESC, m.email`,
      [access.workshop.id],
    );
    return { members: rows.map(toDto) };
  });

  app.post<{ Params: { wid: string } }>("/api/workshops/:wid/members", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(AddMember, request.body);
    const workshopId = access.workshop.id;
    const email = normalizeEmail(body.email);
    const member = await withTransaction(db, async (tx) => {
      await lockMembers(tx, workshopId);
      const tableIds = await memberTables(tx, workshopId, body.role, body.tableIds ?? []);
      const addedBy = access.principal.kind === "staff" ? access.principal.userId : null;
      // Someone who has signed in before is bound now; anyone else is bound at their first sign-in.
      const inserted = await tx.query(
        `INSERT INTO workshop_members (workshop_id, email, user_id, role, table_ids, added_by)
         VALUES ($1, $2, (SELECT id FROM users WHERE lower(email) = $2), $3, $4, $5)
         ON CONFLICT (workshop_id, email) DO NOTHING`,
        [workshopId, email, body.role, tableIds, addedBy],
      );
      if (!inserted.rowCount) {
        throw conflict("member_exists", "This person is already a member. Change their role or tables instead.");
      }
      await writeAudit(tx, {
        action: "member.added",
        actor: auditActor(access.principal),
        workshopId,
        detail: { email, role: body.role, tableIds },
      });
      return (await getMember(tx, workshopId, email))!;
    });
    if (member.user_id) await bridge.onMemberAccessChanged(workshopId, member.user_id);
    reply.code(201);
    return { member: toDto(member) };
  });

  app.patch<{ Params: { wid: string; email: string } }>("/api/workshops/:wid/members/:email", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(ChangeMember, request.body);
    const workshopId = access.workshop.id;
    const email = normalizeEmail(request.params.email);
    const { member, changed } = await withTransaction(db, async (tx) => {
      await lockMembers(tx, workshopId);
      const current = await getMember(tx, workshopId, email);
      if (!current) throw memberNotFound();
      const role = body.role ?? current.role;
      const tableIds = await memberTables(tx, workshopId, role, body.tableIds ?? current.table_ids);
      const changed = role !== current.role || tableIds.join("\n") !== current.table_ids.join("\n");
      if (!changed) return { member: current, changed };
      if (current.role === "facilitator" && role !== "facilitator" && (await facilitatorCount(tx, workshopId)) <= 1) {
        throw lastFacilitator();
      }
      await tx.query("UPDATE workshop_members SET role = $3, table_ids = $4 WHERE workshop_id = $1 AND email = $2", [
        workshopId,
        email,
        role,
        tableIds,
      ]);
      await writeAudit(tx, {
        action: "member.changed",
        actor: auditActor(access.principal),
        workshopId,
        detail: { email, role, tableIds },
      });
      return { member: (await getMember(tx, workshopId, email))!, changed };
    });
    if (changed && member.user_id) await bridge.onMemberAccessChanged(workshopId, member.user_id);
    return { member: toDto(member) };
  });

  app.delete<{ Params: { wid: string; email: string } }>(
    "/api/workshops/:wid/members/:email",
    async (request, reply) => {
      const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
      const workshopId = access.workshop.id;
      const email = normalizeEmail(request.params.email);
      const removed = await withTransaction(db, async (tx) => {
        await lockMembers(tx, workshopId);
        const current = await getMember(tx, workshopId, email);
        if (!current) throw memberNotFound();
        if (current.role === "facilitator" && (await facilitatorCount(tx, workshopId)) <= 1) throw lastFacilitator();
        await tx.query("DELETE FROM workshop_members WHERE workshop_id = $1 AND email = $2", [workshopId, email]);
        await writeAudit(tx, {
          action: "member.removed",
          actor: auditActor(access.principal),
          workshopId,
          detail: { email, role: current.role },
        });
        return current;
      });
      if (removed.user_id) await bridge.onMemberAccessChanged(workshopId, removed.user_id);
      return reply.code(204).send();
    },
  );
};
