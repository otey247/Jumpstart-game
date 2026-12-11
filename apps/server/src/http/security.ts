import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import { sessionHandle, sessionIdHash } from "../crypto.ts";
import { HttpError } from "./errors.ts";

export interface RateLimitRule {
  max: number;
  /** Milliseconds. */
  timeWindow: number;
}

/** Request budgets per client IP, unless noted (docs/architecture.md, "REST API"). */
export interface RateLimitSettings {
  /** Every API route without its own rule. */
  global: RateLimitRule;
  /** Each of /api/join and /api/join/preview. */
  join: RateLimitRule;
  /**
   * Failed code lookups (no such code, or not shaped like one) on /api/join and /api/join/preview together. A room
   * joining together behind one network gets in; guessing codes does not.
   */
  failedJoins: RateLimitRule;
  /** Each /api/auth/* route. */
  auth: RateLimitRule;
  /** Suggestions, per session rather than per IP: pair with sessionRateLimitKey. */
  suggestions: RateLimitRule;
}

const MINUTE_MS = 60_000;

export const DEFAULT_RATE_LIMITS: RateLimitSettings = {
  global: { max: 300, timeWindow: MINUTE_MS },
  join: { max: 60, timeWindow: MINUTE_MS },
  failedJoins: { max: 50, timeWindow: 15 * MINUTE_MS },
  auth: { max: 20, timeWindow: MINUTE_MS },
  suggestions: { max: 10, timeWindow: MINUTE_MS },
};

/** Entries kept before expired windows are swept, so a scan of many addresses cannot grow the map for long. */
const ATTEMPT_SWEEP_AT = 10_000;

/**
 * Counts failures per key in fixed windows: the first failure opens a window of `rule.timeWindow`, and a key with
 * `rule.max` failures in its window is blocked until the window ends. Kept in memory: the server runs as a single
 * replica.
 */
export class FailedAttempts {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly rule: RateLimitRule,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until the key may try again, or 0 when it is not blocked. */
  blockedFor(key: string): number {
    const window = this.windows.get(key);
    if (!window) return 0;
    const left = window.resetAt - this.now();
    if (left <= 0) {
      this.windows.delete(key);
      return 0;
    }
    return window.count >= this.rule.max ? left : 0;
  }

  record(key: string): void {
    const now = this.now();
    const window = this.windows.get(key);
    if (window && window.resetAt > now) window.count += 1;
    else this.windows.set(key, { count: 1, resetAt: now + this.rule.timeWindow });
    if (this.windows.size >= ATTEMPT_SWEEP_AT) {
      for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
    }
  }
}

/**
 * The proxy trust for TRUST_PROXY=true: one proxy, the platform's ingress, stands between clients and the server, so
 * only the immediate peer is trusted and the client address is the one that proxy appended to X-Forwarded-For.
 * Entries further left were sent by the client and can say anything: trusting every hop would let any client choose
 * the address its rate limits are counted against. (Fastify treats a plain hop count as trusting no proxy at all, so
 * this is a function.)
 */
export const trustIngressHop = (_address: string, hop: number): boolean => hop === 0;

/**
 * Rate-limit key for per-session budgets: the session handle, or the client IP without a session. The handle names
 * the session without being a credential, so the limiter's memory holds nothing worth stealing.
 */
export function sessionRateLimitKey(request: FastifyRequest): string {
  const token = request.sessionToken();
  return token ? `session:${sessionHandle(sessionIdHash(token))}` : `ip:${request.ip}`;
}

/** The content security policy, directive by directive (docs/architecture.md, "Security headers"). */
export const CSP_DIRECTIVES: Record<string, string[]> = {
  "default-src": ["'self'"],
  "script-src": ["'self'"],
  // Card faces carry style attributes; inline scripts stay forbidden.
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'"],
  "connect-src": ["'self'"],
  "worker-src": ["'self'"],
  "manifest-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'none'"],
  "frame-ancestors": ["'none'"],
  "form-action": ["'self'"],
};

export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The path of a request URL, without its query string. */
export const pathOf = (url: string): string => {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
};

export const isApiPath = (url: string): boolean => {
  const path = pathOf(url);
  return path === "/api" || path.startsWith("/api/");
};

/**
 * Whether a request is for the REST API: its path is under /api, or the router matched it to an API route. The path
 * alone is not enough: the router decodes percent-escapes (`/%61pi/join`) and accepts absolute-form targets
 * (`POST http://host/api/join`), so a test of the raw URL would let such requests reach API routes while skipping
 * the Origin check and the rate limits. The route alone is not enough either: the web app's catch-all route also
 * matches unknown /api paths.
 */
export const isApiRequest = (request: FastifyRequest): boolean =>
  isApiPath(request.url) || isApiPath(request.routeOptions.url ?? "");

const isJsonContentType = (value: string | undefined): boolean =>
  value !== undefined && value.split(";", 1)[0]!.trim().toLowerCase() === "application/json";

/**
 * Security headers, the cross-site request checks, `no-store` on the API, rate limits, and a JSON-only body parser.
 * Register before any route: the rate limiter attaches itself to routes as they are added.
 */
export async function installSecurity(app: FastifyInstance, config: Config, limits: RateLimitSettings): Promise<void> {
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
    strictTransportSecurity: config.isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
    xFrameOptions: { action: "deny" },
  });

  await app.register(fastifyRateLimit, {
    global: true,
    max: limits.global.max,
    timeWindow: limits.global.timeWindow,
    // Budgets cover the REST API. The app shell and its assets load in bursts from rooms that share one address.
    allowList: (request) => !isApiRequest(request),
    errorResponseBuilder: () =>
      new HttpError(429, "rate_limited", "Too many requests from this network. Wait a minute and try again."),
  });

  // A state-changing request must come from the app itself: a JSON body (which a cross-site form cannot send) and
  // our own Origin (which browsers set on every such request). Session cookies are SameSite=Lax as a second line.
  app.addHook("onRequest", async (request) => {
    if (!STATE_CHANGING.has(request.method) || !isApiRequest(request)) return;
    if (request.headers.origin !== config.appOrigin) {
      throw new HttpError(403, "origin_not_allowed", "This request must come from the Ground Truth live app.");
    }
    if (!isJsonContentType(request.headers["content-type"])) {
      throw new HttpError(403, "json_required", "Send the request with Content-Type: application/json.");
    }
  });

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("permissions-policy", PERMISSIONS_POLICY);
    if (isApiRequest(request)) reply.header("cache-control", "no-store");
    return payload;
  });

  // JSON is the only body the API accepts. An empty body counts as no body, so bodyless DELETE requests can still
  // carry the JSON content type the check above asks for.
  const parseJson = app.getDefaultJsonParser("error", "error") as (
    request: FastifyRequest,
    body: string,
    done: (err: Error | null, body?: unknown) => void,
  ) => void;
  app.removeAllContentTypeParsers();
  app.addContentTypeParser<string>("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body.length === 0) return done(null, undefined);
    parseJson(request, body, done);
  });
}
