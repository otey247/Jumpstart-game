import type { FastifyReply, FastifyRequest } from "fastify";
import { writeAudit } from "../audit.ts";
import type { AppContext } from "../context.ts";
import { sessionIdHash } from "../crypto.ts";
import { withTransaction } from "../db/pool.ts";
import { staffPrincipalId, type StaffPrincipal } from "./principal.ts";
import { issueSessionCookie } from "./request-principal.ts";
import { createStaffSession, deleteSession } from "./sessions.ts";
import { bindPendingMemberships, upsertDevUser, upsertOidcUser, type UserRecord } from "./users.ts";

export type SignInMethod = "oidc" | "dev";

export interface StaffIdentity {
  email: string;
  /** Null for the development sign-in when no name was given. */
  name: string | null;
  /** Set for OIDC sign-in. */
  oidc: { issuer: string; subject: string } | null;
}

/**
 * Completes a staff sign-in: upserts the user, keeps the admin flag in step with ADMIN_EMAILS, binds memberships
 * waiting for this email, and starts a session. Any session this browser already had (staff or guest) ends, so a
 * session id is never carried across a sign-in.
 */
export async function signInStaff(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  identity: StaffIdentity,
  method: SignInMethod,
): Promise<StaffPrincipal> {
  const isAdmin = ctx.config.adminEmails.includes(identity.email);
  const previousToken = request.sessionToken();
  const { user, session, ended } = await withTransaction(ctx.db, async (tx) => {
    // The old session goes first. A workshop deletion locks that workshop's guest sessions before its memberships, so
    // taking them in the same order here means the two can wait for each other but never deadlock.
    const ended = previousToken ? await deleteSession(tx, sessionIdHash(previousToken)) : null;
    const user: UserRecord = identity.oidc
      ? await upsertOidcUser(tx, { ...identity.oidc, email: identity.email, name: identity.name ?? "", isAdmin })
      : await upsertDevUser(tx, { email: identity.email, name: identity.name, isAdmin });
    const bound = await bindPendingMemberships(tx, user.id, user.email);
    const session = await createStaffSession(tx, user.id);
    await writeAudit(tx, {
      action: "signin",
      actor: { kind: "staff", userId: user.id, email: user.email },
      detail: { method, membershipsBound: bound },
    });
    return { user, session, ended };
  });
  if (ended) await ctx.bridge.onSessionsEnded([ended]);
  issueSessionCookie(request, reply, ctx.config, session);
  return {
    kind: "staff",
    id: staffPrincipalId(user.id),
    userId: user.id,
    email: user.email,
    name: user.name,
    isAdmin: user.isAdmin,
    sessionHandle: session.handle,
    sessionIdHash: session.idHash,
    expiresAt: session.expiresAt,
  };
}
