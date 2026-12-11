import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireGuest } from "../auth/guards.ts";
import { principalDto } from "../auth/principal.ts";
import type { RouteOptions } from "../context.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, forbidden, unauthenticated } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import { presenceIdOf } from "../realtime/auth.ts";
import { cleanDisplayName } from "../text.ts";
import { getWorkshopShared } from "../workshops/queries.ts";

const MeChange = z.strictObject({
  displayName: z.string({ error: "Enter your name as text." }).optional(),
  tableId: z.string({ error: "Pick a table from the list." }).nullable().optional(),
});

export const meRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  // presenceId is the id other devices see for this person in awareness: the web app needs it to show its own
  // person once in presence, however many devices they use.
  app.get("/api/me", async (request) => {
    const principal = principalDto(await request.principal());
    return {
      principal,
      authMode: ctx.config.authMode,
      ...(principal ? { presenceId: presenceIdOf(principal.id) } : {}),
    };
  });

  // Guests change their display name, and participants the table they follow.
  app.patch("/api/me", async (request) => {
    const guest = await requireGuest(request);
    const body = parseBody(MeChange, request.body);
    let displayName = guest.displayName;
    if (body.displayName !== undefined) {
      displayName = cleanDisplayName(body.displayName);
      if (!displayName) throw badRequest("invalid_request", "Enter your name.", "displayName");
    }
    const wantsTable = body.tableId !== undefined && body.tableId !== guest.tableId;
    if (wantsTable && guest.role === "scribe") {
      throw forbidden("Scribes stay with the table their code is for. Ask the facilitator for another code.");
    }
    const newTableId = wantsTable ? (body.tableId ?? null) : null;
    const tableId = await withTransaction(ctx.db, async (tx) => {
      // Locked like a table deletion locks it, so a participant cannot pick a table that is being removed.
      if (!(await getWorkshopShared(tx, guest.workshopId))) throw unauthenticated();
      if (newTableId !== null) {
        const { rowCount } = await tx.query("SELECT 1 FROM workshop_tables WHERE workshop_id = $1 AND id = $2", [
          guest.workshopId,
          newTableId,
        ]);
        if (!rowCount) throw badRequest("table_not_found", "Pick one of the tables in this workshop.", "tableId");
      }
      // The table is only written when it changes: the session's current value may have been cleared meanwhile by a
      // table deletion, and must not be written back.
      const { rows } = await tx.query<{ table_id: string | null }>(
        `UPDATE sessions SET display_name = $2, table_id = CASE WHEN $3::boolean THEN $4::text ELSE table_id END
          WHERE id_hash = $1 AND expires_at > now() RETURNING table_id`,
        [guest.sessionIdHash, displayName, wantsTable, newTableId],
      );
      if (!rows[0]) throw unauthenticated();
      return rows[0].table_id;
    });
    // Open realtime connections show the new name and table from their next awareness update.
    ctx.realtime?.sessionChanged(guest.sessionHandle, { displayName, tableId });
    return { principal: principalDto({ ...guest, displayName, tableId }) };
  });
};
