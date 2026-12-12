// REST calls to the live server: JSON in and out, the server's own message when it says no. State-changing
// requests always carry Content-Type: application/json (the server's cross-site check asks for it, bodyless DELETE
// included). Nothing here logs: request bodies hold names and codes.

import { cleanLine, isRecord, own } from "@gt/model";
import { StoreError } from "../types.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Where the API is and how to reach it. In the browser: this page's origin and window.fetch. */
export interface Http {
  /** The app's origin, for example "https://live.example.com". Paths are appended to it. */
  readonly origin: string;
  readonly fetch: FetchLike;
}

/** A request the server refused, or one that never reached it (status 0, code "network"). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Whether a request failed because the server is away: nothing answered (no network), or the answer was 502, 503,
 * or 504, which the platform gives while the server restarts and the server gives while it can't reach its
 * database. A device that keeps the workshop then carries on from its own copy. Any other answer is the server's.
 */
export const serverAway = (err: unknown): boolean =>
  err instanceof ApiError && (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504);

export const NETWORK_MESSAGE = "Can't reach the workshop server. Check the connection and try again.";
const FALLBACK: Record<number, string> = {
  401: "Sign in again to continue.",
  403: "You don't have access to that.",
  404: "That isn't here anymore.",
  409: "That can't be done right now.",
  413: "That file is too large.",
  429: "Too many requests at once. Wait a minute and try again.",
};
const SERVER_TROUBLE = "The workshop server had a problem. Try again in a moment.";

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface RequestOptions {
  signal?: AbortSignal;
}

/** The browser's API access: same origin, the page's fetch. */
export function browserHttp(): Http {
  return { origin: location.origin, fetch: (input, init) => fetch(input, init) };
}

/**
 * One JSON request. Resolves with the parsed body (undefined for 204), rejects with ApiError carrying the
 * server's code and message, or code "network" when the server could not be reached. AbortError passes through.
 */
export async function request<T>(
  http: Http,
  method: Method,
  path: string,
  body?: unknown,
  opts: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (method !== "GET") headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await http.fetch(http.origin + path, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new ApiError(0, "network", NETWORK_MESSAGE);
  }
  if (res.status === 204) return undefined as T;
  let data: unknown;
  try {
    const text = await res.text();
    data = text ? (JSON.parse(text) as unknown) : null;
  } catch (err) {
    if (isAbort(err)) throw err;
    data = null;
  }
  if (!res.ok) throw errorOf(res.status, data);
  return data as T;
}

function errorOf(status: number, data: unknown): ApiError {
  const e = isRecord(data) ? own(data, "error") : undefined;
  const code = isRecord(e) && typeof own(e, "code") === "string" ? cleanLine(own(e, "code"), 64) : "";
  const message = isRecord(e) ? cleanLine(own(e, "message"), 400) : "";
  const fallback = status >= 500 ? SERVER_TROUBLE : (FALLBACK[status] ?? "That didn't work. Try again.");
  return new ApiError(status, code || `http_${status}`, message || fallback);
}

export const isAbort = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";

/** A failed request as the store reports it: the server's message, with a code views can act on. */
export function storeErrorOf(err: unknown): StoreError {
  if (err instanceof StoreError) return err;
  if (!(err instanceof ApiError)) return new StoreError("failed", "That change couldn't be saved. Try again.");
  if (err.status === 0 || err.status === 429 || err.status >= 500) return new StoreError("unavailable", err.message);
  if (err.code === "last_table") return new StoreError("last-table", err.message);
  if (err.status === 401 || err.status === 403) return new StoreError("forbidden", err.message);
  if (err.status === 404) return new StoreError("missing", err.message);
  return new StoreError("invalid", err.message);
}
