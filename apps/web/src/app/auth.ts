// Who is signed in on this browser, and the ways in: staff sign-in (the identity provider, or the development
// form when the server runs with AUTH_MODE=dev). The answer is shared by every page in the tab for a short while,
// and the last known one is used when the server can't be reached.

import { StoreError } from "../store/types.ts";
import { parseMe, type AuthMode, type Me } from "../store/remote/me.ts";
import { serverAway } from "../store/remote/http.ts";
import { api } from "./api-base.ts";
import { cachedMe, rememberMe } from "./offline-me.ts";

export interface WhoAmI {
  me: Me | null;
  authMode: AuthMode;
  /** The server could not be reached, or is away: `me` is the last person known on this device. */
  offline: boolean;
}

const FRESH_MS = 30_000;
let last: { at: number; who: WhoAmI } | null = null;
let pending: Promise<WhoAmI> | null = null;

/**
 * GET /api/me, shared for a short while. Offline, or while the server is away (502, 503, 504): the last known
 * person. Rejects when neither is available.
 */
export function whoAmI({ fresh = false }: { fresh?: boolean } = {}): Promise<WhoAmI> {
  if (!fresh && last && !last.who.offline && Date.now() - last.at < FRESH_MS) return Promise.resolve(last.who);
  if (pending) return pending;
  const run = (async (): Promise<WhoAmI> => {
    try {
      const answer = parseMe(await api("GET", "/api/me"));
      rememberMe(answer.me);
      const who: WhoAmI = { me: answer.me, authMode: answer.authMode, offline: false };
      last = { at: Date.now(), who };
      return who;
    } catch (err) {
      // No network, or the server is away (a restart, its database): the person this device last knew.
      if (serverAway(err)) {
        const me = cachedMe();
        if (me) return { me, authMode: "oidc", offline: true };
        throw new StoreError("unavailable", err instanceof Error ? err.message : "Try again in a moment.");
      }
      throw new StoreError("unavailable", err instanceof Error ? err.message : "Try again in a moment.");
    }
  })().finally(() => {
    pending = null;
  });
  pending = run;
  return run;
}

/** Forget the shared answer (signed in, joined, or signed out). */
export function forgetWhoAmI(): void {
  last = null;
  pending = null;
}

/** A path inside this app to come back to, or "/" when the value is anything else. */
export function safePath(value: unknown): string {
  if (typeof value !== "string" || value.length > 2000 || !value.startsWith("/") || /^\/[/\\]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://app.invalid");
    if (url.origin !== "https://app.invalid" || url.pathname.startsWith("//") || url.pathname.startsWith("/api/")) {
      return "/";
    }
    // The fragment stays on this device: it can hold a join code.
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

/** Where a person whose session ended signs in again: the start page, coming back to `path` afterwards. */
export const signInAgainHref = (path: string = location.pathname): string => `/?next=${encodeURIComponent(path)}`;

/** The identity provider's sign-in, coming back to `returnTo`. */
export const signInHref = (returnTo = "/"): string =>
  `/api/auth/login?returnTo=${encodeURIComponent(safePath(returnTo))}`;

/** Development sign-in (AUTH_MODE=dev only): a staff session for any email. */
export async function devSignIn(email: string, name: string): Promise<void> {
  const body: Record<string, string> = { email: email.trim() };
  if (name.trim()) body.name = name.trim();
  await api("POST", "/api/auth/dev", body);
  forgetWhoAmI();
}
