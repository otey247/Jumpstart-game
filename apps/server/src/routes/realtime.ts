import { readableDocs, type Grant } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { requireWorkshopAccess } from "../access.ts";
import type { RouteOptions } from "../context.ts";
import { issueRealtimeToken } from "../realtime/token.ts";
import { listTables } from "../workshops/queries.ts";

/** Tables a grant may write before archiving applies (the `tables` claim of the realtime token). */
export function writableTables(grant: Grant, tableIds: readonly string[]): string[] {
  if (grant.role === "facilitator") return [...tableIds];
  if (grant.role === "scribe") return tableIds.filter((id) => grant.tableIds.includes(id));
  return [];
}

export const realtimeRoutes: FastifyPluginAsync<RouteOptions> = async (app, { ctx }) => {
  const { config, db, bridge } = ctx;

  // A short-lived token for the realtime connection, and the documents this caller opens with their access.
  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/realtime-token", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid);
    const { grant, principal } = access;
    const tableIds = (await listTables(db, grant.workshopId)).map((t) => t.id);
    const { token, expiresAt } = await issueRealtimeToken(config.keys, {
      sub: principal.id,
      sid: principal.sessionHandle,
      wid: grant.workshopId,
      role: grant.role,
      tables: writableTables(grant, tableIds),
    });
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      grant,
      docs: readableDocs(grant, tableIds).map(({ name, access, ref }) => ({ name, access, ref })),
    };
  });

  app.get<{ Params: { wid: string } }>("/api/workshops/:wid/presence", async (request) => {
    const access = await requireWorkshopAccess(ctx, request, request.params.wid, "facilitator");
    return { presence: await bridge.presence(access.workshop.id) };
  });
};
