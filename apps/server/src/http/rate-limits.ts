import { isIPv6 } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Principal } from "../auth/principal.ts";
import { TokenBucket } from "../token-bucket.ts";
import { errorBody } from "./errors.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * How the request budgets count an API route. "address": against the address ceiling only, without looking up
     * the session, for the server clock, which must answer at once and without the database. "none": against neither,
     * for logout, which has a budget of its own so that no other traffic can keep a device from signing out.
     */
    budget?: "address" | "none";
  }
}

/** A budget that holds `max` requests and refills at `max` every `timeWindow`: a quiet key may send `max` at once. */
export interface RateLimitRule {
  max: number;
  /** Milliseconds. */
  timeWindow: number;
}

/** Request budgets (docs/security.md, "Rate limits"). An address is an IPv4 address or an IPv6 /64. */
export interface RateLimitSettings {
  /** Every API request from one address, counted before its session is looked up: the ceiling on its work. */
  address: RateLimitRule;
  /** API requests from one address without a verified session, including those with a cookie that matches none. */
  unverified: RateLimitRule;
  /** API requests of one verified session. */
  session: RateLimitRule;
  /** /api/join and /api/join/preview together, per address. */
  join: RateLimitRule;
  /**
   * Failed code lookups (no such code, or not shaped like one) per address, on both join routes together. Each
   * successful join from the address in the window allows one more, up to EARNED_FAILURES_MAX.
   */
  failedJoins: RateLimitRule;
  /**
   * Failed code lookups across the server in one failedJoins window that raise the guard: while it is up, an address
   * may fail GUARDED_FAILURES times a window, plus once for each successful join from it.
   */
  failedJoinsAlarm: number;
  /** Each sign-in route (login, callback, dev), per address. */
  auth: RateLimitRule;
  /**
   * Logout per address, apart from every other budget: each one may delete a session, so a flood of made-up cookies
   * must not turn into unbounded database work.
   */
  logout: RateLimitRule;
  /** Suggestions per verified session. */
  suggestions: RateLimitRule;
  /**
   * Suggestions to one table from all its sessions together. Joining again makes a new session with a budget of its
   * own, and the server stores the table's private document with each suggestion.
   */
  tableSuggestions: RateLimitRule;
}

const MINUTE_MS = 60_000;

/**
 * Sized for two rooms behind one address, each with 3 facilitator devices, 6 scribes, and 120 participants (258
 * devices). A device that joins sends about eight API requests, three of them before it has a session; a reconnect
 * after a restart sends up to four; a device then measures the server clock (three requests) every five minutes.
 */
export const DEFAULT_RATE_LIMITS: RateLimitSettings = {
  // Two rooms joining in the same minute: about 2,100 requests. Then about 50 a second, sustained.
  address: { max: 3_000, timeWindow: MINUTE_MS },
  // Two rooms joining: about 800 requests before the devices have sessions.
  unverified: { max: 1_200, timeWindow: MINUTE_MS },
  // A device's own traffic is a few requests a minute; bursts of a few dozen when a facilitator works.
  session: { max: 120, timeWindow: MINUTE_MS },
  // Two rooms joining: about 520 previews and joins, with room for retries.
  join: { max: 600, timeWindow: MINUTE_MS },
  failedJoins: { max: 50, timeWindow: 15 * MINUTE_MS },
  failedJoinsAlarm: 1_000,
  // Two rooms' staff signing in, with retries.
  auth: { max: 20, timeWindow: MINUTE_MS },
  // Every device of two rooms signing out in the same minute, twice over.
  logout: { max: 600, timeWindow: MINUTE_MS },
  suggestions: { max: 10, timeWindow: MINUTE_MS },
  // A table of twenty people sending three each in the same minute.
  tableSuggestions: { max: 60, timeWindow: MINUTE_MS },
};

/** Failures a successful join can earn its address in one window: two rooms' worth. */
export const EARNED_FAILURES_MAX = 300;
/**
 * Failures an address may make in a window while the guard is up, before its successful joins earn more: enough for
 * the first people of a room to mistype the code a couple of times before anyone gets in.
 */
export const GUARDED_FAILURES = 3;

/** Keys kept before full buckets and expired windows are swept. */
const SWEEP_AT = 10_000;
/**
 * The most failed-lookup windows kept, about 35 MB. Each lasts a whole window, so addresses that each fail once (a
 * flood from many IPv6 networks costs an attacker little) would otherwise hold memory without bound. Past it, the
 * oldest tenth goes: those addresses start again with the allowance a new one gets, which the flood itself gives every
 * new address anyway.
 */
export const MAX_LOOKUP_WINDOWS = 200_000;
/** The shortest time between sweeps, so a scan of many addresses costs one pass a second at most. */
const SWEEP_GAP_MS = 1_000;

/** An address with a port, as some proxies write it in X-Forwarded-For: "192.0.2.1:5000" or "[2001:db8::1]:443". */
const WITH_PORT = /^(?:\[([^\]]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):\d{1,5}$/;

/** The 16-bit groups an IPv6 address stands for, zone left out. `address` is one `isIPv6` accepts. */
function ipv6Groups(address: string): number[] {
  const [text = ""] = address.split("%", 1);
  // A dotted IPv4 ending ("::ffff:203.0.113.7") stands for the last two groups.
  const groups = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [parseInt(group, 16)];
          const [a = 0, b = 0, c = 0, d = 0] = group.split(".").map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const gap = text.indexOf("::");
  if (gap === -1) return groups(text);
  const before = groups(text.slice(0, gap));
  const after = groups(text.slice(gap + 2));
  return [...before, ...new Array<number>(Math.max(0, 8 - before.length - after.length)).fill(0), ...after];
}

/**
 * The key an address is counted under: IPv4 as is (and IPv4-mapped IPv6 as IPv4), IPv6 by its /64, since one home,
 * phone, or network gets a whole /64 and could otherwise multiply every budget. A port is dropped, so that each
 * connection through a proxy that writes one does not count as an address of its own. Text that is no address is
 * kept as it is, in lower case.
 */
export function addressKey(ip: string): string {
  const withPort = WITH_PORT.exec(ip);
  const address = withPort ? (withPort[1] ?? withPort[2] ?? ip) : ip;
  if (!isIPv6(address)) return address.toLowerCase();
  const groups = ipv6Groups(address);
  if (groups.length !== 8 || groups.some((group) => !(group >= 0 && group <= 0xffff))) return address.toLowerCase();
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  // The network's first address, written the short way: the groups after the last one that is not zero are "::".
  const network = [g0, g1, g2, g3];
  while (network.length > 0 && network[network.length - 1] === 0) network.pop();
  return `${network.map((group) => (group ?? 0).toString(16)).join(":")}::`;
}

/**
 * Token buckets by key, kept in process memory (the server runs as one replica). A full bucket is no different from a
 * new one, so full buckets are dropped and the map holds only keys that sent requests lately.
 */
export class Buckets {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly rate: number;
  private sweptAt = -Infinity;

  constructor(
    private readonly rule: RateLimitRule,
    private readonly now: () => number = Date.now,
  ) {
    this.rate = rule.max / (rule.timeWindow / 1000);
  }

  /** Takes one request from the key's budget: 0 when it fits, else the milliseconds until it would. */
  take(key: string): number {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      this.sweep();
      bucket = new TokenBucket(this.rate, this.rule.max, this.now);
      this.buckets.set(key, bucket);
    }
    return bucket.take() ? 0 : Math.max(1, bucket.waitFor(1));
  }

  get size(): number {
    return this.buckets.size;
  }

  private sweep(): void {
    if (this.buckets.size < SWEEP_AT) return;
    const now = this.now();
    if (now - this.sweptAt < SWEEP_GAP_MS) return;
    this.sweptAt = now;
    for (const [key, bucket] of this.buckets) if (bucket.full) this.buckets.delete(key);
  }
}

interface LookupWindow {
  failures: number;
  joins: number;
  resetAt: number;
}

/**
 * Failed code lookups per address, in fixed windows that open with the address's first lookup result. An address may
 * fail `rule.max` times in a window, plus once for each successful join from it (up to EARNED_FAILURES_MAX), so a
 * room's typos never lock the room out while guessing gets nowhere. Across the server, `alarm` failures in one window
 * raise a guard that lasts a window from the last failure that kept it up: meanwhile the allowance an address starts
 * with drops to GUARDED_FAILURES, so many addresses guessing together get a few tries each, and one join buys one try
 * however the address came by a code.
 */
export class FailedLookups {
  private readonly windows = new Map<string, LookupWindow>();
  private serverFailures = 0;
  private serverResetAt = -Infinity;
  private guardUntil = -Infinity;
  private sweptAt = -Infinity;

  constructor(
    private readonly rule: RateLimitRule,
    private readonly alarm: number,
    private readonly now: () => number = Date.now,
    /** Called when the guard goes up. */
    private readonly onGuard: (failures: number) => void = () => undefined,
    private readonly maxWindows = MAX_LOOKUP_WINDOWS,
  ) {}

  /** Addresses with a window open. */
  get size(): number {
    return this.windows.size;
  }

  get guarded(): boolean {
    return this.now() < this.guardUntil;
  }

  /** Milliseconds until the address may look up a code again, or 0 when it may now. */
  blockedFor(key: string): number {
    const window = this.current(key);
    if (!window) return 0;
    const base = this.guarded ? Math.min(GUARDED_FAILURES, this.rule.max) : this.rule.max;
    const allowed = base + Math.min(window.joins, EARNED_FAILURES_MAX);
    return window.failures >= allowed ? window.resetAt - this.now() : 0;
  }

  recordFailure(key: string): void {
    const now = this.now();
    this.open(key, now).failures += 1;
    if (now >= this.serverResetAt) {
      this.serverFailures = 0;
      this.serverResetAt = now + this.rule.timeWindow;
    }
    this.serverFailures += 1;
    if (this.serverFailures >= this.alarm) {
      const raised = now >= this.guardUntil;
      this.guardUntil = now + this.rule.timeWindow;
      if (raised) this.onGuard(this.serverFailures);
    }
  }

  recordJoin(key: string): void {
    this.open(key, this.now()).joins += 1;
  }

  private current(key: string): LookupWindow | undefined {
    const window = this.windows.get(key);
    if (window && window.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return window;
  }

  private open(key: string, now: number): LookupWindow {
    let window = this.current(key);
    if (!window) {
      this.sweep(now);
      if (this.windows.size >= this.maxWindows) this.dropOldest(Math.ceil(this.maxWindows / 10));
      window = { failures: 0, joins: 0, resetAt: now + this.rule.timeWindow };
      this.windows.set(key, window);
    }
    return window;
  }

  /**
   * Drops the oldest windows, many at a time: a Map keeps what it deleted until it grows again, so finding the oldest
   * one at a time would walk past every window deleted before it.
   */
  private dropOldest(count: number): void {
    let left = count;
    for (const key of this.windows.keys()) {
      this.windows.delete(key);
      left -= 1;
      if (left === 0) return;
    }
  }

  private sweep(now: number): void {
    if (this.windows.size < SWEEP_AT || now - this.sweptAt < SWEEP_GAP_MS) return;
    this.sweptAt = now;
    for (const [key, window] of this.windows) if (window.resetAt <= now) this.windows.delete(key);
  }
}

const NETWORK_MESSAGE = "Too many requests from this network. Wait a minute and try again.";
const DEVICE_MESSAGE = "Too many requests from this device. Wait a minute and try again.";

/** Answers 429 `rate_limited` with the wait in retry-after. */
export function refuse(reply: FastifyReply, waitMs: number, message = NETWORK_MESSAGE): FastifyReply {
  return reply
    .code(429)
    .header("retry-after", String(Math.max(1, Math.ceil(waitMs / 1000))))
    .send(errorBody("rate_limited", message));
}

/** The verified principal, or null without one, or when the session cannot be looked up right now. */
async function verified(request: FastifyRequest): Promise<Principal | null> {
  if (!request.sessionToken()) return null;
  try {
    return await request.principal();
  } catch {
    // The route that needs the session fails on its own; a request that does not still deserves an answer.
    return null;
  }
}

/**
 * The request budgets of one server. Each API request spends from its address's ceiling first, before its session is
 * looked up; then from its verified session's budget, or, without one, from its address's budget for requests
 * without a session. Some routes add a budget of their own. Everything lives in process memory: the server runs as
 * one replica.
 */
export class RequestLimits {
  private readonly addresses: Buckets;
  private readonly unverified: Buckets;
  private readonly sessions: Buckets;

  constructor(
    readonly settings: RateLimitSettings,
    readonly now: () => number = Date.now,
  ) {
    this.addresses = new Buckets(settings.address, now);
    this.unverified = new Buckets(settings.unverified, now);
    this.sessions = new Buckets(settings.session, now);
  }

  /** onRequest hook for API requests: the address ceiling, before any work is done for the request. */
  readonly ceiling = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    if (request.routeOptions.config.budget === "none") return undefined;
    const wait = this.addresses.take(addressKey(request.ip));
    return wait > 0 ? refuse(reply, wait) : undefined;
  };

  /** onRequest hook for API requests, after the cross-site checks: the session's budget, or the address's. */
  readonly bySession = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    if (request.routeOptions.config.budget !== undefined) return undefined;
    const principal = await verified(request);
    if (principal) {
      const wait = this.sessions.take(principal.sessionHandle);
      return wait > 0 ? refuse(reply, wait, DEVICE_MESSAGE) : undefined;
    }
    const wait = this.unverified.take(addressKey(request.ip));
    return wait > 0 ? refuse(reply, wait) : undefined;
  };

  /** A route hook that spends from a budget per address, shared by every route it is given to. */
  perAddress(rule: RateLimitRule): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined> {
    const buckets = new Buckets(rule, this.now);
    return async (request, reply) => {
      const wait = buckets.take(addressKey(request.ip));
      return wait > 0 ? refuse(reply, wait) : undefined;
    };
  }

  /**
   * A route hook that spends from a budget per verified session. A request without one is left to the route, which
   * refuses it: it has already spent from its address's budget.
   */
  perSession(rule: RateLimitRule): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined> {
    const buckets = new Buckets(rule, this.now);
    return async (request, reply) => {
      const principal = await verified(request);
      if (!principal) return undefined;
      const wait = buckets.take(principal.sessionHandle);
      return wait > 0 ? refuse(reply, wait, DEVICE_MESSAGE) : undefined;
    };
  }
}
