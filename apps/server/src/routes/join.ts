import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { writeAudit } from "../audit.ts";
import { guestPrincipalId, principalDto } from "../auth/principal.ts";
import { issueSessionCookie } from "../auth/request-principal.ts";
import { createGuestSession, deleteSession } from "../auth/sessions.ts";
import type { RouteOptions } from "../context.ts";
import { normalizeJoinCode, sessionIdHash } from "../crypto.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, errorBody, HttpError } from "../http/errors.ts";
import { addressKey, FailedLookups, type RequestLimits } from "../http/rate-limits.ts";
import { parseBody } from "../http/validate.ts";
import { cleanDisplayName } from "../text.ts";
import { codeNotFound, codeState, findCode, roleForKind, unusableCode, type CodeKind } from "../workshops/codes.ts";
import { getWorkshop, getWorkshopShared, listTables } from "../workshops/queries.ts";

const CodeField = z.string({ error: "Enter the code from the facilitator." });

const Preview = z.strictObject({ code: CodeField });

const Join = z.strictObject({
  code: CodeField,
  displayName: z.string({ error: "Enter your name." }),
  tableId: z.string({ error: "Pick a table from the list." }).nullable().optional(),
});

const invalidCode = () =>
  badRequest("invalid_code", "A code has eight letters and digits, like ABCD-2345. Check it and try again.", "code");

/** Lookups that count toward the failed-code limit: a code that does not exist, or input that is not a code. */
const FAILED_LOOKUPS = new Set(["code_not_found", "invalid_code"]);

interface ClaimedCode {
  id: string;
  workshop_id: string;
  kind: CodeKind;
  table_id: string | null;
  expires_at: Date;
}

export const joinRoutes: FastifyPluginAsync<RouteOptions & { limits: RequestLimits }> = async (
  app,
  { ctx, limits },
) => {
  const { config, db, bridge } = ctx;
  // Preview and join share one budget per address.
  const routeConfig = { onRequest: limits.perAddress(limits.settings.join) };
  const failures = new FailedLookups(
    limits.settings.failedJoins,
    limits.settings.failedJoinsAlarm,
    limits.now,
    (count) =>
      app.log.warn(
        { failedLookups: count },
        "Many failed code lookups across the server: each address gets a few tries a window, and one more for each join",
      ),
  );

  /**
   * Runs a join handler unless this address has used up its failed lookups, and counts the lookups that fail. The
   * check comes first, so a blocked address learns nothing about the code it sent.
   */
  async function counted<T>(request: FastifyRequest, reply: FastifyReply, handler: () => Promise<T>) {
    const address = addressKey(request.ip);
    const blockedFor = failures.blockedFor(address);
    if (blockedFor > 0) {
      return reply
        .code(429)
        .header("retry-after", String(Math.ceil(blockedFor / 1000)))
        .send(
          errorBody(
            "too_many_attempts",
            "Too many tries with codes that didn't work. Wait a few minutes, then try again.",
          ),
        );
    }
    try {
      const result = await handler();
      // A successful join earns its address room for its neighbors' typos.
      if (reply.statusCode === 201) failures.recordJoin(address);
      return result;
    } catch (err) {
      if (err instanceof HttpError && FAILED_LOOKUPS.has(err.code)) failures.recordFailure(address);
      throw err;
    }
  }

  // What the join page shows before someone gives their name: the workshop, the role, and the tables.
  app.post("/api/join/preview", routeConfig, (request, reply) => counted(request, reply, () => preview(request)));

  async function preview(request: FastifyRequest) {
    const body = parseBody(Preview, request.body);
    const normalized = normalizeJoinCode(body.code);
    if (!normalized) throw invalidCode();
    const code = await findCode(db, config.keys, normalized);
    if (!code) throw codeNotFound();
    const state = codeState(code);
    if (state !== "active") throw unusableCode(state);
    const workshop = await getWorkshop(db, code.workshop_id);
    if (!workshop) throw codeNotFound();
    const tables = await listTables(db, workshop.id);
    return {
      workshop: { id: workshop.id, title: workshop.title, date: workshop.date, status: workshop.status },
      kind: code.kind,
      role: roleForKind(code.kind),
      tableId: code.table_id,
      tables: tables.map(({ id, name }) => ({ id, name })),
    };
  }

  app.post("/api/join", routeConfig, (request, reply) => counted(request, reply, () => join(request, reply)));

  async function join(request: FastifyRequest, reply: FastifyReply) {
    const body = parseBody(Join, request.body);
    const normalized = normalizeJoinCode(body.code);
    if (!normalized) throw invalidCode();
    const displayName = cleanDisplayName(body.displayName);
    if (!displayName) throw badRequest("invalid_request", "Enter your name.", "displayName");
    const previousToken = request.sessionToken();

    const { session, ended, code, tableId, workshop } = await withTransaction(db, async (tx) => {
      const found = await findCode(tx, config.keys, normalized);
      if (!found) throw codeNotFound();
      // The workshop is locked before the code, in the order deletions take them, so a join that races the deletion
      // of its workshop or table waits for it instead of deadlocking, and then finds the code gone.
      const workshop = await getWorkshopShared(tx, found.workshop_id);
      if (!workshop) throw codeNotFound();
      // One conditional update claims a use, so concurrent joins can never pass the use cap.
      const claimed = await tx.query<ClaimedCode>(
        `UPDATE join_codes SET uses = uses + 1
          WHERE id = $1 AND revoked_at IS NULL AND expires_at > now() AND (max_uses IS NULL OR uses < max_uses)
          RETURNING id, workshop_id, kind, table_id, expires_at`,
        [found.id],
      );
      const code = claimed.rows[0];
      if (!code) {
        const current = await findCode(tx, config.keys, normalized);
        if (!current) throw codeNotFound();
        const state = codeState(current);
        // An active code that failed the claim lost a race for its last use.
        throw unusableCode(state === "active" ? "used_up" : state);
      }

      let tableId: string | null;
      if (code.kind === "scribe") {
        if (body.tableId != null && body.tableId !== code.table_id) {
          throw badRequest(
            "wrong_table",
            "This code is for another table. Ask the facilitator for your table's code.",
            "tableId",
          );
        }
        tableId = code.table_id;
      } else {
        tableId = body.tableId ?? null;
        if (tableId !== null) {
          const table = await tx.query("SELECT 1 FROM workshop_tables WHERE workshop_id = $1 AND id = $2", [
            code.workshop_id,
            tableId,
          ]);
          if (!table.rowCount)
            throw badRequest("table_not_found", "Pick one of the tables in this workshop.", "tableId");
        }
      }

      // Joining replaces whatever session this browser had, staff or guest.
      const ended = previousToken ? await deleteSession(tx, sessionIdHash(previousToken)) : null;
      const role = roleForKind(code.kind);
      const session = await createGuestSession(tx, {
        workshopId: code.workshop_id,
        role,
        tableId,
        displayName,
        joinCodeId: code.id,
        expiresAt: code.expires_at,
      });
      await writeAudit(tx, {
        action: "guest.joined",
        actor: { kind: "guest", joinCodeId: code.id, role },
        workshopId: code.workshop_id,
        detail: { codeId: code.id, kind: code.kind, tableId },
      });
      return { session, ended, code, tableId, workshop };
    });

    if (ended) await bridge.onSessionsEnded([ended]);
    issueSessionCookie(request, reply, config, session);
    reply.code(201);
    const role = roleForKind(code.kind);
    return {
      principal: principalDto({
        kind: "guest",
        id: guestPrincipalId(session.handle),
        workshopId: code.workshop_id,
        role,
        tableId,
        displayName,
        joinCodeId: code.id,
        sessionHandle: session.handle,
        sessionIdHash: session.idHash,
        expiresAt: session.expiresAt,
      }),
      workshop: { id: workshop.id, title: workshop.title, date: workshop.date, status: workshop.status },
    };
  }
};
