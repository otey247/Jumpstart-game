// What every REST call the pages make goes through: where requests go, and the error a refused or failed call
// throws. Kept apart from api.ts so the pages that only join a workshop or sign in stay small.

import type { Role } from "@gt/model";
import { ApiError, browserHttp, request, type Http, type Method } from "../store/remote/http.ts";

export { ApiError };

let http: Http | null = null;

/** Where requests go: this page's origin, unless a test says otherwise. */
export function apiHttp(): Http {
  return (http ??= browserHttp());
}

/** Tests: send requests through another fetch (null puts the page's own back). */
export function setApiHttp(next: Http | null): void {
  http = next;
}

export function api<T = unknown>(method: Method, path: string, body?: unknown): Promise<T> {
  return request<T>(apiHttp(), method, path, body);
}

export const ROLES: readonly Role[] = ["facilitator", "scribe", "participant"];
export const isRole = (v: unknown): v is Role => ROLES.includes(v as Role);
export const isoOrNull = (v: unknown): string | null =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null;
export const ymd = (v: unknown): string => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
