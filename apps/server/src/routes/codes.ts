import { isId, newId } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess, workshopNotFound } from "../access.ts";
import { writeAudit } from "../audit.ts";
import { auditActor } from "../auth/principal.ts";
import { handlesOf } from "../auth/sessions.ts";
import type { RouteOptions } from "../context.ts";
import { generateJoinCode, joinCodeHmac, joinCodeLookupKeys, sealJoinCode } from "../crypto.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, conflict, notFound } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import { cleanName } from "../text.ts";
import { CODE_COLUMNS, codeDto, type CodeRow } from "../workshops/codes.ts";
import { getWorkshopForUpdate, getWorkshopShared } from "../workshops/queries.ts";

const HOUR_MS = 60 * 60 * 1000;
/** Codes that can still be used, per workshop. Enough for every table several times over. */
const MAX_LIVE_CODES = 200;
const MAX_USES_LIMIT = 10_000;
/** A new code is retried this many times if it collides with an existing one (about 1 in 10^11 per try). */
const GENERATE_ATTEMPTS = 5;

const CreateCode = z.strictObject({
  kind: z.enum(["room", "scribe"], { error: "The kind must be room or scribe." }),
  tableId: z.string({ error: "Pick a table from the list." }).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true, error: "Enter the expiry as an ISO date and time." }).optional(),
  maxUses: z
    .int({ error: "The use limit must be a whole number." })
    .min(1, { error: "The use limit must be at least 1." })
    .max(MAX_USES_LIMIT, { error: `The use limit can be at most ${MAX_USES_LIMIT.toLocaleString("en-US")}.` })
    .nullable()
    .optional(),
  label: z.string({ error: "Enter the label as text." }).optional(),
});

/** Facilitator-facing: the code id is not one of this workshop's codes. */
const managedCodeNotFound = () => notFound("That code is not in this workshop.", "code_not_found");

export const codeRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { config, db, bridge } = ctx;
  const ring = config.keys;

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/codes", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const { rows } = await db.query<CodeRow>(
      `SELECT ${CODE_COLUMNS} FROM join_codes WHERE workshop_id = $1 ORDER BY created_at DESC, id`,
      [access.workshop.id],
    );
    const now = new Date();
    const codes = rows.map((row) => codeDto(row, ring, config.appOrigin, now));
    const unreadable = codes.filter((c) => c.code === null).length;
    if (unreadable) request.log.warn({ unreadable }, "Join codes sealed under a retired secret cannot be shown");
    return { codes };
  });

  app.post<{ Params: { wid: string } }>("/api/workshops/:wid/codes", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const body = parseBody(CreateCode, request.body);
    const workshop = access.workshop;
    const tableId = body.tableId ?? null;
    if (body.kind === "scribe" && tableId === null) {
      throw badRequest("table_required", "Pick the table this scribe code is for.", "tableId");
    }
    if (body.kind === "room" && tableId !== null) {
      throw badRequest("invalid_request", "A room code is for everyone in the room, so it has no table.", "tableId");
    }

    const now = Date.now();
    const latest = workshop.purge_after.getTime();
    let expiresAt: Date;
    if (body.expiresAt === undefined) {
      // A code never outlives the workshop's data.
      expiresAt = new Date(Math.min(now + config.codeTtlHours * HOUR_MS, latest));
    } else {
      expiresAt = new Date(body.expiresAt);
      if (expiresAt.getTime() <= now) throw badRequest("invalid_request", "Pick an expiry in the future.", "expiresAt");
      if (expiresAt.getTime() > latest) {
        throw badRequest(
          "expires_after_purge",
          `A code cannot outlive the workshop's data, which is deleted on ${workshop.purge_after.toISOString().slice(0, 10)}. Pick an earlier expiry.`,
          "expiresAt",
        );
      }
    }
    const label = cleanName(body.label ?? "") || null;

    const row = await withTransaction(db, async (tx) => {
      // Locked first, like the deletions this could race (see getWorkshopShared), and against other code creations,
      // so the live codes are counted and the new one added without another creation in between.
      if (!(await getWorkshopForUpdate(tx, workshop.id))) throw workshopNotFound();
      if (tableId !== null) {
        const table = isId(tableId)
          ? await tx.query("SELECT 1 FROM workshop_tables WHERE workshop_id = $1 AND id = $2", [workshop.id, tableId])
          : null;
        if (!table?.rowCount)
          throw badRequest("table_not_found", "Pick one of the tables in this workshop.", "tableId");
      }
      const live = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM join_codes
          WHERE workshop_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
        [workshop.id],
      );
      if (live.rows[0]!.n >= MAX_LIVE_CODES) {
        throw conflict(
          "too_many_codes",
          `A workshop can have ${MAX_LIVE_CODES} live codes. Revoke codes you no longer need.`,
        );
      }
      const id = newId("c");
      for (let attempt = 0; attempt < GENERATE_ATTEMPTS; attempt++) {
        const plain = generateJoinCode();
        // During a secret rotation a code can also be stored under the previous key: check both.
        const taken = await tx.query("SELECT 1 FROM join_codes WHERE code_hmac = ANY($1::bytea[])", [
          joinCodeLookupKeys(ring, plain),
        ]);
        if (taken.rowCount) continue;
        const inserted = await tx.query<CodeRow>(
          `INSERT INTO join_codes (id, workshop_id, kind, table_id, code_hmac, code_enc, label, expires_at, max_uses, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (code_hmac) DO NOTHING
           RETURNING ${CODE_COLUMNS}`,
          [
            id,
            workshop.id,
            body.kind,
            tableId,
            joinCodeHmac(ring, plain),
            sealJoinCode(ring, id, plain),
            label,
            expiresAt,
            body.maxUses ?? null,
            access.principal.kind === "staff" ? access.principal.userId : null,
          ],
        );
        const row = inserted.rows[0];
        if (!row) continue;
        await writeAudit(tx, {
          action: "code.created",
          actor: auditActor(access.principal),
          workshopId: workshop.id,
          detail: {
            codeId: id,
            kind: body.kind,
            tableId,
            maxUses: body.maxUses ?? null,
            expiresAt: expiresAt.toISOString(),
          },
        });
        return row;
      }
      throw new Error("Could not generate an unused join code");
    });
    reply.code(201);
    return { code: codeDto(row, ring, config.appOrigin) };
  });

  app.delete<{ Params: { wid: string; cid: string } }>("/api/workshops/:wid/codes/:cid", async (request, reply) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const workshopId = access.workshop.id;
    const codeId = request.params.cid;
    if (!isId(codeId)) throw managedCodeNotFound();
    const ended = await withTransaction(db, async (tx) => {
      // Workshop first, then the code and its sessions: the order deletions use (see getWorkshopShared).
      if (!(await getWorkshopShared(tx, workshopId))) throw workshopNotFound();
      const { rows } = await tx.query<{ revoked_at: Date | null }>(
        "SELECT revoked_at FROM join_codes WHERE workshop_id = $1 AND id = $2 FOR UPDATE",
        [workshopId, codeId],
      );
      const code = rows[0];
      if (!code) throw managedCodeNotFound();
      if (code.revoked_at === null) {
        await tx.query("UPDATE join_codes SET revoked_at = now() WHERE id = $1", [codeId]);
        await writeAudit(tx, {
          action: "code.revoked",
          actor: auditActor(access.principal),
          workshopId,
          detail: { codeId },
        });
      }
      // Revoking again is harmless and also ends any session that outlived an earlier revocation.
      const sessions = await tx.query<{ id_hash: Buffer }>(
        "DELETE FROM sessions WHERE join_code_id = $1 RETURNING id_hash",
        [codeId],
      );
      return handlesOf(sessions.rows);
    });
    await bridge.onSessionsEnded(ended);
    return reply.code(204).send();
  });
};
