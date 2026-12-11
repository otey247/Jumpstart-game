import type { FastifyRequest } from "fastify";
import { forbidden, unauthenticated } from "../http/errors.ts";
import type { GuestPrincipal, Principal, StaffPrincipal } from "./principal.ts";

export async function requirePrincipal(request: FastifyRequest): Promise<Principal> {
  const principal = await request.principal();
  if (!principal) throw unauthenticated();
  return principal;
}

export async function requireStaff(request: FastifyRequest): Promise<StaffPrincipal> {
  const principal = await requirePrincipal(request);
  if (principal.kind !== "staff") {
    throw forbidden("Sign in with your work account to do this.", "staff_only");
  }
  return principal;
}

export async function requireGuest(request: FastifyRequest): Promise<GuestPrincipal> {
  const principal = await requirePrincipal(request);
  if (principal.kind !== "guest") {
    throw forbidden("Only people who joined with a code can change these settings.", "guest_only");
  }
  return principal;
}
