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

/** Probes run every few seconds; logging each one would drown everything else. */
const QUIET_PATHS = new Set(["/healthz", "/readyz"]);

export function loggerOptions(config: Config, stream?: LogStream): LoggerOptions {
  const options: LoggerOptions = {
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    serializers: {
      // The query string is left out: it can carry an authorization code or a return path.
      req: (request) => ({ method: request.method, url: pathOf(request.url), remoteAddress: request.ip }),
    },
  };
  if (stream) options.stream = stream;
  else if (config.nodeEnv === "development" && process.stdout.isTTY) {
    options.transport = { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } };
  }
  return options;
}

export const logController = (): LogController =>
  new LogController({ disableRequestLogging: (request) => QUIET_PATHS.has(pathOf(request.url)) });
