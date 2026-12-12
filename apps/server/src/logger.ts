import { createRequire } from "node:module";
import { LogController, type FastifyServerOptions } from "fastify";
import type { Config } from "./config.ts";
import { pathOf } from "./http/security.ts";

type LoggerOptions = Exclude<FastifyServerOptions["logger"], boolean | undefined>;

/** Where log lines go when not stdout: anything with `write`, such as a test's capture buffer. */
export interface LogStream {
  write(line: string): void;
}

/**
 * Defense in depth: the app never logs these on purpose, and these paths blank them if a log call ever does.
 * Note text, names typed into notes, join codes, tokens, cookies, and request bodies never belong in logs.
 */
export const REDACT_PATHS = [
  "req.headers.cookie",
  "req.headers.authorization",
  "req.body",
  "res.headers['set-cookie']",
  "headers.cookie",
  "headers.authorization",
  "headers['set-cookie']",
  "cookie",
  "cookies",
  "authorization",
  "body",
  "payload",
  "token",
  "sessionToken",
  "accessToken",
  "idToken",
  "refreshToken",
  "access_token",
  "id_token",
  "refresh_token",
  "code",
  "joinCode",
  "plainCode",
  "displayName",
  "text",
  "*.cookie",
  "*.authorization",
  "*.body",
  "*.token",
  "*.access_token",
  "*.id_token",
  "*.refresh_token",
  "*.joinCode",
  "*.plainCode",
  "*.displayName",
  "*.text",
];

/**
 * Error fields that can carry the values of a failing statement. Postgres puts the row's values in `detail` ("Key
 * (name)=(…) already exists") and the failing context in `where`; some drivers attach the bound `parameters` or the
 * internal query. Any of them could hold a display name or other client data, so they never reach the log.
 */
export const PRIVATE_ERROR_FIELDS = ["detail", "where", "parameters", "internalQuery"] as const;

const PRIVATE_ERROR_FIELD_SET: ReadonlySet<string> = new Set(PRIVATE_ERROR_FIELDS);
const ERROR_DEPTH = 4;

/**
 * pino's error serializer, minus the fields above: type, message, stack, and the error's other own properties, with
 * causes and aggregated errors serialized the same way.
 */
export function serializeError(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error)) return err;
  const out: Record<string, unknown> = {
    type: err.constructor?.name ?? err.name,
    message: err.message,
    stack: err.stack,
  };
  for (const [key, value] of Object.entries(err)) {
    if (key in out) continue;
    out[key] = PRIVATE_ERROR_FIELD_SET.has(key) ? "[redacted]" : value;
  }
  if (depth < ERROR_DEPTH) {
    if (err.cause !== undefined) out.cause = serializeError(err.cause, depth + 1);
    if (err instanceof AggregateError) out.errors = err.errors.map((e: unknown) => serializeError(e, depth + 1));
  }
  return out;
}

/** Probes run every few seconds; logging each one would drown everything else. */
const QUIET_PATHS = new Set(["/healthz", "/readyz", "/servingz"]);

/**
 * Route parameters that hold personal data. A request's log line names them and leaves out their values: a member
 * is addressed by email (`/api/workshops/:wid/members/:email`).
 */
export const PRIVATE_PARAMS: ReadonlySet<string> = new Set(["email"]);

/** What the request serializer reads of a request. */
export interface LoggedRequest {
  method: string;
  url: string;
  ip: string;
  /** The route the request matched: its pattern, or nothing when no route did. */
  routeOptions?: { url?: string };
  params?: unknown;
}

/**
 * The path a request is logged with: the path it asked for, without the query string, which can carry an
 * authorization code or a return path. When its route has a parameter that holds personal data, the route's pattern
 * instead, with every other parameter filled in, so the line still says which workshop it was about. The pattern is
 * the router's, so it holds whether the request was served or refused, and however the client spelled the address.
 */
export function loggedPath(request: LoggedRequest): string {
  const path = pathOf(request.url);
  const pattern = request.routeOptions?.url;
  const params = request.params;
  if (!pattern || typeof params !== "object" || params === null) return path;
  if (!Object.keys(params).some((name) => PRIVATE_PARAMS.has(name))) return path;
  const values = new Map(Object.entries(params));
  return pattern.replace(/:([A-Za-z0-9_]+)/g, (named: string, name: string) => {
    const value = values.get(name);
    return PRIVATE_PARAMS.has(name) || typeof value !== "string" ? named : encodeURIComponent(value);
  });
}

/**
 * The path of pino-pretty, or null when it cannot be loaded. It is a development dependency, so the production image
 * has none.
 */
export function findPrettyPrinter(
  resolve: (id: string) => string = createRequire(import.meta.url).resolve,
): string | null {
  try {
    return resolve("pino-pretty");
  } catch {
    return null;
  }
}

/** Where the process writes its log: whether stdout is a terminal, and how to find pino-pretty. */
export interface LogOutput {
  terminal: boolean;
  findPrettyPrinter: () => string | null;
}

const PROCESS_OUTPUT: LogOutput = { terminal: process.stdout.isTTY === true, findPrettyPrinter };

/**
 * One JSON object a line, or readable lines in development on a terminal when pino-pretty can be loaded. Without it,
 * as in the production image started with NODE_ENV=development, the log stays JSON rather than failing to start.
 */
export function loggerOptions(config: Config, stream?: LogStream, output: LogOutput = PROCESS_OUTPUT): LoggerOptions {
  const options: LoggerOptions = {
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    serializers: {
      req: (request) => ({ method: request.method, url: loggedPath(request), remoteAddress: request.ip }),
      err: (err) => serializeError(err) as { type: string; message: string; stack: string },
    },
  };
  if (stream) options.stream = stream;
  else if (config.nodeEnv === "development" && output.terminal) {
    // The path itself, so pino loads the very file found here.
    const target = output.findPrettyPrinter();
    if (target) options.transport = { target, options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } };
  }
  return options;
}

export const logController = (): LogController =>
  new LogController({ disableRequestLogging: (request) => QUIET_PATHS.has(pathOf(request.url)) });
