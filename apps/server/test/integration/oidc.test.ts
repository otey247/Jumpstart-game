import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db/pool.ts";
import { resetDatabase, startServer, testConfig, testPool, type Browser, type TestServer } from "./helpers.ts";

const CLIENT_ID = "ground-truth-test";
const CLIENT_SECRET = "test-client-secret";
const TENANT = "11111111-2222-3333-4444-555555555555";

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  claims: Record<string, unknown>;
}

/**
 * A minimal OpenID provider for the sign-in tests: discovery, JWKS, and a token endpoint that checks the client,
 * the redirect URI, and the PKCE verifier, then returns an RS256 ID token carrying the nonce.
 */
class MockIssuer {
  issuer = "";
  /** The claims the next sign-in asserts. */
  nextClaims: Record<string, unknown> = {};
  tokenRequests = 0;
  private server: Server | null = null;
  private privateKey: CryptoKey | null = null;
  private jwk: JWK | null = null;
  private readonly codes = new Map<string, PendingCode>();

  async start(): Promise<void> {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    this.privateKey = privateKey;
    this.jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
    this.server = createServer((req, res) => {
      this.handle(req)
        .then(({ status, body }) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        })
        .catch((err: unknown) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "server_error", error_description: String(err) }));
        });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.issuer = `http://127.0.0.1:${port}/tenant/v2.0`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  /** What the provider does when the person signs in: issue a code bound to the authorization request. */
  authorize(location: string): string {
    const url = new URL(location);
    const params = url.searchParams;
    expect(`${url.origin}${url.pathname}`).toBe(`${this.issuer}/authorize`);
    expect(params.get("response_type")).toBe("code");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("scope")).toBe("openid profile email");
    const code = randomBytes(16).toString("hex");
    this.codes.set(code, {
      clientId: params.get("client_id")!,
      redirectUri: params.get("redirect_uri")!,
      challenge: params.get("code_challenge")!,
      nonce: params.get("nonce")!,
      claims: this.nextClaims,
    });
    const callback = new URL(params.get("redirect_uri")!);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", params.get("state")!);
    return `${callback.pathname}${callback.search}`;
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const path = new URL(req.url!, this.issuer).pathname;
    const base = new URL(this.issuer).pathname;
    if (req.method === "GET" && path === `${base}/.well-known/openid-configuration`) {
      return {
        status: 200,
        body: {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        },
      };
    }
    if (req.method === "GET" && path === `${base}/jwks`) return { status: 200, body: { keys: [this.jwk] } };
    if (req.method === "POST" && path === `${base}/token`) return this.token(req);
    return { status: 404, body: { error: "not_found" } };
  }

  private async token(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    this.tokenRequests += 1;
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const form = new URLSearchParams(raw);
    const basic = req.headers.authorization?.startsWith("Basic ")
      ? Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":").map(decodeURIComponent)
      : null;
    const clientId = basic?.[0] ?? form.get("client_id");
    const clientSecret = basic?.[1] ?? form.get("client_secret");
    const pending = this.codes.get(form.get("code") ?? "");
    const fail = (description: string) => ({
      status: 400,
      body: { error: "invalid_grant", error_description: description },
    });
    if (clientId !== CLIENT_ID || clientSecret !== CLIENT_SECRET)
      return { status: 401, body: { error: "invalid_client" } };
    if (form.get("grant_type") !== "authorization_code" || !pending) return fail("unknown code");
    this.codes.delete(form.get("code")!);
    if (pending.redirectUri !== form.get("redirect_uri")) return fail("redirect_uri mismatch");
    const verifier = form.get("code_verifier") ?? "";
    if (createHash("sha256").update(verifier).digest("base64url") !== pending.challenge) return fail("PKCE mismatch");
    const idToken = await new SignJWT({ nonce: pending.nonce, ...pending.claims })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(this.issuer)
      .setAudience(CLIENT_ID)
      .setSubject(String(pending.claims.sub))
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(this.privateKey!);
    return { status: 200, body: { access_token: "access", token_type: "Bearer", expires_in: 300, id_token: idToken } };
  }
}

let db: Db;
const issuer = new MockIssuer();

/** An OIDC configuration pointed at the mock issuer. Plain HTTP is a test-only override, never an env setting. */
function oidcConfig(env: Record<string, string> = {}): Config {
  const config = testConfig({
    AUTH_MODE: "oidc",
    OIDC_ISSUER: "https://placeholder.example.com",
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_ALLOWED_EMAIL_DOMAINS: "example.com",
    ADMIN_EMAILS: "admin@example.com",
    ...env,
  });
  return { ...config, oidc: { ...config.oidc!, issuer: issuer.issuer } };
}

async function oidcServer(env: Record<string, string> = {}): Promise<TestServer> {
  return startServer(db, { config: oidcConfig(env), overrides: { oidcAllowInsecureRequests: true } });
}

/** Runs the whole redirect dance and returns the callback response. */
async function signInThroughProvider(browser: Browser, claims: Record<string, unknown>, returnTo = "/w/abc/log") {
  issuer.nextClaims = claims;
  const login = await browser.get(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  expect(login.statusCode).toBe(302);
  const stateCookie = login.cookies.find((c) => c.name === "gt_oidc")!;
  expect(stateCookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/", maxAge: 600 });
  return browser.get(issuer.authorize(String(login.headers.location)));
}

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  await issuer.start();
});

afterAll(async () => {
  await issuer.stop();
  await db.end();
});

describe("OIDC sign-in", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await oidcServer({ OIDC_ALLOWED_TENANT_IDS: TENANT });
  });
  afterAll(() => server.close());
  beforeEach(() => server.bridge.reset());

  const person = (overrides: Record<string, unknown> = {}) => ({
    sub: "subject-pat",
    email: "Pat@Example.com",
    email_verified: true,
    name: "Pat Lee",
    tid: TENANT,
    ...overrides,
  });

  it("signs staff in with code, PKCE, state, and nonce, then returns them where they started", async () => {
    const browser = server.browser();
    const callback = await signInThroughProvider(browser, person(), "/w/abc/log?x=1");
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe("/w/abc/log?x=1");
    expect(callback.cookies.find((c) => c.name === "gt_oidc")).toMatchObject({ value: "", maxAge: 0 });
    expect(callback.cookies.find((c) => c.name === "gt_sid")).toMatchObject({ httpOnly: true, sameSite: "Lax" });

    const me = (await browser.get("/api/me")).json();
    expect(me).toMatchObject({
      authMode: "oidc",
      principal: { kind: "staff", email: "pat@example.com", name: "Pat Lee" },
    });
    expect(me.principal.isAdmin).toBe(false);
    const { rows } = await db.query("SELECT oidc_issuer, oidc_subject FROM users WHERE id = $1", [me.principal.userId]);
    expect(rows[0]).toEqual({ oidc_issuer: issuer.issuer, oidc_subject: "subject-pat" });
  });

  it("keys users by issuer and subject, refreshing their email and name", async () => {
    const first = server.browser();
    await signInThroughProvider(first, person({ sub: "subject-rename", email: "old@example.com", name: "Old" }));
    const before = (await first.get("/api/me")).json().principal;
    const second = server.browser();
    await signInThroughProvider(second, person({ sub: "subject-rename", email: "new@example.com", name: "New" }));
    const after = (await second.get("/api/me")).json().principal;
    expect(after).toMatchObject({ userId: before.userId, email: "new@example.com", name: "New" });
  });

  it("marks administrators from ADMIN_EMAILS at every sign-in", async () => {
    const browser = server.browser();
    await signInThroughProvider(browser, person({ sub: "subject-admin", email: "admin@example.com" }));
    expect((await browser.get("/api/me")).json().principal.isAdmin).toBe(true);

    const demoted = await oidcServer({ OIDC_ALLOWED_TENANT_IDS: TENANT, ADMIN_EMAILS: "" });
    try {
      const again = demoted.browser();
      await signInThroughProvider(again, person({ sub: "subject-admin", email: "admin@example.com" }));
      expect((await again.get("/api/me")).json().principal.isAdmin).toBe(false);
    } finally {
      await demoted.close();
    }
  });

  it("binds memberships added for the email before the first sign-in", async () => {
    const facilitator = server.browser();
    await signInThroughProvider(facilitator, person({ sub: "subject-fac", email: "fac@example.com" }));
    const created = await facilitator.post("/api/workshops", { client: "Acme" });
    const workshopId = created.json().workshop.id as string;
    const added = await facilitator.post(`/api/workshops/${workshopId}/members`, {
      email: "Newcomer@Example.com",
      role: "facilitator",
    });
    expect(added.json().member).toMatchObject({ email: "newcomer@example.com", pending: true, userId: null });

    const newcomer = server.browser();
    await signInThroughProvider(newcomer, person({ sub: "subject-new", email: "newcomer@example.com" }));
    const list = (await newcomer.get("/api/workshops")).json().workshops;
    expect(list.map((w: { id: string }) => w.id)).toEqual([workshopId]);
    const members = (await facilitator.get(`/api/workshops/${workshopId}/members`)).json().members;
    expect(members.find((m: { email: string }) => m.email === "newcomer@example.com")).toMatchObject({
      pending: false,
    });
  });

  it("refuses emails outside the allowed domains", async () => {
    const browser = server.browser();
    const callback = await signInThroughProvider(browser, person({ sub: "subject-out", email: "pat@other.com" }));
    expect(callback.headers.location).toBe("/signed-out?error=domain_not_allowed");
    expect(callback.cookies.find((c) => c.name === "gt_sid")).toBeUndefined();
    expect((await browser.get("/api/me")).json().principal).toBeNull();
  });

  it("refuses other tenants and unverified emails", async () => {
    const tenant = await signInThroughProvider(server.browser(), person({ sub: "s-t", tid: "another-tenant" }));
    expect(tenant.headers.location).toBe("/signed-out?error=tenant_not_allowed");
    const unverified = await signInThroughProvider(server.browser(), person({ sub: "s-u", email_verified: false }));
    expect(unverified.headers.location).toBe("/signed-out?error=email_unverified");
  });

  it("refuses a callback without the state cookie, or with someone else's state", async () => {
    issuer.nextClaims = person({ sub: "subject-state" });
    const attacker = server.browser();
    const login = await attacker.get("/api/auth/login");
    const callbackPath = issuer.authorize(String(login.headers.location));

    const victim = server.browser();
    const noState = await victim.get(callbackPath);
    expect(noState.headers.location).toBe("/signed-out?error=state_missing");

    // A victim with their own sign-in in progress cannot be handed the attacker's code.
    await victim.get("/api/auth/login");
    const tokenRequests = issuer.tokenRequests;
    const crossed = await victim.get(callbackPath);
    expect(crossed.headers.location).toBe("/signed-out?error=provider_error");
    expect(issuer.tokenRequests).toBe(tokenRequests);
    expect((await victim.get("/api/me")).json().principal).toBeNull();
  });

  it("refuses an account whose email belongs to another identity", async () => {
    await signInThroughProvider(server.browser(), person({ sub: "subject-owner", email: "owner@example.com" }));
    const callback = await signInThroughProvider(
      server.browser(),
      person({ sub: "subject-impostor", email: "owner@example.com" }),
    );
    expect(callback.headers.location).toBe("/signed-out?error=account_conflict");
  });

  it("keeps returnTo on this origin", async () => {
    // The last ones normalize to "//evil.com/x", which a browser reads as another host.
    for (const [i, returnTo] of ["//evil.com/x", "/.//evil.com/x", "/a/..//evil.com/x", "/./\\evil.com/x"].entries()) {
      const callback = await signInThroughProvider(
        server.browser(),
        person({ sub: `subject-redirect-${i}`, email: `redirect${i}@example.com` }),
        returnTo,
      );
      expect(callback.headers.location, returnTo).toBe("/");
    }
  });
});

describe("OIDC sign-in with an unreachable provider", () => {
  it("sends people to the signed-out page instead of failing", async () => {
    const config = oidcConfig();
    const unreachable = await startServer(db, {
      config: { ...config, oidc: { ...config.oidc!, issuer: "http://127.0.0.1:9/nowhere" } },
      overrides: { oidcAllowInsecureRequests: true },
    });
    try {
      const res = await unreachable.browser().get("/api/auth/login");
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/signed-out?error=provider_unavailable");
    } finally {
      await unreachable.close();
    }
  });
});

describe("the plain-HTTP issuer test seam", () => {
  it("is refused with a production configuration", async () => {
    const config = { ...oidcConfig(), isProduction: true };
    await expect(startServer(db, { config, overrides: { oidcAllowInsecureRequests: true } })).rejects.toThrow(
      /refused in production/,
    );
  });
});
