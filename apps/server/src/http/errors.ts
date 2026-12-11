import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * An error a person can act on. Every API error leaves the server as
 * `{ "error": { "code": "snake_case", "message": "Sentence a person can act on." } }`.
 */
export class HttpError extends Error {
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

export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | HttpError, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof HttpError) return sendError(reply, error);
    const known = error.code ? FRAMEWORK_ERRORS[error.code] : undefined;
    if (known) return sendError(reply, known);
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
