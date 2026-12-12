import { cleanText, LIMITS, newId, nowIso, writeSuggestion, type Suggestion } from "@gt/model";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requireWorkshopAccess } from "../access.ts";
import type { RouteOptions } from "../context.ts";
import { badRequest, conflict, DocumentFull, forbidden, WorkshopFull } from "../http/errors.ts";
import { Buckets, refuse, type RequestLimits } from "../http/rate-limits.ts";
import { parseBody } from "../http/validate.ts";
import { SERVER_WRITE_RESERVE } from "../realtime/cost.ts";
import { listTables } from "../workshops/queries.ts";
import { tableNotFound } from "./tables.ts";

const SendSuggestion = z.strictObject({
  tableId: z.string({ error: "Pick the table to send your question or idea to." }),
  kind: z.enum(["find-out", "parked"], { error: "Send a question to find out or an idea for the parking lot." }),
  text: z.string({ error: "Write your question or idea as text." }),
});

const notYourTable = () => forbidden("You can send questions and ideas to your own table only.", "not_your_table");

export const suggestionRoutes: FastifyPluginAsync<RouteOptions & { limits: RequestLimits }> = async (
  app,
  { ctx, limits },
) => {
  const { db, documents } = ctx;
  // Each session has its own budget, but anyone with the room code can make more sessions: the table's own budget
  // bounds what they all send together, from any number of addresses.
  const perTable = new Buckets(limits.settings.tableSuggestions, limits.now);

  // A suggestion for a table's scribes, written into the table's private document: participants cannot read it back,
  // and the scribes see it arrive live.
  app.post<{ Params: { wid: string } }>(
    "/api/workshops/:wid/suggestions",
    { onRequest: limits.perSession(limits.settings.suggestions) },
    async (request, reply) => {
      const access = await requireWorkshopAccess(ctx, request, request.params.wid);
      const { grant, principal } = access;
      const body = parseBody(SendSuggestion, request.body);
      if (grant.archived) {
        throw conflict(
          "workshop_archived",
          "This workshop is archived, so it doesn't take questions or ideas anymore.",
        );
      }
      const text = cleanText(body.text, LIMITS.text);
      if (!text) throw badRequest("invalid_request", "Write your question or idea before you send it.", "text");
      const tables = await listTables(db, grant.workshopId);
      if (!tables.some((t) => t.id === body.tableId)) throw tableNotFound();
      if (grant.role === "participant" && (principal.kind !== "guest" || principal.tableId !== body.tableId)) {
        throw notYourTable();
      }
      if (grant.role === "scribe" && !grant.tableIds.includes(body.tableId)) throw notYourTable();
      const wait = perTable.take(`${grant.workshopId}:${body.tableId}`);
      if (wait > 0) {
        return refuse(
          reply,
          wait,
          "This table has had a lot of questions and ideas just now. Wait a minute and try again.",
        );
      }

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
      let written: boolean;
      try {
        // A suggestion never takes the table's private document over its cost budget, and leaves the workshop's
        // notes their room under its bounds.
        written = await documents.write(
          { kind: "private", workshopId: grant.workshopId, tableId: body.tableId },
          (doc) => writeSuggestion(doc, suggestion),
          { needs: SERVER_WRITE_RESERVE, leave: ctx.bounds.notesRoom },
        );
      } catch (err) {
        if (err instanceof DocumentFull) {
          throw new DocumentFull(
            err.doc,
            err.cost,
            "This table can't take more questions or ideas: it holds as much as one table can.",
          );
        }
        if (err instanceof WorkshopFull) {
          throw new WorkshopFull(
            err.doc,
            "This workshop can't take more questions or ideas: it holds as much as one workshop can.",
          );
        }
        throw err;
      }
      if (!written) throw tableNotFound();
      reply.code(201);
      const { id, kind, at, status } = suggestion;
      return { suggestion: { id, kind, text, at, status } };
    },
  );
};
