import type { CookieSerializeOptions } from "@fastify/cookie";
import type { FastifyReply } from "fastify";
import type { Config } from "../config.ts";

type CookieConfig = Pick<Config, "isProduction" | "appOrigin">;

// In production the __Host- prefix makes the browser insist on Secure, Path=/, and no Domain, so no other host on
// the domain can plant or read these cookies. Development over plain http uses unprefixed names.
export const sessionCookieName = (config: CookieConfig) => (config.isProduction ? "__Host-gt_sid" : "gt_sid");
export const stateCookieName = (config: CookieConfig) => (config.isProduction ? "__Host-gt_oidc" : "gt_oidc");

const isSecure = (config: CookieConfig) => config.isProduction || config.appOrigin.startsWith("https:");

/**
 * HttpOnly so scripts never see the token, SameSite=Lax so the cookie still rides the top-level redirect back from
 * the identity provider while cross-site subrequests go without it.
 */
export function cookieOptions(config: CookieConfig, maxAgeSeconds: number): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isSecure(config),
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}

export function setSessionCookie(reply: FastifyReply, config: CookieConfig, token: string, expiresAt: Date): void {
  reply.setCookie(sessionCookieName(config), token, cookieOptions(config, (expiresAt.getTime() - Date.now()) / 1000));
}

export function clearSessionCookie(reply: FastifyReply, config: CookieConfig): void {
  reply.clearCookie(sessionCookieName(config), cookieOptions(config, 0));
}
