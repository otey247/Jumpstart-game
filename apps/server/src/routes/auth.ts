import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { cookieOptions, stateCookieName } from "../auth/cookies.ts";
import { safeReturnTo, SignInError, STATE_TTL_SECONDS, type SignInFailure } from "../auth/oidc.ts";
import { principalDto } from "../auth/principal.ts";
import { removeSessionCookie } from "../auth/request-principal.ts";
import { deleteSession } from "../auth/sessions.ts";
import { signInStaff } from "../auth/signin.ts";
import type { RouteOptions } from "../context.ts";
import { sessionIdHash } from "../crypto.ts";
import { isUniqueViolation } from "../db/pool.ts";
import { notFound } from "../http/errors.ts";
import { parseBody } from "../http/validate.ts";
import { cleanName, normalizeEmail } from "../text.ts";
import type { RequestLimits } from "../http/rate-limits.ts";

const DevSignIn = z.strictObject({
  email: z.email({ error: "Enter a valid email address." }).max(320, { error: "Enter a shorter email address." }),
  name: z.string({ error: "Enter your name as text." }).max(200, { error: "Enter a shorter name." }).optional(),
});

/** Sign-in problems go back to the app, which explains them on its signed-out page. */
const toSignedOut = (reply: FastifyReply, reason: SignInFailure) =>
  reply.redirect(`/signed-out?error=${encodeURIComponent(reason)}`, 302);

export const authRoutes: FastifyPluginAsync<RouteOptions & { limits: RequestLimits }> = async (
  app,
  { ctx, limits },
) => {
  const { config } = ctx;
  // Each sign-in route has its own budget per address.
  const signIn = () => ({ onRequest: limits.perAddress(limits.settings.auth) });

  app.get("/api/auth/login", signIn(), async (request, reply) => {
    if (!ctx.oidc) throw notFound("Single sign-on is not set up on this server.", "oidc_disabled");
    const { returnTo } = request.query as { returnTo?: unknown };
    try {
      const { url, stateCookie } = await ctx.oidc.startSignIn(safeReturnTo(returnTo, config.appOrigin));
      reply.setCookie(stateCookieName(config), stateCookie, cookieOptions(config, STATE_TTL_SECONDS));
      return reply.redirect(url, 302);
    } catch (err) {
      if (!(err instanceof SignInError)) throw err;
      request.log.warn({ reason: err.reason, err: err.cause }, "Could not start staff sign-in");
      return toSignedOut(reply, err.reason);
    }
  });

  app.get("/api/auth/callback", signIn(), async (request, reply) => {
    if (!ctx.oidc) throw notFound("Single sign-on is not set up on this server.", "oidc_disabled");
    const stateName = stateCookieName(config);
    const sealedState = request.cookies[stateName];
    // The state is single-use: cleared whatever happens next.
    reply.clearCookie(stateName, cookieOptions(config, 0));
    try {
      const state = ctx.oidc.readState(sealedState);
      const identity = await ctx.oidc.finishSignIn(new URL(request.url, config.appOrigin), state);
      try {
        await signInStaff(ctx, request, reply, { email: identity.email, name: identity.name, oidc: identity }, "oidc");
      } catch (err) {
        if (isUniqueViolation(err)) throw new SignInError("account_conflict", err);
        throw err;
      }
      // Checked again on the way out, so a state sealed by an earlier version of this check cannot redirect off-site.
      return reply.redirect(safeReturnTo(state.returnTo, config.appOrigin), 302);
    } catch (err) {
      const reason: SignInFailure = err instanceof SignInError ? err.reason : "signin_failed";
      // The cause can be a provider response; it never holds the authorization code, which lives only in the URL.
      const cause = err instanceof SignInError ? err.cause : err;
      if (reason === "signin_failed") request.log.error({ err: cause }, "Staff sign-in failed");
      else request.log.warn({ reason, err: cause }, "Staff sign-in refused");
      return toSignedOut(reply, reason);
    }
  });

  app.post("/api/auth/dev", signIn(), async (request, reply) => {
    if (config.authMode !== "dev")
      throw notFound("Development sign-in is turned off on this server.", "dev_auth_disabled");
    const body = parseBody(DevSignIn, request.body);
    const name = body.name === undefined ? null : cleanName(body.name) || null;
    const principal = await signInStaff(
      ctx,
      request,
      reply,
      { email: normalizeEmail(body.email), name, oidc: null },
      "dev",
    );
    return { principal: principalDto(principal) };
  });

  // Outside the other budgets, so no other traffic from the address can keep a device from signing out. Each request
  // may cost an indexed delete, so logout has a budget of its own, far above what two rooms signing out together need.
  const logout = { config: { budget: "none" as const }, onRequest: limits.perAddress(limits.settings.logout) };
  app.post("/api/auth/logout", logout, async (request, reply) => {
    const token = request.sessionToken();
    if (token) {
      const handle = await deleteSession(ctx.db, sessionIdHash(token));
      if (handle) await ctx.bridge.onSessionsEnded([handle]);
    }
    removeSessionCookie(request, reply, config);
    return reply.code(204).send();
  });
};
