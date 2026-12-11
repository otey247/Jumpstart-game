import { decodeJwt, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { cookieOptions, sessionCookieName, stateCookieName } from "../../src/auth/cookies.ts";
import { OidcService, safeReturnTo, SignInError, STATE_TTL_SECONDS } from "../../src/auth/oidc.ts";
import { deriveKeys, type KeyRing, type OidcSettings } from "../../src/config.ts";
import { seal } from "../../src/crypto.ts";
import { issueRealtimeToken, REALTIME_TOKEN_TTL_SECONDS, verifyRealtimeToken } from "../../src/realtime/token.ts";

const ring = (fill: number, previous?: number): KeyRing => ({
  current: deriveKeys(Buffer.alloc(32, fill)),
  previous: previous === undefined ? null : deriveKeys(Buffer.alloc(32, previous)),
});

const ORIGIN = "https://gt.example.com";

describe("safeReturnTo", () => {
  it("keeps same-origin paths with their query and fragment", () => {
    expect(safeReturnTo("/w/ws_1/log", ORIGIN)).toBe("/w/ws_1/log");
    expect(safeReturnTo("/join?x=1#code=ABCD-2345", ORIGIN)).toBe("/join?x=1#code=ABCD-2345");
  });

  it("replaces anything that could leave the app", () => {
    for (const value of [
      undefined,
      42,
      "",
      "w/ws_1",
      "//evil.example.com/x",
      "/\\evil.example.com",
      // Dot segments and backslashes that normalize to a path starting with "//", which browsers read as a host.
      "/.//evil.example.com/x",
      "/..//evil.example.com",
      "/a/..//evil.example.com",
      "/%2e//evil.example.com",
      "/./\\evil.example.com",
      "/.\\/evil.example.com",
      "https://evil.example.com/",
      "/api/auth/logout",
      `/${"a".repeat(2001)}`,
    ]) {
      expect(safeReturnTo(value, ORIGIN)).toBe("/");
    }
  });
});

describe("cookies", () => {
  it("use __Host- names and Secure in production", () => {
    const production = { isProduction: true, appOrigin: ORIGIN };
    expect(sessionCookieName(production)).toBe("__Host-gt_sid");
    expect(stateCookieName(production)).toBe("__Host-gt_oidc");
    expect(cookieOptions(production, 60.7)).toEqual({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: true,
      maxAge: 60,
    });
  });

  it("use plain names over http in development", () => {
    const dev = { isProduction: false, appOrigin: "http://localhost:5173" };
    expect(sessionCookieName(dev)).toBe("gt_sid");
    expect(cookieOptions(dev, -5)).toMatchObject({ secure: false, maxAge: 0 });
    expect(cookieOptions({ isProduction: false, appOrigin: ORIGIN }, 1).secure).toBe(true);
  });
});

describe("realtime tokens", () => {
  const claims = { sub: "staff:u1", sid: "handle", wid: "ws_1", role: "scribe" as const, tables: ["t_1"] };

  it("carry the contract claims for ten minutes", async () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const { token, expiresAt } = await issueRealtimeToken(ring(1), claims, now);
    expect(expiresAt.getTime() - now.getTime()).toBe(REALTIME_TOKEN_TTL_SECONDS * 1000);
    expect(decodeJwt(token)).toEqual({
      iss: "ground-truth",
      aud: "collab",
      sub: "staff:u1",
      sid: "handle",
      wid: "ws_1",
      role: "scribe",
      tables: ["t_1"],
      iat: now.getTime() / 1000,
      exp: now.getTime() / 1000 + 600,
    });
    await expect(verifyRealtimeToken(ring(1), token, now)).resolves.toEqual(claims);
  });

  it("verify under the previous secret during a rotation, and refuse expired or foreign tokens", async () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const { token } = await issueRealtimeToken(ring(1), claims, now);
    await expect(verifyRealtimeToken(ring(2, 1), token, now)).resolves.toEqual(claims);
    await expect(verifyRealtimeToken(ring(2), token, now)).rejects.toThrow();
    await expect(verifyRealtimeToken(ring(1), token, new Date(now.getTime() + 601_000))).rejects.toThrow();

    const wrongAudience = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("ground-truth")
      .setAudience("elsewhere")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(ring(1).current.token);
    await expect(verifyRealtimeToken(ring(1), wrongAudience)).rejects.toThrow();

    const badShape = await new SignJWT({ sid: "h", wid: "ws_1", role: "owner", tables: [] })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("ground-truth")
      .setAudience("collab")
      .setSubject("staff:u1")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(ring(1).current.token);
    await expect(verifyRealtimeToken(ring(1), badShape)).rejects.toThrow(/not shaped/);
  });
});

describe("OIDC identity checks", () => {
  const settings: OidcSettings = {
    issuer: "https://login.example.com",
    clientId: "client",
    clientSecret: "secret",
    scopes: "openid profile email",
    allowedEmailDomains: ["example.com"],
    allowedTenantIds: [],
  };
  const claims = { iss: "https://login.example.com", sub: "subject-1", aud: "client", iat: 0, exp: 0 };
  const service = (overrides: Partial<OidcSettings> = {}, now = () => 1_000_000) =>
    new OidcService({ ...settings, ...overrides }, ring(1), ORIGIN, { now });
  const reason = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof SignInError) return err.reason;
      throw err;
    }
    return "accepted";
  };

  it("takes the email from email, then preferred_username, then upn", () => {
    expect(service().identityFrom({ ...claims, email: "Pat@Example.com", name: " Pat  Lee " })).toEqual({
      issuer: "https://login.example.com",
      subject: "subject-1",
      email: "pat@example.com",
      name: "Pat Lee",
    });
    expect(service().identityFrom({ ...claims, preferred_username: "sam@example.com" }).email).toBe("sam@example.com");
    expect(service().identityFrom({ ...claims, upn: "kim@example.com" })).toMatchObject({
      email: "kim@example.com",
      name: "kim",
    });
  });

  it("refuses missing, unverified, and outside emails, and other tenants", () => {
    expect(reason(() => service().identityFrom({ ...claims, preferred_username: "not-an-email" }))).toBe(
      "email_missing",
    );
    expect(reason(() => service().identityFrom({ ...claims, email: "pat@example.com", email_verified: false }))).toBe(
      "email_unverified",
    );
    expect(reason(() => service().identityFrom({ ...claims, email: "pat@evil.com" }))).toBe("domain_not_allowed");
    expect(reason(() => service().identityFrom({ ...claims, email: "pat@sub.example.com" }))).toBe(
      "domain_not_allowed",
    );
    const tenant = service({ allowedTenantIds: ["tenant-a"] });
    expect(reason(() => tenant.identityFrom({ ...claims, email: "pat@example.com", tid: "TENANT-A" }))).toBe(
      "accepted",
    );
    expect(reason(() => tenant.identityFrom({ ...claims, email: "pat@example.com", tid: "tenant-b" }))).toBe(
      "tenant_not_allowed",
    );
    expect(reason(() => tenant.identityFrom({ ...claims, email: "pat@example.com" }))).toBe("tenant_not_allowed");
  });

  it("refuses characters that lower-case onto an allowed address", () => {
    // U+212A KELVIN SIGN lower-cases to "k".
    const kontoso = service({ allowedEmailDomains: ["kontoso.com"] });
    expect(reason(() => kontoso.identityFrom({ ...claims, email: "pat@\u212Aontoso.com" }))).toBe("email_missing");
    expect(reason(() => service().identityFrom({ ...claims, email: "\u212Aim@example.com" }))).toBe("email_missing");
    // A plain ASCII sign-in name still counts when the email claim cannot be used.
    const identity = service().identityFrom({
      ...claims,
      email: "\u212Aim@example.com",
      preferred_username: "Kim@Example.com",
    });
    expect(identity.email).toBe("kim@example.com");
  });

  it("accepts only a fresh, untampered state cookie", () => {
    const state = { state: "s", nonce: "n", verifier: "v", returnTo: "/", issuedAt: 1_000_000 };
    const sealed = seal(ring(1).current.state, JSON.stringify(state), "sign-in-state").toString("base64url");
    expect(service().readState(sealed)).toEqual(state);
    expect(reason(() => service().readState(undefined))).toBe("state_missing");
    const tampered = `${sealed.slice(0, 20)}${sealed[20] === "A" ? "B" : "A"}${sealed.slice(21)}`;
    expect(reason(() => service().readState(tampered))).toBe("state_invalid");
    const late = () => 1_000_000 + STATE_TTL_SECONDS * 1000 + 1;
    expect(reason(() => service({}, late).readState(sealed))).toBe("state_missing");
    const otherPurpose = seal(ring(1).current.state, JSON.stringify(state), "join-code:c_1").toString("base64url");
    expect(reason(() => service().readState(otherPurpose))).toBe("state_invalid");
  });
});
