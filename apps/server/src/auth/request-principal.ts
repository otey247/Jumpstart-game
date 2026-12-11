import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import { isSessionToken, sessionIdHash } from "../crypto.ts";
import type { Db } from "../db/pool.ts";
import { clearSessionCookie, sessionCookieName, setSessionCookie } from "./cookies.ts";
import type { NewSession } from "./sessions.ts";
import { loadSession, SESSION_TOUCH_MS, touchStaffSession } from "./sessions.ts";
import type { Principal } from "./principal.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** The signed-in principal from the session cookie, or null. Resolved once per request, on first use. */
    principal(): Promise<Principal | null>;
    /** The session token the browser sent, when it has the right shape. */
    sessionToken(): string | null;
    principalMemo: Promise<Principal | null> | null;
    /** Set when a sliding staff session moved its expiry, so the cookie is reissued with the response. */
    sessionRefresh: { token: string; expiresAt: Date } | null;
  }
}

/** Decorates requests with `principal()` and reissues the cookie of a staff session whose expiry slid. */
export function installPrincipal(app: FastifyInstance, deps: { config: Config; db: Db }): void {
  const cookieName = sessionCookieName(deps.config);

  async function resolve(request: FastifyRequest): Promise<Principal | null> {
    const token = request.sessionToken();
    if (!token) return null;
    const loaded = await loadSession(deps.db, sessionIdHash(token));
    if (!loaded) return null;
    const { principal } = loaded;
    if (principal.kind === "staff") {
      // ADMIN_EMAILS decides on every request. The flag stored at sign-in would let someone removed from the list
      // stay an administrator for as long as they keep their sliding session alive.
      principal.isAdmin = deps.config.adminEmails.includes(principal.email);
    }
    if (principal.kind === "staff" && Date.now() - loaded.lastSeenAt.getTime() >= SESSION_TOUCH_MS) {
      const expiresAt = await touchStaffSession(deps.db, principal.sessionIdHash);
      if (expiresAt) {
        principal.expiresAt = expiresAt;
        request.sessionRefresh = { token, expiresAt };
      }
    }
    return principal;
  }

  app.decorateRequest("principalMemo", null);
  app.decorateRequest("sessionRefresh", null);
  app.decorateRequest("sessionToken", function (this: FastifyRequest) {
    const token = this.cookies[cookieName];
    return isSessionToken(token) ? token : null;
  });
  app.decorateRequest("principal", function (this: FastifyRequest) {
    this.principalMemo ??= resolve(this);
    return this.principalMemo;
  });

  app.addHook("onSend", async (request, reply, payload) => {
    if (request.sessionRefresh) {
      setSessionCookie(reply, deps.config, request.sessionRefresh.token, request.sessionRefresh.expiresAt);
    }
    return payload;
  });
}

/** Gives the browser a new session, replacing any refresh of the old one scheduled for this response. */
export function issueSessionCookie(request: FastifyRequest, reply: FastifyReply, config: Config, session: NewSession) {
  request.sessionRefresh = null;
  setSessionCookie(reply, config, session.token, session.expiresAt);
}

/** Removes the session cookie, replacing any refresh scheduled for this response. */
export function removeSessionCookie(request: FastifyRequest, reply: FastifyReply, config: Config) {
  request.sessionRefresh = null;
  clearSessionCookie(reply, config);
}
