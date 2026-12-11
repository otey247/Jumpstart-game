import { hkdfSync } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_WEB_DIST } from "./paths.ts";

export type NodeEnv = "production" | "development" | "test";
export type AuthMode = "oidc" | "dev";
export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

/** Keys derived from one APP_SECRET. Every purpose has its own key, so no key ever serves two purposes. */
export interface DerivedKeys {
  /** HS256 key for realtime tokens. */
  token: Buffer;
  /** HMAC-SHA256 key for join-code lookup. */
  codeHmac: Buffer;
  /** AES-256-GCM key for join codes kept so facilitators can show them again. */
  codeEnc: Buffer;
  /** AES-256-GCM key for the short-lived sign-in state cookie. */
  state: Buffer;
}

export interface KeyRing {
  current: DerivedKeys;
  /** Keys from APP_SECRET_PREVIOUS during a rotation: used only to verify and decrypt, never to sign or encrypt. */
  previous: DerivedKeys | null;
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  /** Lower-case domains. Staff sign-in is refused for any other email domain. */
  allowedEmailDomains: string[];
  /** Entra tenant ids (`tid` claim). Empty means the check is off. */
  allowedTenantIds: string[];
}

export interface Config {
  nodeEnv: NodeEnv;
  isProduction: boolean;
  port: number;
  host: string;
  /** Normalized public origin, without a trailing slash. */
  appOrigin: string;
  databaseUrl: string;
  databaseSsl: boolean;
  keys: KeyRing;
  authMode: AuthMode;
  /** Set when authMode is "oidc". */
  oidc: OidcSettings | null;
  /** Lower-case emails of administrators. */
  adminEmails: string[];
  retentionDays: number;
  codeTtlHours: number;
  trustProxy: boolean;
  logLevel: LogLevel;
  /** Absolute path of the built web client. */
  webDist: string;
}

export type Env = Record<string, string | undefined>;

/** Every problem found in the environment, so one restart can fix them all. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The server configuration is not valid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

const MIN_SECRET_BYTES = 32;
const HKDF_SALT = "ground-truth-live:app-secret:v1";
const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const intVar = (message: string, min: number, max: number, fallback: number) =>
  z.coerce
    .number({ error: message })
    .int({ error: message })
    .min(min, { error: message })
    .max(max, { error: message })
    .default(fallback);

const EnvSchema = z.object({
  NODE_ENV: z
    .enum(["production", "development", "test"], { error: "NODE_ENV must be production, development, or test." })
    .default("development"),
  PORT: intVar("PORT must be a port number from 1 to 65535.", 1, 65535, 8080),
  HOST: z.string().default("0.0.0.0"),
  APP_ORIGIN: z.string({
    error: "APP_ORIGIN is required: the public origin, such as https://groundtruth.example.com.",
  }),
  DATABASE_URL: z.string({ error: "DATABASE_URL is required: a postgres:// connection string." }),
  DATABASE_SSL: z.enum(["require", "disable"], { error: "DATABASE_SSL must be require or disable." }).optional(),
  APP_SECRET: z.string({ error: "APP_SECRET is required: at least 32 random bytes, base64." }),
  APP_SECRET_PREVIOUS: z.string().optional(),
  AUTH_MODE: z.enum(["oidc", "dev"], { error: "AUTH_MODE must be oidc or dev." }).default("oidc"),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_SCOPES: z.string().default("openid profile email"),
  OIDC_ALLOWED_EMAIL_DOMAINS: z.string().optional(),
  OIDC_ALLOWED_TENANT_IDS: z.string().optional(),
  ADMIN_EMAILS: z.string().optional(),
  RETENTION_DAYS: intVar("RETENTION_DAYS must be a whole number of days from 1 to 365.", 1, 365, 90),
  CODE_TTL_HOURS: intVar("CODE_TTL_HOURS must be a whole number of hours from 1 to 8760.", 1, 8760, 72),
  TRUST_PROXY: z.stringbool({ error: "TRUST_PROXY must be true or false." }).default(false),
  LOG_LEVEL: z.enum(LOG_LEVELS, { error: `LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}.` }).default("info"),
  WEB_DIST: z.string().optional(),
});

/** Blank values count as unset, so a copied .env.example with empty lines behaves like a missing variable. */
function cleanEnv(env: Env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of Object.keys(EnvSchema.shape)) {
    const value = env[key]?.trim();
    out[key] = value ? value : undefined;
  }
  return out;
}

const csv = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** Derives the per-purpose keys from one secret with HKDF-SHA256. */
export function deriveKeys(secret: Buffer): DerivedKeys {
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, info, 32));
  return {
    token: derive("realtime-token"),
    codeHmac: derive("join-code-hmac"),
    codeEnc: derive("join-code-encryption"),
    state: derive("sign-in-state-encryption"),
  };
}

/** Decodes a base64 or base64url secret, or returns null when it is not one or is too short. */
export function decodeSecret(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return bytes.length >= MIN_SECRET_BYTES ? bytes : null;
}

function parseOrigin(value: string, isProduction: boolean, problems: string[]): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push("APP_ORIGIN must be an origin such as https://groundtruth.example.com.");
    return "";
  }
  const isOrigin = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  if (!["http:", "https:"].includes(url.protocol) || !isOrigin) {
    problems.push(
      "APP_ORIGIN must be a scheme, host, and optional port only, such as https://groundtruth.example.com.",
    );
    return "";
  }
  if (isProduction && url.protocol !== "https:") problems.push("APP_ORIGIN must use https in production.");
  return url.origin;
}

function parseEmails(name: string, value: string | undefined, problems: string[]): string[] {
  const emails = csv(value).map((email) => email.toLowerCase());
  const bad = emails.filter((email) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
  if (bad.length) problems.push(`${name} has entries that are not email addresses.`);
  return emails;
}

function parseOidc(raw: z.output<typeof EnvSchema>, problems: string[]): OidcSettings | null {
  const missing = (
    ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_ALLOWED_EMAIL_DOMAINS"] as const
  ).filter((key) => !raw[key]);
  if (missing.length) {
    problems.push(`AUTH_MODE=oidc needs ${missing.join(", ")}.`);
    return null;
  }
  // Kept exactly as configured: issuer identifiers are compared as given by the provider.
  const issuer = raw.OIDC_ISSUER!;
  try {
    if (new URL(issuer).protocol !== "https:") problems.push("OIDC_ISSUER must be an https URL.");
  } catch {
    problems.push("OIDC_ISSUER must be the identity provider's issuer URL.");
  }
  const domains = csv(raw.OIDC_ALLOWED_EMAIL_DOMAINS).map((d) => d.replace(/^@/, "").toLowerCase());
  if (domains.some((d) => !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))) {
    problems.push("OIDC_ALLOWED_EMAIL_DOMAINS must be a comma list of domains, such as example.com.");
  }
  return {
    issuer,
    clientId: raw.OIDC_CLIENT_ID!,
    clientSecret: raw.OIDC_CLIENT_SECRET!,
    scopes: raw.OIDC_SCOPES,
    allowedEmailDomains: domains,
    allowedTenantIds: csv(raw.OIDC_ALLOWED_TENANT_IDS).map((t) => t.toLowerCase()),
  };
}

/**
 * Reads and validates the environment. Throws ConfigError listing every problem; callers decide how to stop.
 * Tests call this with a plain object.
 */
export function loadConfig(env: Env): Config {
  const parsed = EnvSchema.safeParse(cleanEnv(env));
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  }
  const raw = parsed.data;
  const problems: string[] = [];
  const isProduction = raw.NODE_ENV === "production";

  const appOrigin = parseOrigin(raw.APP_ORIGIN, isProduction, problems);

  if (!/^postgres(ql)?:\/\//.test(raw.DATABASE_URL)) {
    problems.push("DATABASE_URL must be a postgres:// connection string.");
  }

  const secret = decodeSecret(raw.APP_SECRET);
  if (!secret) problems.push("APP_SECRET must be at least 32 random bytes, base64 encoded.");
  let previous: Buffer | null = null;
  if (raw.APP_SECRET_PREVIOUS) {
    previous = decodeSecret(raw.APP_SECRET_PREVIOUS);
    if (!previous) problems.push("APP_SECRET_PREVIOUS must be at least 32 random bytes, base64 encoded.");
  }

  if (raw.AUTH_MODE === "dev" && isProduction) {
    problems.push("AUTH_MODE=dev is for local development and tests. Use AUTH_MODE=oidc in production.");
  }
  const oidc = raw.AUTH_MODE === "oidc" ? parseOidc(raw, problems) : null;
  const adminEmails = parseEmails("ADMIN_EMAILS", raw.ADMIN_EMAILS, problems);

  if (problems.length) throw new ConfigError(problems);

  return {
    nodeEnv: raw.NODE_ENV,
    isProduction,
    port: raw.PORT,
    host: raw.HOST,
    appOrigin,
    databaseUrl: raw.DATABASE_URL,
    databaseSsl: (raw.DATABASE_SSL ?? (isProduction ? "require" : "disable")) === "require",
    keys: { current: deriveKeys(secret!), previous: previous ? deriveKeys(previous) : null },
    authMode: raw.AUTH_MODE,
    oidc,
    adminEmails,
    retentionDays: raw.RETENTION_DAYS,
    codeTtlHours: raw.CODE_TTL_HOURS,
    trustProxy: raw.TRUST_PROXY,
    logLevel: raw.LOG_LEVEL,
    webDist: raw.WEB_DIST ? resolve(raw.WEB_DIST) : DEFAULT_WEB_DIST,
  };
}

/** Just the database settings, for the migration command, which needs no secrets. */
export function loadDatabaseConfig(env: Env): Pick<Config, "databaseUrl" | "databaseSsl"> {
  const url = env.DATABASE_URL?.trim();
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    throw new ConfigError(["DATABASE_URL is required: a postgres:// connection string."]);
  }
  const ssl = env.DATABASE_SSL?.trim() || (env.NODE_ENV?.trim() === "production" ? "require" : "disable");
  if (ssl !== "require" && ssl !== "disable") throw new ConfigError(["DATABASE_SSL must be require or disable."]);
  return { databaseUrl: url, databaseSsl: ssl === "require" };
}
