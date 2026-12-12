import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * An error a person can act on. Every API error leaves the server as
 * `{ "error": { "code": "snake_case", "message": "Sentence a person can act on." } }`.
 */
export class HttpError extends Error {
  /** Seconds to wait before trying again, sent as Retry-After when set. */
  retryAfterS: number | undefined;

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** The request field at fault, when there is one, so a form can point at it. */
    readonly field?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * A stored document over its cost budget: the server will not open it (docs/security.md, "Realtime cost and message
 * budgets"). Routes that know which table it belongs to say so in their own message.
 */
export class DocumentTooLarge extends HttpError {
  constructor(
    /** The document's name, for logs; never shown. */
    readonly doc: string,
    readonly cost: number,
    message = "Part of this workshop holds more than the server can open at once, so it can't be read or changed. An administrator can recover it.",
  ) {
    super(409, "document_too_large", message);
    this.name = "DocumentTooLarge";
  }
}

/** A server-side change refused: it would take its document over its cost budget. */
export class DocumentFull extends HttpError {
  constructor(
    readonly doc: string,
    readonly cost: number,
    message = "This table holds as much as one table can, so it can't take this change.",
  ) {
    super(409, "document_full", message);
    this.name = "DocumentFull";
  }
}

/** A server-side change refused: it would take its workshop past its bounds (realtime/bounds.ts). */
export class WorkshopFull extends HttpError {
  constructor(
    readonly doc: string,
    message = "This workshop holds as much as one workshop can, so it can't take this change.",
  ) {
    super(409, "workshop_full", message);
    this.name = "WorkshopFull";
  }
}

export const badRequest = (code: string, message: string, field?: string) => new HttpError(400, code, message, field);
export const unauthenticated = (message = "Sign in to continue.") => new HttpError(401, "unauthenticated", message);
export const forbidden = (message: string, code = "forbidden") => new HttpError(403, code, message);
export const notFound = (message: string, code = "not_found") => new HttpError(404, code, message);
export const conflict = (code: string, message: string) => new HttpError(409, code, message);
export const gone = (code: string, message: string) => new HttpError(410, code, message);

export interface ErrorBody {
  error: { code: string; message: string; field?: string };
}

export function errorBody(code: string, message: string, field?: string): ErrorBody {
  return { error: field ? { code, message, field } : { code, message } };
}

function sendError(reply: FastifyReply, err: HttpError): void {
  if (err.retryAfterS !== undefined) void reply.header("retry-after", String(err.retryAfterS));
  void reply.code(err.statusCode).send(errorBody(err.code, err.message, err.field));
}

/** Errors Fastify itself raises while reading a request, translated into messages a person can act on. */
const FRAMEWORK_ERRORS: Record<string, HttpError> = {
  FST_ERR_CTP_INVALID_JSON_BODY: new HttpError(400, "invalid_json", "The request body is not valid JSON."),
  FST_ERR_CTP_BODY_TOO_LARGE: new HttpError(413, "payload_too_large", "The request is too large."),
  FST_ERR_CTP_INVALID_MEDIA_TYPE: new HttpError(415, "unsupported_media_type", "Send the request body as JSON."),
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: new HttpError(400, "bad_request", "The request body length is not valid."),
  FST_ERR_BAD_URL: new HttpError(400, "bad_request", "The address is not valid."),
};

/**
 * Error codes of a database that cannot be reached or is not taking connections: refused, reset, or timed-out
 * connections, and PostgreSQL's connection exceptions (class 08), shutdowns (57P01 to 57P03), and too many clients.
 */
const DATABASE_UNREACHABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);

/** Whether an error means the database is out of reach for now, rather than a fault in the request or the code. */
export function isDatabaseUnreachable(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && (DATABASE_UNREACHABLE.has(code) || /^08[0-9A-Z]{3}$/.test(code))) return true;
  // pg's own messages for a pool that cannot connect, a connection that drops, and a connection that gives no
  // answer to a query (db/pool.ts, QUERY_TIMEOUT_MS), which carry no code.
  const message = err instanceof Error ? err.message : "";
  return /^(timeout exceeded when trying to connect|Connection terminated|Query read timeout$)/.test(message);
}

/** Seconds a client waits before trying again while the database is out of reach. */
const DATABASE_RETRY_AFTER_S = 30;

export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | HttpError, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof HttpError) return sendError(reply, error);
    const known = error.code ? FRAMEWORK_ERRORS[error.code] : undefined;
    if (known) return sendError(reply, known);
    if (isDatabaseUnreachable(error)) {
      // An outage, not a bug: the request can succeed as it is once the database answers again.
      request.log.warn({ err: error }, "A request could not reach the database");
      void reply.header("retry-after", String(DATABASE_RETRY_AFTER_S));
      return sendError(
        reply,
        new HttpError(503, "unavailable", "This can't be done right now. Try again in a minute."),
      );
    }
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      request.log.info({ errorCode: error.code, status }, "Request refused");
      return sendError(reply, new HttpError(status, "bad_request", "The request could not be processed."));
    }
    request.log.error({ err: error }, "Request failed");
    return sendError(
      reply,
      new HttpError(500, "internal_error", "Something went wrong on our side. Try again in a moment."),
    );
  });
}
