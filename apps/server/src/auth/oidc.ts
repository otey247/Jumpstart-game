import * as client from "openid-client";
import type { KeyRing, OidcSettings } from "../config.ts";
import { open, openingKeys, seal } from "../crypto.ts";
import { cleanName, emailDomain, normalizeEmail } from "../text.ts";

/** Why a staff sign-in was refused. The web client shows a message for each on /signed-out?error=<reason>. */
export type SignInFailure =
  | "state_missing"
  | "state_invalid"
  | "provider_unavailable"
  | "provider_error"
  | "email_missing"
  | "email_unverified"
  | "domain_not_allowed"
  | "tenant_not_allowed"
  | "account_conflict"
  | "signin_failed";

export class SignInError extends Error {
  constructor(
    readonly reason: SignInFailure,
    cause?: unknown,
  ) {
    super(`Sign-in refused: ${reason}`, { cause });
    this.name = "SignInError";
  }
}

/** What the sign-in state cookie carries between the redirect to the provider and the callback. */
export interface SignInState {
  state: string;
  nonce: string;
  verifier: string;
  /** Same-origin path to return to after sign-in. */
  returnTo: string;
  issuedAt: number;
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string;
  name: string;
}

export interface OidcServiceOptions {
  /**
   * Test seam: lets the integration tests talk to a mock issuer over plain HTTP. Only buildApp's overrides can set
   * it; nothing in the environment can.
   */
  allowInsecureRequests?: boolean;
  now?: () => number;
}

export const STATE_TTL_SECONDS = 10 * 60;
const STATE_CONTEXT = "sign-in-state";
const DISCOVERY_TIMEOUT_SECONDS = 10;

/** OpenID Connect sign-in: authorization code flow with PKCE, state, and nonce (openid-client 6). */
export class OidcService {
  private configuration: Promise<client.Configuration> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly settings: OidcSettings,
    private readonly keys: KeyRing,
    private readonly appOrigin: string,
    private readonly options: OidcServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  get redirectUri(): string {
    return `${this.appOrigin}/api/auth/callback`;
  }

  /**
   * Discovery runs on first use rather than at startup, so the server starts and serves guests while the provider is
   * unreachable. A failed discovery is retried on the next sign-in.
   */
  private discover(): Promise<client.Configuration> {
    this.configuration ??= client
      .discovery(new URL(this.settings.issuer), this.settings.clientId, this.settings.clientSecret, undefined, {
        // Verify ID token signatures against the provider's JWKS as well, not only the TLS channel they arrived on.
        execute: this.options.allowInsecureRequests
          ? [client.enableNonRepudiationChecks, client.allowInsecureRequests]
          : [client.enableNonRepudiationChecks],
        timeout: DISCOVERY_TIMEOUT_SECONDS,
      })
      .catch((err: unknown) => {
        this.configuration = null;
        throw new SignInError("provider_unavailable", err);
      });
    return this.configuration;
  }

  /** The provider URL to send the browser to, and the sealed state for the cookie that must come back with it. */
  async startSignIn(returnTo: string): Promise<{ url: string; stateCookie: string }> {
    const config = await this.discover();
    const state: SignInState = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
      returnTo,
      issuedAt: this.now(),
    };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: this.settings.scopes,
      state: state.state,
      nonce: state.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(state.verifier),
      code_challenge_method: "S256",
    });
    const stateCookie = seal(this.keys.current.state, JSON.stringify(state), STATE_CONTEXT).toString("base64url");
    return { url: url.href, stateCookie };
  }

  /** Opens the state cookie. Throws when it is missing, tampered with, sealed with an unknown key, or too old. */
  readState(cookie: string | undefined): SignInState {
    if (!cookie) throw new SignInError("state_missing");
    const json = open(
      openingKeys(this.keys, (k) => k.state),
      Buffer.from(cookie, "base64url"),
      STATE_CONTEXT,
    );
    if (!json) throw new SignInError("state_invalid");
    let state: SignInState;
    try {
      state = JSON.parse(json) as SignInState;
    } catch {
      throw new SignInError("state_invalid");
    }
    const fresh = typeof state.issuedAt === "number" && this.now() - state.issuedAt <= STATE_TTL_SECONDS * 1000;
    if (!fresh) throw new SignInError("state_missing");
    return state;
  }

  /** Exchanges the authorization code and checks the person against the allowlists. */
  async finishSignIn(callbackUrl: URL, state: SignInState): Promise<OidcIdentity> {
    const config = await this.discover();
    let claims: client.IDToken | undefined;
    try {
      const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: state.verifier,
        expectedState: state.state,
        expectedNonce: state.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (err) {
      throw new SignInError("provider_error", err);
    }
    if (!claims) throw new SignInError("provider_error");
    return this.identityFrom(claims);
  }

  /** Applies the email domain and tenant allowlists to verified ID token claims. */
  identityFrom(claims: client.IDToken): OidcIdentity {
    const email = emailFrom(claims);
    if (!email) throw new SignInError("email_missing");
    if (claims.email_verified === false) throw new SignInError("email_unverified");
    if (!this.settings.allowedEmailDomains.includes(emailDomain(email))) throw new SignInError("domain_not_allowed");
    if (this.settings.allowedTenantIds.length) {
      const tid = typeof claims.tid === "string" ? claims.tid.toLowerCase() : "";
      if (!this.settings.allowedTenantIds.includes(tid)) throw new SignInError("tenant_not_allowed");
    }
    const name = typeof claims.name === "string" ? cleanName(claims.name) : "";
    return { issuer: claims.iss, subject: claims.sub, email, name: name || email.slice(0, email.indexOf("@")) };
  }
}

/**
 * Printable ASCII only. Emails are compared in lower case, and lower-casing Unicode folds look-alikes onto ASCII: the
 * Kelvin sign (U+212A) becomes "k", so "pat@Kontoso.com" would pass an allowlist of kontoso.com, and could claim
 * an invitation or an ADMIN_EMAILS entry. Internationalized domains arrive in their ASCII (punycode) form, and the
 * addresses staff are invited by are ASCII too.
 */
const looksLikeEmail = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 320 &&
  /^[\x21-\x7e]+$/.test(value) &&
  /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);

/**
 * The person's email. `email` is preferred; Entra ID often sends only `preferred_username`, which is the sign-in
 * name. Neither is a stable identifier (users are keyed by issuer and subject), so set OIDC_ALLOWED_TENANT_IDS with
 * Entra ID to make sure only your tenant can assert these values.
 */
function emailFrom(claims: client.IDToken): string | null {
  for (const candidate of [claims.email, claims.preferred_username, claims.upn]) {
    if (looksLikeEmail(candidate)) return normalizeEmail(candidate);
  }
  return null;
}

/**
 * A same-origin path to return to after sign-in, or "/". Anything that resolves to another origin, or that is not a
 * plain path, is replaced, so the sign-in flow cannot be used as an open redirect.
 */
export function safeReturnTo(value: unknown, appOrigin: string): string {
  if (typeof value !== "string" || value.length > 2000 || !value.startsWith("/") || /^\/[/\\]/.test(value)) return "/";
  let url: URL;
  try {
    url = new URL(value, appOrigin);
  } catch {
    return "/";
  }
  // The parsed path is checked as well: dot segments and backslashes can normalize to a path that starts with "//",
  // which a browser reads as another host ("/.//evil.example" becomes "//evil.example").
  if (url.origin !== appOrigin || url.pathname.startsWith("//") || url.pathname.startsWith("/api/")) return "/";
  return `${url.pathname}${url.search}${url.hash}`;
}
