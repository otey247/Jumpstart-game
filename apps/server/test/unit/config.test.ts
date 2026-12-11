import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, decodeSecret, deriveKeys, loadConfig, loadDatabaseConfig, type Env } from "../../src/config.ts";
import { DEFAULT_WEB_DIST } from "../../src/paths.ts";

const SECRET = Buffer.alloc(32, 1).toString("base64");
const OTHER_SECRET = Buffer.alloc(32, 2).toString("base64");

const devEnv = (overrides: Env = {}): Env => ({
  APP_ORIGIN: "http://localhost:5173",
  DATABASE_URL: "postgres://gt:gt@localhost:5432/gt_dev",
  APP_SECRET: SECRET,
  AUTH_MODE: "dev",
  ...overrides,
});

const oidcEnv = (overrides: Env = {}): Env => ({
  NODE_ENV: "production",
  APP_ORIGIN: "https://groundtruth.example.com",
  DATABASE_URL: "postgres://gt:gt@db.example.com:5432/gt",
  APP_SECRET: SECRET,
  OIDC_ISSUER: "https://login.example.com/tenant/v2.0",
  OIDC_CLIENT_ID: "client",
  OIDC_CLIENT_SECRET: "secret",
  OIDC_ALLOWED_EMAIL_DOMAINS: "Example.com, @sogeti.com",
  ...overrides,
});

function problemsOf(env: Env): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  throw new Error("Expected the configuration to be refused");
}

describe("loadConfig", () => {
  it("applies the documented defaults", () => {
    const config = loadConfig(devEnv());
    expect(config).toMatchObject({
      nodeEnv: "development",
      isProduction: false,
      port: 8080,
      host: "0.0.0.0",
      appOrigin: "http://localhost:5173",
      databaseSsl: false,
      authMode: "dev",
      oidc: null,
      adminEmails: [],
      retentionDays: 90,
      codeTtlHours: 72,
      trustProxy: false,
      logLevel: "info",
      webDist: DEFAULT_WEB_DIST,
    });
    expect(config.keys.previous).toBeNull();
  });

  it("defaults AUTH_MODE to oidc", () => {
    expect(problemsOf(devEnv({ AUTH_MODE: undefined }))).toEqual([
      "AUTH_MODE=oidc needs OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_ALLOWED_EMAIL_DOMAINS.",
    ]);
  });

  it("reads every variable", () => {
    const config = loadConfig(
      devEnv({
        NODE_ENV: "test",
        PORT: "9000",
        HOST: "127.0.0.1",
        APP_ORIGIN: "https://gt.example.com/",
        DATABASE_SSL: "require",
        ADMIN_EMAILS: "Boss@Example.com, admin@example.com",
        RETENTION_DAYS: "30",
        CODE_TTL_HOURS: "8",
        TRUST_PROXY: "true",
        LOG_LEVEL: "debug",
        WEB_DIST: "some/dist",
        APP_SECRET_PREVIOUS: OTHER_SECRET,
      }),
    );
    expect(config).toMatchObject({
      nodeEnv: "test",
      port: 9000,
      host: "127.0.0.1",
      appOrigin: "https://gt.example.com",
      databaseSsl: true,
      adminEmails: ["boss@example.com", "admin@example.com"],
      retentionDays: 30,
      codeTtlHours: 8,
      trustProxy: true,
      logLevel: "debug",
      webDist: resolve("some/dist"),
    });
    expect(config.keys.previous).toEqual(deriveKeys(Buffer.alloc(32, 2)));
  });

  it("treats blank values as unset", () => {
    const config = loadConfig(devEnv({ PORT: "", RETENTION_DAYS: "  ", OIDC_ISSUER: "" }));
    expect(config.port).toBe(8080);
    expect(config.retentionDays).toBe(90);
  });

  it("reports every missing required variable", () => {
    const problems = problemsOf({});
    expect(problems).toHaveLength(3);
    expect(problems.join(" ")).toMatch(/APP_ORIGIN is required/);
    expect(problems.join(" ")).toMatch(/DATABASE_URL is required/);
    expect(problems.join(" ")).toMatch(/APP_SECRET is required/);
  });

  it("refuses malformed values with a message for each", () => {
    expect(problemsOf(devEnv({ PORT: "99999" }))).toEqual(["PORT must be a port number from 1 to 65535."]);
    expect(problemsOf(devEnv({ RETENTION_DAYS: "400" }))).toEqual([
      "RETENTION_DAYS must be a whole number of days from 1 to 365.",
    ]);
    expect(problemsOf(devEnv({ TRUST_PROXY: "maybe" }))).toEqual(["TRUST_PROXY must be true or false."]);
    expect(problemsOf(devEnv({ DATABASE_SSL: "prefer" }))).toEqual(["DATABASE_SSL must be require or disable."]);
    expect(problemsOf(devEnv({ DATABASE_URL: "mysql://x" }))).toEqual([
      "DATABASE_URL must be a postgres:// connection string.",
    ]);
    expect(problemsOf(devEnv({ ADMIN_EMAILS: "not-an-email" }))).toEqual([
      "ADMIN_EMAILS has entries that are not email addresses.",
    ]);
  });

  it("requires APP_ORIGIN to be an origin", () => {
    for (const origin of ["localhost", "ftp://example.com", "https://example.com/app", "https://example.com/?a=1"]) {
      expect(problemsOf(devEnv({ APP_ORIGIN: origin }))).toHaveLength(1);
    }
  });

  it("requires at least 32 bytes of base64 for the secrets", () => {
    expect(problemsOf(devEnv({ APP_SECRET: Buffer.alloc(31).toString("base64") }))).toEqual([
      "APP_SECRET must be at least 32 random bytes, base64 encoded.",
    ]);
    expect(problemsOf(devEnv({ APP_SECRET: "not base64 at all!" }))).toHaveLength(1);
    expect(problemsOf(devEnv({ APP_SECRET_PREVIOUS: "short" }))).toEqual([
      "APP_SECRET_PREVIOUS must be at least 32 random bytes, base64 encoded.",
    ]);
  });

  it("refuses AUTH_MODE=dev in production", () => {
    expect(problemsOf(oidcEnv({ AUTH_MODE: "dev" }))).toEqual([
      "AUTH_MODE=dev is for local development and tests. Use AUTH_MODE=oidc in production.",
    ]);
  });

  it("requires https and the OIDC settings in production", () => {
    expect(problemsOf(oidcEnv({ APP_ORIGIN: "http://groundtruth.example.com" }))).toEqual([
      "APP_ORIGIN must use https in production.",
    ]);
    expect(problemsOf(oidcEnv({ OIDC_CLIENT_SECRET: undefined, OIDC_ALLOWED_EMAIL_DOMAINS: "" }))).toEqual([
      "AUTH_MODE=oidc needs OIDC_CLIENT_SECRET, OIDC_ALLOWED_EMAIL_DOMAINS.",
    ]);
    expect(problemsOf(oidcEnv({ OIDC_ISSUER: "http://login.example.com" }))).toEqual([
      "OIDC_ISSUER must be an https URL.",
    ]);
    expect(problemsOf(oidcEnv({ OIDC_ALLOWED_EMAIL_DOMAINS: "not a domain" }))).toHaveLength(1);
  });

  it("normalizes the OIDC settings and turns on TLS to the database in production", () => {
    const config = loadConfig(oidcEnv({ OIDC_ALLOWED_TENANT_IDS: "AAAA-1111, bbbb-2222" }));
    expect(config.isProduction).toBe(true);
    expect(config.databaseSsl).toBe(true);
    expect(config.oidc).toEqual({
      issuer: "https://login.example.com/tenant/v2.0",
      clientId: "client",
      clientSecret: "secret",
      scopes: "openid profile email",
      allowedEmailDomains: ["example.com", "sogeti.com"],
      allowedTenantIds: ["aaaa-1111", "bbbb-2222"],
    });
  });
});

describe("key derivation", () => {
  it("derives a distinct 32-byte key per purpose, the same every time", () => {
    const keys = deriveKeys(Buffer.alloc(32, 9));
    const all = [keys.token, keys.codeHmac, keys.codeEnc, keys.state];
    for (const key of all) expect(key).toHaveLength(32);
    expect(new Set(all.map((k) => k.toString("hex"))).size).toBe(4);
    expect(deriveKeys(Buffer.alloc(32, 9))).toEqual(keys);
    expect(deriveKeys(Buffer.alloc(32, 8)).token.equals(keys.token)).toBe(false);
  });

  it("accepts base64 and base64url secrets", () => {
    const bytes = Buffer.from(Array.from({ length: 48 }, (_, i) => (i * 37) % 256));
    expect(decodeSecret(bytes.toString("base64"))).toEqual(bytes);
    expect(decodeSecret(bytes.toString("base64url"))).toEqual(bytes);
    expect(decodeSecret("@@@@")).toBeNull();
  });
});

describe("loadDatabaseConfig", () => {
  it("needs only the database settings", () => {
    expect(loadDatabaseConfig({ DATABASE_URL: "postgresql://a/b" })).toEqual({
      databaseUrl: "postgresql://a/b",
      databaseSsl: false,
    });
    expect(loadDatabaseConfig({ DATABASE_URL: "postgres://a/b", NODE_ENV: "production" }).databaseSsl).toBe(true);
    expect(() => loadDatabaseConfig({})).toThrow(ConfigError);
    expect(() => loadDatabaseConfig({ DATABASE_URL: "postgres://a/b", DATABASE_SSL: "maybe" })).toThrow(ConfigError);
  });
});
