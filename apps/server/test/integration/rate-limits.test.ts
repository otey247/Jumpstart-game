// Request budgets for rooms behind one network address (docs/security.md, "Rate limits"): a room joins together and
// works without a refusal, while forged cookies, guessing, and floods from one address stay bounded.

import { randomBytes } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { sessionIdHash } from "../../src/crypto.ts";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_RATE_LIMITS, GUARDED_FAILURES, type RateLimitSettings } from "../../src/http/rate-limits.ts";
import { errorCode, ORIGIN, resetDatabase, startServer, testConfig, testPool, type Browser } from "./helpers.ts";
import type { TestServer } from "./helpers.ts";
import { FAST_REALTIME, inDays, LiveServer, RELAXED_LIMITS } from "./live.ts";

/** The one address a venue's devices share. */
const VENUE = "203.0.113.50";

let db: Db;
/** Where workshops are set up ahead of the day, with budgets no test reaches. Shares the database and secret. */
let office: TestServer;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  office = await startServer(db, { overrides: { rateLimits: RELAXED_LIMITS } });
});

afterAll(async () => {
  await office.close();
  await db.end();
});

/** A clock for the budgets that moves only when a test moves it. */
class Clock {
  now = Date.now();
  readonly read = () => this.now;
  advance(ms: number): void {
    this.now += ms;
  }
}

async function limitedServer(clock: Clock, rateLimits: Partial<RateLimitSettings> = {}, logs?: string[]) {
  return startServer(db, {
    ...(logs ? { config: testConfig({ LOG_LEVEL: "info" }) } : {}),
    overrides: {
      rateLimits: { ...DEFAULT_RATE_LIMITS, ...rateLimits },
      rateLimitClock: clock.read,
      ...(logs ? { logStream: { write: (line: string) => void logs.push(line) } } : {}),
    },
  });
}

interface Room {
  workshopId: string;
  email: string;
  roomCode: string;
  tables: string[];
  scribeCodes: string[];
}

/** A workshop with six tables, a room code, and a scribe code per table, set up ahead of the day. */
async function setUpRoom(n: number): Promise<Room> {
  const organizer = office.browser();
  const email = `facilitator${n}@example.com`;
  await organizer.signIn(email);
  const workshop = await organizer.createWorkshop({
    client: `Room ${n}`,
    date: inDays(1),
    tables: Array.from({ length: 6 }, (_, i) => ({ name: `Table ${i + 1}` })),
  });
  const tables = workshop.tables.map((t) => t.id);
  const roomCode = (await organizer.createCode(workshop.id, { kind: "room" })).code;
  const scribeCodes: string[] = [];
  for (const tableId of tables)
    scribeCodes.push((await organizer.createCode(workshop.id, { kind: "scribe", tableId })).code);
  return { workshopId: workshop.id, email, roomCode, tables, scribeCodes };
}

type Role = "facilitator" | "scribe" | "participant";

interface Device {
  room: Room;
  role: Role;
  index: number;
  browser: Browser;
}

/** A room's devices: 3 facilitator devices, a scribe per table, and 120 participants, all at the venue. */
function devicesOf(server: TestServer, room: Room): Device[] {
  const device = (role: Role, index: number): Device => ({
    room,
    role,
    index,
    browser: server.browser(undefined, VENUE),
  });
  return [
    ...Array.from({ length: 3 }, (_, i) => device("facilitator", i)),
    ...Array.from({ length: 6 }, (_, i) => device("scribe", i)),
    ...Array.from({ length: 120 }, (_, i) => device("participant", i)),
  ];
}

/** Every answer the devices got, to check at the end. */
class Answers {
  readonly statuses: number[] = [];
  readonly refused: string[] = [];

  record(what: string, res: LightMyRequestResponse): LightMyRequestResponse {
    this.statuses.push(res.statusCode);
    if (res.statusCode >= 400) this.refused.push(`${what}: ${res.statusCode} ${errorCode(res)}`);
    return res;
  }
}

/** What the web client asks for when a device opens the workshop, or comes back after a reconnect. */
async function openWorkshop(device: Device, answers: Answers, reconnect = false): Promise<void> {
  const { browser, room } = device;
  if (!reconnect) {
    answers.record("me", await browser.get("/api/me"));
    answers.record("workshop", await browser.get(`/api/workshops/${room.workshopId}`));
  }
  answers.record("token", await browser.get(`/api/workshops/${room.workshopId}/realtime-token`));
  for (let i = 0; i < 3; i += 1) answers.record("time", await browser.get("/api/time"));
}

/** Signs a device in, or joins it with its code, as the join and home pages do. */
async function arrive(device: Device, answers: Answers, typo = false): Promise<void> {
  const { browser, room, role, index } = device;
  answers.record("first me", await browser.get("/api/me"));
  if (role === "facilitator") {
    answers.record("sign-in", await browser.post("/api/auth/dev", { email: room.email }));
  } else {
    const code = role === "scribe" ? room.scribeCodes[index]! : room.roomCode;
    if (typo) {
      // The wrong last character: a code that does not exist, which counts as a failed lookup.
      const wrong = code.slice(0, -1) + (code.endsWith("Z") ? "Y" : "Z");
      expect((await browser.post("/api/join/preview", { code: wrong })).statusCode).toBe(404);
    }
    answers.record("preview", await browser.post("/api/join/preview", { code }));
    const tableId = role === "participant" ? room.tables[index % room.tables.length] : undefined;
    answers.record("join", await browser.post("/api/join", { code, displayName: `Person ${index}`, tableId }));
  }
  await openWorkshop(device, answers);
}

/** Runs `work` for every device, a batch at a time, moving the clock evenly across `spanMs`. */
async function spread(devices: Device[], clock: Clock, spanMs: number, work: (d: Device, i: number) => Promise<void>) {
  const batch = 16;
  const step = spanMs / Math.ceil(devices.length / batch);
  for (let i = 0; i < devices.length; i += batch) {
    await Promise.all(devices.slice(i, i + batch).map((d, j) => work(d, i + j)));
    clock.advance(step);
  }
}

describe("a room behind one address", () => {
  it("joins within a minute, reconnects all at once, and works for an hour without a refusal", async () => {
    const clock = new Clock();
    const server = await limitedServer(clock);
    try {
      const room = await setUpRoom(1);
      const devices = devicesOf(server, room);
      const answers = new Answers();

      await spread(devices, clock, 60_000, (d) => arrive(d, answers));
      // The server restarts: every device reconnects at the same moment.
      await Promise.all(devices.map((d) => openWorkshop(d, answers, true)));
      // An hour of work: the clock measured every five minutes, a suggestion from each participant, and the
      // facilitators' control room reloaded now and then.
      for (let minute = 5; minute <= 60; minute += 5) {
        clock.advance(5 * 60_000);
        await Promise.all(
          devices.map(async (d) => {
            for (let i = 0; i < 3; i += 1) answers.record("time", await d.browser.get("/api/time"));
            if (d.role === "participant" && d.index % 12 === minute / 5 - 1) {
              const tableId = room.tables[d.index % room.tables.length];
              answers.record(
                "suggestion",
                await d.browser.post(`/api/workshops/${room.workshopId}/suggestions`, {
                  tableId,
                  kind: "find-out",
                  text: `Question ${d.index}`,
                }),
              );
            }
            if (d.role === "facilitator") await openWorkshop(d, answers);
          }),
        );
      }

      expect(answers.refused).toEqual([]);
      expect(answers.statuses.length).toBeGreaterThan(129 * 8 + 129 * 4 + 129 * 36);
    } finally {
      await server.close();
    }
  });

  it("works for two rooms at once, joining in the same minute and reconnecting together", async () => {
    const clock = new Clock();
    const server = await limitedServer(clock);
    try {
      const rooms = [await setUpRoom(2), await setUpRoom(3)];
      const [first, second] = rooms.map((room) => devicesOf(server, room));
      // The two rooms' devices arrive interleaved.
      const devices = first!.flatMap((d, i) => [d, second![i]!]);
      const answers = new Answers();

      await spread(devices, clock, 60_000, (d, i) => arrive(d, answers, i % 10 === 0));
      await Promise.all(devices.map((d) => openWorkshop(d, answers, true)));

      expect(answers.refused).toEqual([]);
      const sessions = await db.query("SELECT count(*)::int AS n FROM sessions WHERE workshop_id = ANY($1)", [
        rooms.map((r) => r.workshopId),
      ]);
      expect(sessions.rows[0].n).toBe(2 * 126);
    } finally {
      await server.close();
    }
  });
});

/** A well-formed session cookie that names no session. */
const forgedCookie = () => `gt_sid=${randomBytes(32).toString("base64url")}`;

describe("forged cookies", () => {
  it("share the address's budget, while each verified session keeps its own", async () => {
    const clock = new Clock();
    const server = await limitedServer(clock, {
      unverified: { max: 5, timeWindow: 60_000 },
      session: { max: 5, timeWindow: 60_000 },
    });
    try {
      const room = await setUpRoom(4);
      // Two participants joined earlier from elsewhere; their sessions now come from the venue.
      const people: Browser[] = [];
      for (let i = 0; i < 2; i += 1) {
        const elsewhere = server.browser(undefined, `198.51.100.${20 + i}`);
        await elsewhere.join(room.roomCode, `Person ${i}`, room.tables[0]);
        const atVenue = server.browser(undefined, VENUE);
        for (const [name, value] of elsewhere.cookies) atVenue.cookies.set(name, value);
        people.push(atVenue);
      }

      const forged = () =>
        server.app.inject({ method: "GET", url: "/api/me", remoteAddress: VENUE, headers: { cookie: forgedCookie() } });
      for (let i = 0; i < 5; i += 1) expect((await forged()).statusCode).toBe(200);
      const refused = await forged();
      expect(refused.statusCode).toBe(429);
      expect(errorCode(refused)).toBe("rate_limited");

      // A verified session has its own budget, untouched by the forged cookies.
      for (let i = 0; i < 5; i += 1) expect((await people[0]!.get("/api/me")).statusCode).toBe(200);
      const tired = await people[0]!.get("/api/me");
      expect(tired.statusCode).toBe(429);
      expect(tired.json().error.message).toBe("Too many requests from this device. Wait a minute and try again.");
      expect((await people[1]!.get("/api/me")).statusCode).toBe(200);

      // A cookie copied from a verified session is that session: it does not get a budget of its own.
      const copy = server.browser(undefined, "198.51.100.30");
      for (const [name, value] of people[0]!.cookies) copy.cookies.set(name, value);
      expect((await copy.get("/api/me")).statusCode).toBe(429);
    } finally {
      await server.close();
    }
  });
});

/** A pool that counts the queries whose SQL holds `fragment`. */
function countingQueries(pool: Db, fragment: string): { db: Db; count: () => number } {
  let count = 0;
  const db = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (...args: unknown[]) => {
          const sql = args[0];
          if (typeof sql === "string" && sql.includes(fragment)) count += 1;
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db, count: () => count };
}

/** A pool that counts session lookups. */
function countingLookups(pool: Db): { db: Db; lookups: () => number } {
  const counting = countingQueries(pool, "FROM sessions s");
  return { db: counting.db, lookups: counting.count };
}

describe("the address ceiling", () => {
  it("bounds every request from one address and the session lookups they cause", async () => {
    const clock = new Clock();
    const counting = countingLookups(db);
    const server = await startServer(counting.db, {
      overrides: {
        rateLimits: {
          ...DEFAULT_RATE_LIMITS,
          address: { max: 40, timeWindow: 60_000 },
          unverified: { max: 10, timeWindow: 60_000 },
        },
        rateLimitClock: clock.read,
      },
    });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 100; i += 1) {
        const res = await server.app.inject({
          method: "GET",
          url: "/api/me",
          remoteAddress: VENUE,
          headers: { cookie: forgedCookie() },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses.filter((s) => s === 200)).toHaveLength(10);
      expect(statuses.filter((s) => s === 429)).toHaveLength(90);
      // Each request under the ceiling was looked up once; none past it was.
      expect(counting.lookups()).toBe(40);

      // The ceiling covers the server clock and verified sessions too, and comes back as time passes.
      expect((await server.browser(undefined, VENUE).get("/api/time")).statusCode).toBe(429);
      clock.advance(1_500);
      expect((await server.browser(undefined, VENUE).get("/api/time")).statusCode).toBe(200);
      expect((await server.browser(undefined, "198.51.100.40").get("/api/time")).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("leaves logout out of every other budget, and bounds the deletes a flood of logouts causes", async () => {
    const clock = new Clock();
    const deletes = countingQueries(db, "DELETE FROM sessions");
    const server = await startServer(deletes.db, {
      overrides: {
        rateLimits: {
          ...DEFAULT_RATE_LIMITS,
          address: { max: 2, timeWindow: 60_000 },
          logout: { max: 5, timeWindow: 60_000 },
        },
        rateLimitClock: clock.read,
      },
    });
    try {
      const room = await setUpRoom(5);
      const elsewhere = server.browser(undefined, "198.51.100.50");
      await elsewhere.join(room.roomCode, "Leaving Soon", room.tables[0]);
      const atVenue = server.browser(undefined, VENUE);
      for (const [name, value] of elsewhere.cookies) atVenue.cookies.set(name, value);
      const token = atVenue.cookies.get("gt_sid")!;

      for (let i = 0; i < 2; i += 1) expect((await atVenue.get("/api/me")).statusCode).toBe(200);
      expect((await atVenue.get("/api/me")).statusCode).toBe(429);
      expect((await atVenue.post("/api/auth/logout")).statusCode).toBe(204);
      const left = await db.query("SELECT 1 FROM sessions WHERE id_hash = $1", [sessionIdHash(token)]);
      expect(left.rowCount).toBe(0);

      // Made-up cookies, each of which the server would try to delete: the logout budget stops them.
      const before = deletes.count();
      const statuses: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const res = await server.app.inject({
          method: "POST",
          url: "/api/auth/logout",
          remoteAddress: "192.0.2.77",
          headers: { origin: ORIGIN, "content-type": "application/json", cookie: forgedCookie() },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses.filter((s) => s === 204)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(35);
      expect(deletes.count() - before).toBe(5);
      // The flood spends only its own address's budget.
      const other = server.browser(undefined, "198.51.100.51");
      await other.join(room.roomCode, "Leaving Later", room.tables[0]);
      expect((await other.post("/api/auth/logout")).statusCode).toBe(204);
    } finally {
      await server.close();
    }
  });
});

describe("failed code lookups", () => {
  it("lock out a guessing address and not a room whose people mistype", async () => {
    const clock = new Clock();
    const server = await limitedServer(clock);
    try {
      const room = await setUpRoom(6);
      const devices = devicesOf(server, room).filter((d) => d.role !== "facilitator");
      const answers = new Answers();
      // Every other person mistypes once: 63 failed lookups, more than an address may make without joins.
      await spread(devices, clock, 60_000, (d, i) => arrive(d, answers, i % 2 === 0));
      expect(answers.refused).toEqual([]);

      const guess = (code: string) =>
        server.app.inject({
          method: "POST",
          url: "/api/join/preview",
          remoteAddress: "192.0.2.66",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: JSON.stringify({ code }),
        });
      for (let i = 0; i < 50; i += 1) {
        const code = `${randomBytes(4)
          .toString("hex")
          .toUpperCase()
          .replace(/[^A-Z]/g, "X")}ZZZZ`.slice(0, 8);
        expect([400, 404]).toContain((await guess(code)).statusCode);
      }
      const blocked = await guess(room.roomCode);
      expect(blocked.statusCode).toBe(429);
      expect(errorCode(blocked)).toBe("too_many_attempts");

      // The room still gets in, typos and all.
      const late = server.browser(undefined, VENUE);
      expect((await late.post("/api/join/preview", { code: "ZZZZ-ZZZY" })).statusCode).toBe(404);
      expect(
        (await late.post("/api/join", { code: room.roomCode, displayName: "Late", tableId: null })).statusCode,
      ).toBe(201);
    } finally {
      await server.close();
    }
  });

  it("give each address a few tries, and one more for each join, while failures across the server are high", async () => {
    const clock = new Clock();
    const logs: string[] = [];
    const server = await limitedServer(clock, { failedJoinsAlarm: 40 }, logs);
    try {
      const room = await setUpRoom(7);
      const atVenue = () => server.browser(undefined, VENUE);
      for (let i = 0; i < 3; i += 1) await atVenue().join(room.roomCode, `Early ${i}`, room.tables[0]);

      const preview = (address: string, code: string) =>
        server.app.inject({
          method: "POST",
          url: "/api/join/preview",
          remoteAddress: address,
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: JSON.stringify({ code }),
        });
      // Twenty addresses guess twice each: forty failures across the server raise the guard.
      for (let a = 1; a <= 20; a += 1) {
        for (let i = 0; i < 2; i += 1) expect((await preview(`192.0.2.${a}`, "ZZZZ-ZZZZ")).statusCode).toBe(404);
      }
      const warning = logs.find((line) => line.includes("Many failed code lookups"));
      expect(warning).toBeDefined();
      expect(warning).not.toContain("ZZZZ");

      // A new address gets a few tries: enough for the first people of a room to mistype.
      for (let i = 0; i < GUARDED_FAILURES; i += 1) {
        expect((await preview("192.0.2.99", "ZZZZ-ZZZY")).statusCode).toBe(404);
      }
      expect(errorCode(await preview("192.0.2.99", room.roomCode))).toBe("too_many_attempts");
      // A room whose first arrivals mistype gets in once someone types the code right.
      const late = server.browser(undefined, "198.51.100.60");
      for (let i = 0; i < GUARDED_FAILURES - 1; i += 1) {
        expect((await late.post("/api/join/preview", { code: "ZZZZ-ZZZY" })).statusCode).toBe(404);
      }
      expect((await late.post("/api/join", { code: room.roomCode, displayName: "On time" })).statusCode).toBe(201);
      expect((await late.post("/api/join/preview", { code: "ZZZZ-ZZZX" })).statusCode).toBe(404);
      expect((await late.post("/api/join/preview", { code: room.roomCode })).statusCode).toBe(200);
      // An address that holds a code cannot join once and guess on: each join buys one more try, no more.
      const holder = server.browser(undefined, "192.0.2.150");
      expect((await holder.post("/api/join", { code: room.roomCode, displayName: "Guesser" })).statusCode).toBe(201);
      for (let i = 0; i < GUARDED_FAILURES + 1; i += 1) {
        expect((await preview("192.0.2.150", "ZZZZ-ZZZW")).statusCode).toBe(404);
      }
      expect(errorCode(await preview("192.0.2.150", room.roomCode))).toBe("too_many_attempts");
      // Each guesser has what is left of those few tries, then is blocked, a good code or not.
      for (let i = 2; i < GUARDED_FAILURES; i += 1) {
        expect((await preview("192.0.2.1", "ZZZZ-ZZZZ")).statusCode).toBe(404);
      }
      expect(errorCode(await preview("192.0.2.1", room.roomCode))).toBe("too_many_attempts");
      // The venue, where people have joined, keeps its allowance for typos.
      expect((await preview(VENUE, "ZZZZ-ZZZY")).statusCode).toBe(404);
      expect((await preview(VENUE, "ZZZZ-ZZZX")).statusCode).toBe(404);
      expect((await atVenue().post("/api/join", { code: room.roomCode, displayName: "Later" })).statusCode).toBe(201);

      // The guard lifts a window after the failures stop.
      clock.advance(DEFAULT_RATE_LIMITS.failedJoins.timeWindow);
      expect((await preview("192.0.2.99", room.roomCode)).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("IPv6 clients", () => {
  it("are counted per /64, and IPv4-mapped addresses as IPv4", async () => {
    const clock = new Clock();
    const server = await limitedServer(clock, { failedJoins: { max: 2, timeWindow: 60_000 } });
    try {
      const preview = (address: string) =>
        server.app.inject({
          method: "POST",
          url: "/api/join/preview",
          remoteAddress: address,
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: JSON.stringify({ code: "ZZZZ-ZZZZ" }),
        });
      expect((await preview("2001:db8:a:b::1")).statusCode).toBe(404);
      expect((await preview("2001:db8:a:b:ffff:1:2:3")).statusCode).toBe(404);
      expect((await preview("2001:db8:a:b::99")).statusCode).toBe(429);
      expect((await preview("2001:db8:a:c::1")).statusCode).toBe(404);

      expect((await preview("::ffff:192.0.2.200")).statusCode).toBe(404);
      expect((await preview("192.0.2.200")).statusCode).toBe(404);
      expect((await preview("::ffff:192.0.2.200")).statusCode).toBe(429);
    } finally {
      await server.close();
    }
  });

  it("are counted per /64 behind the platform's ingress, for requests and realtime sockets", async () => {
    const clock = new Clock();
    const proxied = await startServer(db, {
      config: testConfig({ TRUST_PROXY: "true" }),
      overrides: {
        rateLimits: { ...DEFAULT_RATE_LIMITS, address: { max: 2, timeWindow: 60_000 } },
        rateLimitClock: clock.read,
      },
    });
    try {
      const time = (forwardedFor: string) =>
        proxied.app.inject({
          method: "GET",
          url: "/api/time",
          remoteAddress: "10.0.0.5",
          headers: { "x-forwarded-for": forwardedFor },
        });
      expect((await time("2001:db8:1:2::1")).statusCode).toBe(200);
      expect((await time("192.0.2.1, 2001:db8:1:2::2")).statusCode).toBe(200);
      expect((await time("2001:db8:1:2::3")).statusCode).toBe(429);
      expect((await time("2001:db8:1:3::3")).statusCode).toBe(200);
    } finally {
      await proxied.close();
    }

    const live = await LiveServer.start(db, {
      config: testConfig({ TRUST_PROXY: "true" }),
      overrides: { realtime: { ...FAST_REALTIME, maxSocketsPerAddress: 2 } },
    });
    const sockets: WebSocket[] = [];
    const open = (forwardedFor: string) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(live.url, { headers: { origin: ORIGIN, "x-forwarded-for": forwardedFor } });
        sockets.push(ws);
        ws.once("open", () => resolve(101));
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("error", () => resolve(0));
      });
    try {
      expect(await open("2001:db8:5:6::1")).toBe(101);
      expect(await open("2001:db8:5:6::2")).toBe(101);
      expect(await open("2001:db8:5:6:7::3")).toBe(429);
      expect(await open("2001:db8:5:7::1")).toBe(101);
    } finally {
      for (const ws of sockets) ws.terminate();
      await live.close();
    }
  });
});
