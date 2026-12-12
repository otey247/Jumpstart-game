import fastifyHelmet from "@fastify/helmet";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import { HttpError } from "./errors.ts";
import type { RequestLimits } from "./rate-limits.ts";

/**
 * The proxy trust for TRUST_PROXY=true: one proxy, the platform's ingress, stands between clients and the server, so
 * only the immediate peer is trusted and the client address is the one that proxy appended to X-Forwarded-For.
 * Entries further left were sent by the client and can say anything: trusting every hop would let any client choose
 * the address its rate limits are counted against. (Fastify treats a plain hop count as trusting no proxy at all, so
 * this is a function.)
 */
export const trustIngressHop = (_address: string, hop: number): boolean => hop === 0;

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
 * Security headers, the request budgets, the cross-site request checks, `no-store` on the API, and a JSON-only body
 * parser. Register before any route: a route gets the hooks registered before it.
 */
export async function installSecurity(app: FastifyInstance, config: Config, limits: RequestLimits): Promise<void> {
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
    strictTransportSecurity: config.isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
    xFrameOptions: { action: "deny" },
  });

  // Budgets cover the REST API. The app shell and its assets load in bursts from rooms that share one address. The
  // address ceiling comes first, before any work is done for a request.
  app.addHook("onRequest", async (request, reply) =>
    isApiRequest(request) ? limits.ceiling(request, reply) : undefined,
  );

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

  // Then the session's budget, which needs the session looked up, once the cross-site checks have passed.
  app.addHook("onRequest", async (request, reply) =>
    isApiRequest(request) ? limits.bySession(request, reply) : undefined,
  );

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("permissions-policy", PERMISSIONS_POLICY);
    if (isApiRequest(request)) reply.header("cache-control", "no-store");
    return payload;
  });

  app.removeAllContentTypeParsers();
  addJsonParser(app);
}

/**
 * The most values and keys a JSON text can hold, counted from its punctuation without parsing it: one for each `{`,
 * `[`, `,`, and `:` outside strings, and one more. Every value but the first of an array or object follows a comma,
 * the first follows the bracket that opens it, and every key's value follows a colon. Counting stops past `most`.
 */
export function jsonValues(text: string, most = Infinity): number {
  let count = 1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if ((c === 0x2c || c === 0x3a || c === 0x5b || c === 0x7b) && ++count > most) {
      return count;
    }
  }
  return count;
}

/** A route's own limit on the values of its JSON bodies: what JSON.parse builds grows with them, not with bytes alone. */
export interface JsonValueLimit {
  values: number;
  refusal: () => HttpError;
}

/**
 * JSON is the only body the API accepts. An empty body counts as no body, so bodyless DELETE requests can still carry
 * the JSON content type the checks above ask for. With `limit`, for the routes registered in the same plugin, a body
 * with more values is refused before it is parsed.
 */
export function addJsonParser(app: FastifyInstance, limit?: JsonValueLimit): void {
  const parseJson = app.getDefaultJsonParser("error", "error") as (
    request: FastifyRequest,
    body: string,
    done: (err: Error | null, body?: unknown) => void,
  ) => void;
  app.addContentTypeParser<string>("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body.length === 0) return done(null, undefined);
    if (limit && jsonValues(body, limit.values) > limit.values) return done(limit.refusal());
    parseJson(request, body, done);
  });
}
