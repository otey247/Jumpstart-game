import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import { errorCode, resetDatabase, startServer, testConfig, testPool, type TestServer } from "./helpers.ts";

let db: Db;
let server: TestServer;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db, { config: testConfig({ ADMIN_EMAILS: "boss@example.com" }) });
});

afterAll(async () => {
  await server.close();
  await db.end();
});

beforeEach(() => server.bridge.reset());

describe("development sign-in", () => {
  it("signs a staff user in with an HttpOnly, SameSite=Lax session cookie", async () => {
    const browser = server.browser();
    const res = await browser.post("/api/auth/dev", { email: "Pat@Example.com", name: "Pat Lee" });
    expect(res.statusCode).toBe(200);
    expect(res.json().principal).toMatchObject({
      kind: "staff",
      email: "pat@example.com",
      name: "Pat Lee",
      isAdmin: false,
    });
    const cookie = res.cookies.find((c) => c.name === "gt_sid")!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
    expect(cookie.secure).toBeFalsy();
    expect(cookie.maxAge).toBeGreaterThan(12 * 3600 - 5);
    expect(cookie.maxAge).toBeLessThanOrEqual(12 * 3600);

    // Only the hash of the token is stored.
    const stored = await db.query("SELECT 1 FROM sessions WHERE id_hash = $1", [sessionIdHash(cookie.value)]);
    expect(stored.rowCount).toBe(1);
  });

  it("keeps the admin flag in step with ADMIN_EMAILS and records the sign-in", async () => {
    const principal = await server.browser().signIn("Boss@example.com");
    expect(principal.isAdmin).toBe(true);
    const { rows } = await db.query("SELECT action, actor_label, detail FROM audit_events WHERE actor_id = $1", [
      principal.userId,
    ]);
    expect(rows).toEqual([
      { action: "signin", actor_label: "boss@example.com", detail: { method: "dev", membershipsBound: 0 } },
    ]);
  });

  it("validates the request", async () => {
    const browser = server.browser();
    const bad = await browser.post("/api/auth/dev", { email: "not-an-email" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({
      error: { code: "invalid_request", message: "Enter a valid email address.", field: "email" },
    });
    expect((await browser.post("/api/auth/dev", { email: "a@example.com", role: "admin" })).statusCode).toBe(400);
  });

  it("returns the same user on the next sign-in", async () => {
    const first = await server.browser().signIn("same@example.com", "Same");
    const second = await server.browser().signIn("SAME@example.com");
    expect(second.userId).toBe(first.userId);
  });

  it("is not available unless AUTH_MODE=dev", async () => {
    const oidc = await startServer(db, {
      config: testConfig({
        AUTH_MODE: "oidc",
        OIDC_ISSUER: "https://login.example.com",
        OIDC_CLIENT_ID: "client",
        OIDC_CLIENT_SECRET: "secret",
        OIDC_ALLOWED_EMAIL_DOMAINS: "example.com",
      }),
    });
    try {
      const res = await oidc.browser().post("/api/auth/dev", { email: "pat@example.com" });
      expect(res.statusCode).toBe(404);
      expect(errorCode(res)).toBe("dev_auth_disabled");
      expect((await oidc.browser().get("/api/me")).json()).toEqual({ principal: null, authMode: "oidc" });
    } finally {
      await oidc.close();
    }
  });
});

describe("/api/me", () => {
  it("returns null for visitors, and the principal for signed-in users", async () => {
    const browser = server.browser();
    expect((await browser.get("/api/me")).json()).toEqual({ principal: null, authMode: "dev" });
    await browser.signIn("me@example.com", "Me");
    const me = (await browser.get("/api/me")).json();
    expect(me.authMode).toBe("dev");
    expect(me.principal).toMatchObject({ kind: "staff", email: "me@example.com", name: "Me" });
    expect(me.principal.id).toBe(`staff:${me.principal.userId}`);
    expect(me.principal).not.toHaveProperty("sessionIdHash");
    // The id awareness shows for this person, so the web app can find its own person in presence.
    expect(me.presenceId).toMatch(/^p_[A-Za-z0-9_-]{22}$/);
  });

  it("ignores cookies that are not session tokens or not live sessions", async () => {
    const browser = server.browser();
    browser.cookies.set("gt_sid", "garbage");
    expect((await browser.get("/api/me")).json().principal).toBeNull();
    browser.cookies.set("gt_sid", "A".repeat(43));
    expect((await browser.get("/api/me")).json().principal).toBeNull();
  });

  it("only lets guests change their name and table", async () => {
    const browser = server.browser();
    await browser.signIn("staff-me@example.com");
    const res = await browser.patch("/api/me", { displayName: "New" });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe("guest_only");
    expect((await server.browser().patch("/api/me", { displayName: "New" })).statusCode).toBe(401);
  });
});

describe("staff sessions", () => {
  it("slide: activity after five minutes extends the session and reissues the cookie", async () => {
    const browser = server.browser();
    await browser.signIn("slide@example.com");
    const hash = sessionIdHash(browser.cookies.get("gt_sid")!);
    const quiet = await browser.get("/api/me");
    expect(quiet.cookies).toHaveLength(0);

    await db.query(
      "UPDATE sessions SET last_seen_at = now() - interval '6 minutes', expires_at = now() + interval '1 hour' WHERE id_hash = $1",
      [hash],
    );
    const active = await browser.get("/api/me");
    expect(active.json().principal.email).toBe("slide@example.com");
    const reissued = active.cookies.find((c) => c.name === "gt_sid")!;
    expect(reissued.maxAge).toBeGreaterThan(11 * 3600);
    const { rows } = await db.query<{ hours: number }>(
      "SELECT extract(epoch FROM expires_at - now()) / 3600 AS hours FROM sessions WHERE id_hash = $1",
      [hash],
    );
    expect(Number(rows[0]!.hours)).toBeGreaterThan(11.9);
  });

  it("end when they expire", async () => {
    const browser = server.browser();
    await browser.signIn("expire@example.com");
    await db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id_hash = $1", [
      sessionIdHash(browser.cookies.get("gt_sid")!),
    ]);
    expect((await browser.get("/api/me")).json().principal).toBeNull();
  });

  it("end on sign-out, which closes their realtime connections and clears the cookie", async () => {
    const browser = server.browser();
    await browser.signIn("out@example.com");
    const token = browser.cookies.get("gt_sid")!;
    const res = await browser.post("/api/auth/logout");
    expect(res.statusCode).toBe(204);
    expect(res.cookies.find((c) => c.name === "gt_sid")).toMatchObject({ value: "", maxAge: 0 });
    expect(server.bridge.endedHandles()).toEqual([sessionIdHash(token).toString("base64url")]);
    expect((await db.query("SELECT 1 FROM sessions WHERE id_hash = $1", [sessionIdHash(token)])).rowCount).toBe(0);

    const stale = server.browser();
    stale.cookies.set("gt_sid", token);
    expect((await stale.get("/api/me")).json().principal).toBeNull();
    // Signing out again is harmless.
    expect((await browser.post("/api/auth/logout")).statusCode).toBe(204);
  });

  it("are replaced, not reused, when the same browser signs in again", async () => {
    const browser = server.browser();
    await browser.signIn("again@example.com");
    const first = browser.cookies.get("gt_sid")!;
    await browser.signIn("again@example.com");
    expect(browser.cookies.get("gt_sid")).not.toBe(first);
    expect((await db.query("SELECT 1 FROM sessions WHERE id_hash = $1", [sessionIdHash(first)])).rowCount).toBe(0);
    expect(server.bridge.endedHandles()).toContain(sessionIdHash(first).toString("base64url"));
  });
});

describe("OIDC routes without a provider", () => {
  it("are not found in dev mode", async () => {
    const res = await server.browser().get("/api/auth/login");
    expect(res.statusCode).toBe(404);
    expect(errorCode(res)).toBe("oidc_disabled");
  });
});
