import type { z } from "zod";
import { badRequest } from "./errors.ts";

/**
 * Validates a request body with zod and returns the parsed value. A missing body counts as `{}`, so endpoints whose
 * fields are all optional accept an empty request. The first problem becomes the error message: schemas give their
 * own sentence for anything a person types; everything else gets a message that names the field.
 */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const field = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    throw badRequest("invalid_request", `The request has a field that is not accepted: ${issue.keys.join(", ")}.`);
  }
  if (issue.code === "invalid_type" && issue.path.length === 0) {
    throw badRequest("invalid_request", "Send the request body as a JSON object.");
  }
  // Messages written in the schemas are full sentences ending in a period; zod's defaults are not.
  const message = /\.$/.test(issue.message) ? issue.message : `Check the ${field || "request"} value and try again.`;
  throw badRequest("invalid_request", message, field || undefined);
}

/** Validates query-string parameters the same way. */
export const parseQuery = parseBody;
