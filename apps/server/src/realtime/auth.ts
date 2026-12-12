// Who may open which realtime document (docs/architecture.md, "Realtime"). The token says who is asking; the
// database decides what they may do, every time a document is opened.

import { createHash } from "node:crypto";
import { docAccess, type DocRef, type Grant, type RealtimeAuthFailure, type Role } from "@gt/model";
import type { FastifyBaseLogger } from "fastify";
import { resolveGrant, type AdminAccessAuditor } from "../access.ts";
import type { Principal } from "../auth/principal.ts";
import { loadSession } from "../auth/sessions.ts";
import type { Config } from "../config.ts";
import { idHashFromHandle } from "../crypto.ts";
import type { Db } from "../db/pool.ts";
import { isDatabaseUnreachable } from "../http/errors.ts";
import { listTables } from "../workshops/queries.ts";
import { verifyRealtimeToken, type RealtimeClaims } from "./token.ts";

/** A refusal Hocuspocus sends to the provider as the authenticationFailed reason. Plain object: nothing to print. */
export interface AuthFailure {
  reason: RealtimeAuthFailure;
}

export const authFailure = (reason: RealtimeAuthFailure): AuthFailure => ({ reason });

export const isAuthFailure = (value: unknown): value is AuthFailure =>
  typeof value === "object" && value !== null && !(value instanceof Error) && "reason" in value;

/** Who a document connection belongs to and what it may do, decided when it authenticates. */
export interface Viewer {
  principalId: string;
  /** The opaque per-person id other devices see in awareness (presenceIdOf). */
  presenceId: string;
  sessionHandle: string;
  /** Set for staff, so a membership change finds their connections. */
  staffUserId: string | null;
  role: Role;
  /** The tables a scribe writes; empty for the other roles. */
  scribeTables: string[];
  /**
   * The table awareness shows: a guest's table (a scribe's own, or the one a participant follows), a staff scribe's
   * only table, or null.
   */
  tableId: string | null;
  /** The name other devices see: what a guest typed when joining, a staff member's name. */
  displayName: string;
  workshopId: string;
  ref: DocRef;
  access: "read" | "write";
  /** When the session ends unless it is extended (epoch ms): the server closes its connections then. */
  expiresAt: number;
}

/**
 * The id awareness shows for a person: a one-way digest of the principal id, so every device of one staff member
 * shares it, while a guest's session handle never reaches other devices.
 */
export function presenceIdOf(principalId: string): string {
  return `p_${createHash("sha256").update(principalId).digest("base64url").slice(0, 22)}`;
}

/** The revocation keys that end a viewer's connection, with what ending it means. */
export function revocationKeys(viewer: Viewer): string[] {
  const keys = [`s:${viewer.sessionHandle}`, `a:${viewer.workshopId}`, `d:${viewer.workshopId}`];
  if (viewer.staffUserId) keys.push(`m:${viewer.workshopId}:${viewer.staffUserId}`);
  if (viewer.ref.tableId !== undefined) keys.push(`t:${viewer.workshopId}:${viewer.ref.tableId}`);
  return keys;
}

/**
 * Changes that end connections, in order. A connection checks the log when it finishes authenticating and once it
 * is set up, so a change that lands while it was being set up still ends it. Entries are kept for a few minutes,
 * far longer than a connection takes to set up.
 */
export class Revocations {
  private seq = 0;
  private entries: Array<{ seq: number; at: number; key: string }> = [];

  constructor(
    private readonly keepMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  get current(): number {
    return this.seq;
  }

  add(key: string): void {
    this.seq += 1;
    const at = this.now();
    this.entries.push({ seq: this.seq, at, key });
    const first = this.entries.findIndex((e) => at - e.at < this.keepMs);
    if (first > 0) this.entries = this.entries.slice(first);
  }

  /** The most recent of `keys` added after `seq`, or null. */
  since(seq: number, keys: readonly string[]): string | null {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i]!;
      if (entry.seq <= seq) break;
      if (keys.includes(entry.key)) return entry.key;
    }
    return null;
  }
}

interface GrantFacts {
  grant: Grant;
  /** Every table of the workshop. */
  tableIds: string[];
}

interface Cached<T> {
  at: number;
  value: Promise<T>;
}

export interface AuthSettings {
  /** How long a session lookup is reused (docs/architecture.md: 30 seconds). */
  sessionTtlMs: number;
  /** How long a grant is reused across the documents one device opens together. */
  grantTtlMs: number;
}

export const DEFAULT_AUTH_SETTINGS: AuthSettings = { sessionTtlMs: 30_000, grantTtlMs: 2_000 };

const PRUNE_AT = 1_000;

/** How often, at most, checks the database could not answer are logged: an outage fails every device's. */
const UNANSWERED_LOG_MS = 60_000;

function displayNameOf(principal: Principal): string {
  if (principal.kind === "guest") return principal.displayName;
  return principal.name || principal.email.slice(0, Math.max(0, principal.email.indexOf("@")));
}

export interface AuthDeps {
  config: Config;
  db: Db;
  adminAccess: AdminAccessAuditor;
  log: FastifyBaseLogger;
}

/** Decides each document connection: the token, then the session and grant from the database (cached briefly). */
export class RealtimeAuth {
  readonly revocations = new Revocations();
  private readonly sessions = new Map<string, Cached<Principal | null>>();
  private readonly grants = new Map<string, Cached<GrantFacts | null> & { workshopId: string; handle: string }>();
  /** Checks the database could not answer since the last line about them. */
  private unanswered = { count: 0, loggedAt: -Infinity };

  constructor(
    private readonly deps: AuthDeps,
    private readonly settings: AuthSettings = DEFAULT_AUTH_SETTINGS,
  ) {}

  /**
   * The viewer for a token and a document, with the revocation sequence it was decided at. Throws an AuthFailure:
   * token-invalid, session-ended, no-access, or unavailable when the database did not answer.
   */
  async authenticate(token: string, ref: DocRef): Promise<{ viewer: Viewer; seq: number }> {
    let claims: RealtimeClaims;
    try {
      claims = await verifyRealtimeToken(this.deps.config.keys, token);
    } catch {
      throw authFailure("token-invalid");
    }
    if (claims.wid !== ref.workshopId) throw authFailure("no-access");
    // A change that lands while the database is read decides again with fresh facts.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const seq = this.revocations.current;
      const viewer = await this.viewerFor(claims, ref);
      if (!this.revocations.since(seq, revocationKeys(viewer))) return { viewer, seq };
    }
    throw authFailure("unavailable");
  }

  private async viewerFor(claims: RealtimeClaims, ref: DocRef): Promise<Viewer> {
    const principal = await this.session(claims.sid);
    if (!principal) throw authFailure("session-ended");
    if (principal.id !== claims.sub) throw authFailure("token-invalid");
    const facts = await this.grant(principal, ref.workshopId);
    if (!facts) throw authFailure("no-access");
    if (ref.tableId !== undefined && !facts.tableIds.includes(ref.tableId)) throw authFailure("no-access");
    const access = docAccess(facts.grant, ref);
    if (access === "none") throw authFailure("no-access");
    const scribeTables =
      facts.grant.role === "scribe" ? facts.grant.tableIds.filter((id) => facts.tableIds.includes(id)) : [];
    return {
      principalId: principal.id,
      presenceId: presenceIdOf(principal.id),
      sessionHandle: principal.sessionHandle,
      staffUserId: principal.kind === "staff" ? principal.userId : null,
      role: facts.grant.role,
      scribeTables,
      tableId: principal.kind === "guest" ? principal.tableId : scribeTables.length === 1 ? scribeTables[0]! : null,
      displayName: displayNameOf(principal),
      workshopId: ref.workshopId,
      ref,
      access,
      expiresAt: principal.expiresAt.getTime(),
    };
  }

  /**
   * When a session ends, read again from the database (a staff session slides with use), or null when it has ended
   * already. Throws an AuthFailure ("unavailable") when the database did not answer.
   */
  async sessionExpiry(handle: string): Promise<number | null> {
    this.sessions.delete(handle);
    const principal = await this.session(handle);
    return principal ? principal.expiresAt.getTime() : null;
  }

  private async session(handle: string): Promise<Principal | null> {
    const idHash = idHashFromHandle(handle);
    if (!idHash) throw authFailure("token-invalid");
    const now = Date.now();
    let cached = this.sessions.get(handle);
    if (!cached || now - cached.at >= this.settings.sessionTtlMs) {
      const value = loadSession(this.deps.db, idHash).then((loaded) => {
        if (!loaded) return null;
        const { principal } = loaded;
        // ADMIN_EMAILS decides, as on every request (request-principal.ts).
        if (principal.kind === "staff") principal.isAdmin = this.deps.config.adminEmails.includes(principal.email);
        return principal;
      });
      const entry: Cached<Principal | null> = { at: now, value };
      this.sessions.set(handle, entry);
      value.catch(() => {
        if (this.sessions.get(handle) === entry) this.sessions.delete(handle);
      });
      prune(this.sessions, now, this.settings.sessionTtlMs);
      cached = entry;
    }
    const principal = await cached.value.catch((err: unknown) => this.unavailable(err));
    return principal && principal.expiresAt.getTime() > now ? principal : null;
  }

  private async grant(principal: Principal, workshopId: string): Promise<GrantFacts | null> {
    const key = `${principal.sessionHandle}|${workshopId}`;
    const now = Date.now();
    let cached = this.grants.get(key);
    if (!cached || now - cached.at >= this.settings.grantTtlMs) {
      const value = (async (): Promise<GrantFacts | null> => {
        const access = await resolveGrant(this.deps, principal, workshopId);
        if (!access) return null;
        const tableIds = (await listTables(this.deps.db, workshopId)).map((t) => t.id);
        return { grant: access.grant, tableIds };
      })();
      const entry = { at: now, value, workshopId, handle: principal.sessionHandle };
      this.grants.set(key, entry);
      value.catch(() => {
        if (this.grants.get(key) === entry) this.grants.delete(key);
      });
      prune(this.grants, now, this.settings.grantTtlMs);
      cached = entry;
    }
    return cached.value.catch((err: unknown) => this.unavailable(err));
  }

  /**
   * Refuses a check whose session or grant could not be read: the device tries again later. The database being out
   * of reach is logged at its first failure and then at most once a minute, with the count since the last line;
   * anything else is a fault, logged each time.
   */
  private unavailable(err: unknown): never {
    if (isAuthFailure(err)) throw err;
    if (isDatabaseUnreachable(err)) {
      this.unanswered.count += 1;
      const now = Date.now();
      if (now - this.unanswered.loggedAt >= UNANSWERED_LOG_MS) {
        this.deps.log.warn(
          { err, failures: this.unanswered.count },
          "Could not check realtime access with the database",
        );
        this.unanswered = { count: 0, loggedAt: now };
      }
    } else {
      this.deps.log.error({ err }, "Could not authorize a realtime connection");
    }
    throw authFailure("unavailable");
  }

  /** Drops what is cached for a session: it ended, or its name or table changed. */
  forgetSession(handle: string): void {
    this.sessions.delete(handle);
    for (const [key, entry] of this.grants) if (entry.handle === handle) this.grants.delete(key);
  }

  /** Drops the grants cached for a workshop: its status, members, or tables changed. */
  forgetWorkshop(workshopId: string): void {
    for (const [key, entry] of this.grants) if (entry.workshopId === workshopId) this.grants.delete(key);
  }
}

function prune<T extends { at: number }>(map: Map<string, T>, now: number, ttl: number): void {
  if (map.size < PRUNE_AT) return;
  for (const [key, entry] of map) if (now - entry.at >= ttl) map.delete(key);
}
