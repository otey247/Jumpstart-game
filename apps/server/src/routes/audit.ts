import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess } from "../access.ts";
import type { RouteOptions } from "../context.ts";
import { parseQuery } from "../http/validate.ts";

const AuditQuery = z.object({
  limit: z.coerce
    .number({ error: "The limit must be a whole number." })
    .int({ error: "The limit must be a whole number." })
    .min(1, { error: "The limit must be at least 1." })
    .max(500, { error: "The limit can be at most 500." })
    .default(100),
  /** Paging: events older than this event id. */
  before: z.coerce
    .number({ error: "Send the id of the last event you have." })
    .int({ error: "Send the id of the last event you have." })
    .positive({ error: "Send the id of the last event you have." })
    .optional(),
});

interface AuditRow {
  id: string;
  at: Date;
  actor_kind: "staff" | "guest" | "system" | null;
  actor_id: string | null;
  actor_label: string | null;
  action: string;
  detail: Record<string, unknown>;
}

export const auditRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/audit", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    const query = parseQuery(AuditQuery, request.query);
    const { rows } = await ctx.db.query<AuditRow>(
      `SELECT id, at, actor_kind, actor_id, actor_label, action, detail FROM audit_events
        WHERE workshop_id = $1 AND ($2::bigint IS NULL OR id < $2)
        ORDER BY id DESC LIMIT $3`,
      [access.workshop.id, query.before ?? null, query.limit],
    );
    const events = rows.map((row) => ({
      id: Number(row.id),
      at: row.at.toISOString(),
      actorKind: row.actor_kind,
      actorId: row.actor_id,
      actorLabel: row.actor_label,
      action: row.action,
      detail: row.detail,
    }));
    // A full page may have more behind it; pass the last id back as `before` for the next page.
    const nextBefore = events.length === query.limit ? events[events.length - 1]!.id : null;
    return { events, nextBefore };
  });
};
