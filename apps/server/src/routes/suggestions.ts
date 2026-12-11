import { cleanText, LIMITS, newId, nowIso, writeSuggestion, type Suggestion } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess } from "../access.ts";
import type { RouteOptions } from "../context.ts";
import { badRequest, conflict, forbidden } from "../http/errors.ts";
import { sessionRateLimitKey, type RateLimitSettings } from "../http/security.ts";
import { parseBody } from "../http/validate.ts";
import { listTables } from "../workshops/queries.ts";
import { tableNotFound } from "./tables.ts";

const SendSuggestion = z.strictObject({
  tableId: z.string({ error: "Pick the table the suggestion is for." }),
  kind: z.enum(["find-out", "parked"], { error: "A suggestion is something to find out or a parked idea." }),
  text: z.string({ error: "Write the suggestion as text." }),
});

const notYourTable = () => forbidden("You can send suggestions to your own table only.", "not_your_table");

export const suggestionRoutes: FastifyPluginAsync<RouteOptions & { limits: RateLimitSettings }> = async (
  app,
  { ctx, limits },
) => {
  const { db, documents } = ctx;

  // A suggestion for a table's scribes, written into the table's private document: participants cannot read it back,
  // and the scribes see it arrive live.
  app.post<{ Params: { wid: string } }>(
    "/api/workshops/:wid/suggestions",
    { config: { rateLimit: { ...limits.suggestions, keyGenerator: sessionRateLimitKey } } },
    async (request, reply) => {
      const access = await requireWorkshopAccess(ctx, request, request.params.wid);
      const { grant, principal } = access;
      const body = parseBody(SendSuggestion, request.body);
      if (grant.archived) {
        throw conflict("workshop_archived", "This workshop is archived, so it doesn't take suggestions anymore.");
      }
      const text = cleanText(body.text, LIMITS.text);
      if (!text) throw badRequest("invalid_request", "Write the suggestion before you send it.", "text");
      const tables = await listTables(db, grant.workshopId);
      if (!tables.some((t) => t.id === body.tableId)) throw tableNotFound();
      if (grant.role === "participant" && (principal.kind !== "guest" || principal.tableId !== body.tableId)) {
        throw notYourTable();
      }
      if (grant.role === "scribe" && !grant.tableIds.includes(body.tableId)) throw notYourTable();

      const suggestion: Suggestion = {
        id: newId("sg"),
        kind: body.kind,
        text,
        name: principal.kind === "guest" ? principal.displayName : principal.name,
        at: nowIso(),
        status: "new",
        entryId: null,
        decidedBy: "",
        decidedAt: "",
      };
      const written = await documents.write(
        { kind: "private", workshopId: grant.workshopId, tableId: body.tableId },
        (doc) => writeSuggestion(doc, suggestion),
      );
      if (!written) throw tableNotFound();
      reply.code(201);
      const { id, kind, at, status } = suggestion;
      return { suggestion: { id, kind, text, at, status } };
    },
  );
};
