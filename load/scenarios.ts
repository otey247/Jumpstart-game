// Resilience scenarios (docs/capacity.md, "Resilience"): each plays a room, breaks something on purpose, and checks
// what must hold. Every check is a pass or a fail, printed with what was measured.
import * as Y from "yjs";
import WebSocket from "ws";
import * as encoding from "lib0/encoding";
import pg from "pg";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  GAME_INFO,
  MAP,
  normalizeEntry,
  type Entry,
  type OfflineBackup,
} from "@gt/model";
import { nowMs, round, sleep, summarize } from "./lib.ts";
import { Workers } from "./orchestrator.ts";
import { BUSY, deal, devicesFor, type DeviceSpec, type RoomSeed } from "./plan.ts";
import { TcpProxy } from "./proxy.ts";
import { checkHoldings, mergeTallies, refusals, startStack, worstLoopDelay, type Settings } from "./run.ts";
import { ApiClient } from "./seed.ts";
import type { ServerProcess } from "./server.ts";
import type { DeviceHolding, WorkerReport, WorkerStatus } from "./worker.ts";

type Out = (text: string) => void;

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export interface ScenarioResult {
  scenario: string;
  devices: number;
  checks: Check[];
  pass: boolean;
  measured: Record<string, unknown>;
}

const NOTE_PREFIX = "ld-";
const STOPPED_READING = "40: Closed a realtime socket that stopped reading";
const SHED = "40: Closed the realtime sockets with the most waiting to be sent";

/** The driver's notes stored in the database for these workshops, from the table and private documents. */
export async function storedNotes(databaseUrl: string, workshopIds: string[]): Promise<Set<string>> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; state: Buffer }>(
      "SELECT name, state FROM documents WHERE workshop_id = ANY($1)",
      [workshopIds],
    );
    const ids = new Set<string>();
    for (const row of rows) {
      if (!/:t:[^:]+(:p)?$/.test(row.name)) continue;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, row.state);
      for (const id of doc.getMap(MAP.entries).keys()) if (id.startsWith(NOTE_PREFIX)) ids.add(id);
      doc.destroy();
    }
    return ids;
  } finally {
    await client.end();
  }
}

/** The devices of a scenario's rooms in workers, with helpers to steer and check them. */
class Room {
  private constructor(
    readonly workers: Workers,
    readonly devices: DeviceSpec[],
    readonly seeds: RoomSeed[],
  ) {}

  static async join(settings: Settings, seeds: RoomSeed[], participants: number, base: string, origin: string) {
    const devices = devicesFor(seeds, participants);
    const workers = Workers.start(settings.workers);
    const room = new Room(workers, devices, seeds);
    deal(devices, settings.workers).forEach((share, worker) =>
      workers.send(worker, {
        type: "plan",
        plan: {
          worker,
          base,
          origin,
          rooms: seeds.map((s) => ({ index: s.index, workshopId: s.workshopId, tableIds: s.tableIds })),
          devices: share,
          joinWindowMs: settings.joinWindowMs,
          pace: BUSY,
          thinParticipants: settings.thinParticipants,
        },
      }),
    );
    try {
      const joined = await workers.collect("joined", settings.joinWindowMs + 180_000);
      const failed = joined.flatMap((j) => j.failed);
      if (failed.length) throw new Error(`Devices failed to join: ${failed.slice(0, 3).join("; ")}`);
    } catch (err) {
      await workers.exit();
      throw err;
    }
    return room;
  }

  /** The worker that runs a device. */
  workerOf(kind: DeviceSpec["kind"], room: number, n: number): number {
    const index = this.devices.findIndex((d) => d.kind === kind && d.room === room && d.n === n);
    return index % this.workers.children.length;
  }

  async report(reset = true): Promise<WorkerReport[]> {
    return (await this.workers.ask({ type: "report", reset }, "report")).map((m) => m.report);
  }

  async status(since: number): Promise<WorkerStatus[]> {
    return (await this.workers.ask({ type: "status", since }, "status")).map((m) => m.status);
  }

  async holdings(): Promise<DeviceHolding[]> {
    return (await this.workers.ask({ type: "holdings" }, "holdings")).flatMap((m) => m.devices);
  }

  /**
   * Waits until every device is live, and, with `since`, until every device that went down after it is back.
   * Returns when the last one came back.
   */
  async allBack(
    since: number | null,
    timeoutMs: number,
  ): Promise<{ ok: boolean; lastBackAt: number; notLive: string[] }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const statuses = await this.status(since ?? Infinity);
      const live = statuses.reduce((a, s) => a + s.live, 0);
      const back = statuses.reduce((a, s) => a + s.back, 0);
      const lastBackAt = Math.max(0, ...statuses.map((s) => s.lastBackAt));
      if (live === this.devices.length && (since === null || back === this.devices.length)) {
        return { ok: true, lastBackAt, notLive: [] };
      }
      if (Date.now() > deadline) return { ok: false, lastBackAt, notLive: statuses.flatMap((s) => s.notLive) };
      await sleep(250);
    }
  }

  async quietAndSettle(ms = 10_000): Promise<void> {
    this.workers.sendAll({ type: "quiet" });
    await sleep(ms);
  }

  async exit(): Promise<void> {
    await this.workers.exit();
  }
}

const check = (checks: Check[], name: string, pass: boolean, detail: string): void => {
  checks.push({ name, pass, detail });
};

/** No note lost: every note any scribe wrote is stored, and on every device that may read it. */
async function noLostChange(
  checks: Check[],
  room: Room,
  databaseUrl: string,
  waitMs = 45_000,
): Promise<Record<string, unknown>> {
  const holdings = await room.holdings();
  const written = new Set(holdings.flatMap((h) => h.wrote ?? []));
  const workshopIds = room.seeds.map((s) => s.workshopId);
  // Stores are debounced (2 s, at most 10 s), and retried every 30 s after a failure.
  const deadline = Date.now() + waitMs;
  let missing: string[];
  for (;;) {
    const stored = await storedNotes(databaseUrl, workshopIds);
    missing = [...written].filter((id) => !stored.has(id));
    if (!missing.length || Date.now() > deadline) break;
    await sleep(2_000);
  }
  const devices = checkHoldings(holdings);
  const deviceMissing = devices.facilitator!.missing + devices.scribe!.missing + devices.participant!.missing;
  check(checks, "every note is stored", missing.length === 0, `${written.size} written, ${missing.length} missing`);
  check(
    checks,
    "every device holds every note it may read",
    deviceMissing === 0 && devices.unsynced === 0,
    `${deviceMissing} missing across devices; ${devices.unsynced} devices with unsynced changes`,
  );
  return { written: written.size, missingInDatabase: missing.length, devices };
}

function noRefusals(checks: Check[], reports: WorkerReport[]): Record<string, number> {
  const r = refusals(mergeTallies(reports.map((x) => x.tally)));
  const bad = Object.entries(r).filter(([, n]) => n > 0);
  check(
    checks,
    "no 429, 4029, refused update, authentication failure, or recovery copy",
    bad.length === 0,
    bad.length ? bad.map(([k, n]) => `${k} ${n}`).join(", ") : "none",
  );
  return r;
}

function finish(
  out: Out,
  scenario: string,
  devices: number,
  checks: Check[],
  measured: Record<string, unknown>,
): ScenarioResult {
  const pass = checks.every((c) => c.pass);
  out(`== ${scenario}: ${pass ? "PASS" : "FAIL"}`);
  for (const c of checks) out(`   ${c.pass ? "pass" : "FAIL"}  ${c.name}: ${c.detail}`);
  return { scenario, devices, checks, pass, measured };
}

// ---------------------------------------------------------------- reconnect storm

/** Two full rooms behind one address lose every connection at once when a proxy in front of the server restarts. */
async function reconnectStorm(settings: Settings, out: Out): Promise<ScenarioResult> {
  const checks: Check[] = [];
  const { server, seeds } = await startStack(settings, 2);
  const proxy = new TcpProxy(settings.port + 1, settings.port);
  await proxy.start();
  let room: Room | null = null;
  try {
    out("== reconnect storm: two rooms of 120 joining through a proxy");
    room = await Room.join(settings, seeds, 120, `http://127.0.0.1:${proxy.port}`, server.origin);
    room.workers.sendAll({ type: "run" });
    await sleep(30_000);
    await room.report(true);
    const cutAt = nowMs();
    await proxy.stop();
    await sleep(2_000);
    await proxy.start();
    const restartedAt = nowMs();
    const back = await room.allBack(cutAt, 60_000);
    const backMs = back.lastBackAt - restartedAt;
    check(
      checks,
      "every device is live again within 30 s of the restart",
      back.ok && backMs <= 30_000,
      back.ok
        ? `the last of ${room.devices.length} devices was back ${round(backMs / 1000)} s after the proxy restarted`
        : `${back.notLive.length} not live after 60 s`,
    );
    await sleep(20_000);
    await room.quietAndSettle();
    const reports = await room.report(true);
    const refused = noRefusals(checks, reports);
    const lost = await noLostChange(checks, room, settings.databaseUrl);
    return finish(out, "reconnect storm", room.devices.length, checks, {
      backMs,
      refusals: refused,
      http: mergeTallies(reports.map((r) => r.tally)).http,
      ...lost,
      propagationAfter: summarize(reports.flatMap((r) => r.latencies)),
      driverLoopDelayMs: worstLoopDelay(reports),
      serverWarnings: server.log.warnings,
      serverStatuses: server.log.statuses,
    });
  } finally {
    await room?.exit();
    await proxy.stop();
    await server.stop();
  }
}

// ---------------------------------------------------------------- server restart

/** SIGTERM mid-workshop and a start on the same database: acknowledged changes persist, offline ones sync after. */
async function serverRestart(settings: Settings, out: Out): Promise<ScenarioResult> {
  const checks: Check[] = [];
  const { server, seeds } = await startStack(settings, 1);
  let room: Room | null = null;
  try {
    out("== server restart: a room of 120");
    room = await Room.join(settings, seeds, 120, server.base, server.origin);
    room.workers.sendAll({ type: "run" });
    await sleep(30_000);
    // One scribe loses its network and keeps writing.
    const offlineWorker = room.workerOf("scribe", 0, 0);
    room.workers.send(offlineWorker, { type: "net", room: 0, kind: "scribe", n: 0, up: false });
    room.workers.send(offlineWorker, { type: "write", room: 0, n: 0, count: 5 });
    const offlineIds = (await room.workers.collect("wrote", 10_000, 1))[0]!.ids;
    await sleep(10_000);
    // A note is acknowledged once the scribe's store holds nothing unsynced. Stores save a document 2 s after its
    // last change, so the notes of the last second are acknowledged but not saved yet: the stop must save them.
    room.workers.sendAll({ type: "quiet" });
    const freshWorker = room.workerOf("scribe", 0, 1);
    room.workers.send(freshWorker, { type: "write", room: 0, n: 1, count: 3 });
    const fresh = (await room.workers.collect("wrote", 10_000, 1))[0]!.ids;
    await sleep(1_000);
    const before = await room.holdings();
    const online = before.filter((h) => h.kind === "scribe" && !(h.room === 0 && h.n === 0));
    const acknowledged = new Set(online.filter((h) => !h.unsynced).flatMap((h) => h.wrote ?? []));
    const unacknowledged = online.filter((h) => h.unsynced).length;

    const stopped = await server.stop("SIGTERM");
    check(
      checks,
      "the server stops within 25 s and exits cleanly",
      stopped.code === 0 && stopped.ms < 25_000,
      `exit ${stopped.code} after ${stopped.ms} ms`,
    );
    const stored = await storedNotes(settings.databaseUrl, [seeds[0]!.workshopId]);
    const lost = [...acknowledged].filter((id) => !stored.has(id));
    check(
      checks,
      "every acknowledged change is stored by the time the server exits",
      lost.length === 0 && unacknowledged === 0 && fresh.every((id) => acknowledged.has(id)),
      `${acknowledged.size} acknowledged, ${fresh.length} of them written a second before the stop; ` +
        `${lost.length} not stored; ${unacknowledged} scribes still had unsynced changes`,
    );

    const downFor = nowMs();
    await server.start();
    const startMs = nowMs() - downFor;
    room.workers.send(offlineWorker, { type: "net", room: 0, kind: "scribe", n: 0, up: true });
    const back = await room.allBack(null, 60_000);
    check(
      checks,
      "every device is live again within 30 s of the start",
      back.ok && nowMs() - downFor - startMs <= 30_000,
      back.ok
        ? `${round((nowMs() - downFor - startMs) / 1000)} s or less after the start`
        : `${back.notLive.length} not live`,
    );
    await sleep(20_000);
    await room.quietAndSettle();
    const reports = await room.report(true);
    const refused = noRefusals(checks, reports);
    const lostChecks = await noLostChange(checks, room, settings.databaseUrl);
    const storedAfter = await storedNotes(settings.databaseUrl, [seeds[0]!.workshopId]);
    const offlineMissing = offlineIds.filter((id) => !storedAfter.has(id)).length;
    check(
      checks,
      "the offline scribe's notes sync after the restart",
      offlineIds.length > 0 && offlineMissing === 0,
      `${offlineIds.length} written offline, ${offlineMissing} missing`,
    );
    return finish(out, "server restart", room.devices.length, checks, {
      shutdownMs: stopped.ms,
      exitCode: stopped.code,
      startMs,
      acknowledged: acknowledged.size,
      refusals: refused,
      ...lostChecks,
      serverWarnings: server.log.warnings,
    });
  } finally {
    await room?.exit();
    await server.stop();
  }
}

// ---------------------------------------------------------------- database outage

/** Polls /readyz once a second, keeping when each probe started and the status it got (0 for no answer). */
function readinessWatch(server: ServerProcess): { stop: () => void; probes: Array<[at: number, status: number]> } {
  const probes: Array<[number, number]> = [];
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const at = nowMs();
      try {
        const res = await fetch(`${server.base}/readyz`, { signal: AbortSignal.timeout(8_000) });
        await res.arrayBuffer();
        probes.push([at, res.status]);
      } catch {
        probes.push([at, 0]);
      }
      await sleep(1_000);
    }
  })();
  return { stop: () => (stopped = true), probes };
}

/** Starts the server as a platform would: if it is not ready in time, it is stopped, to be tried again. */
async function tryStart(server: ServerProcess, timeoutMs: number): Promise<boolean> {
  try {
    await server.start(timeoutMs);
    return true;
  } catch {
    if (server.running) await server.stop("SIGKILL");
    return false;
  }
}

/**
 * The database goes away for 60 s behind a proxy. With `restart`, the server is also stopped during the outage and
 * cannot start until the database is back, as the platform keeps restarting it; the scribes' copies bring back the
 * changes the stopped server never stored.
 */
async function databaseOutage(settings: Settings, out: Out, restart: boolean): Promise<ScenarioResult> {
  const name = restart ? "database outage with a server restart" : "database outage";
  const checks: Check[] = [];
  const dbUrl = new URL(settings.databaseUrl);
  const dbProxy = new TcpProxy(settings.port + 2, Number(dbUrl.port || 5432), dbUrl.hostname);
  await dbProxy.start();
  const proxiedUrl = new URL(settings.databaseUrl);
  proxiedUrl.hostname = "127.0.0.1";
  proxiedUrl.port = String(dbProxy.port);
  const { server, seeds } = await startStack({ ...settings, databaseUrl: proxiedUrl.toString() }, 1);
  let room: Room | null = null;
  const readiness = readinessWatch(server);
  try {
    out(`== ${name}: a room of 120`);
    room = await Room.join(settings, seeds, 120, server.base, server.origin);
    room.workers.sendAll({ type: "run" });
    await sleep(30_000);
    const baseline = await room.report(true);
    const rssBefore = server.rssBytes() ?? 0;
    const cutAt = nowMs();
    await dbProxy.stop();
    let stopped: { code: number | null; ms: number } | null = null;
    let startAttempts = 0;
    if (restart) {
      await sleep(20_000);
      stopped = await server.stop("SIGTERM");
      // The platform starts the container again and again; it cannot start without its database.
      while (nowMs() - cutAt < 60_000) {
        startAttempts += 1;
        if (await tryStart(server, 8_000)) break;
        await sleep(5_000);
      }
    } else {
      await sleep(60_000);
    }
    const during = await room.report(true);
    await dbProxy.start();
    const restoredAt = nowMs();
    while (restart && !server.running) {
      startAttempts += 1;
      if (await tryStart(server, 30_000)) break;
      if (nowMs() - restoredAt > 60_000) throw new Error("The server did not start once the database was back");
      await sleep(5_000);
    }
    const startedAt = nowMs();
    const back = await room.allBack(restart ? cutAt : null, 90_000);
    // Probes that started a second into the outage and ended before it did.
    const outageProbes = readiness.probes.filter(([at]) => at > cutAt + 1_000 && at < restoredAt - 8_000);
    if (!restart) {
      const notReady = outageProbes.filter(([, status]) => status === 503).length;
      check(
        checks,
        "/readyz reports the outage",
        outageProbes.length >= 30 && notReady === outageProbes.length,
        `${notReady} of ${outageProbes.length} probes during the outage answered 503`,
      );
      const outage = summarize(during.flatMap((r) => r.latencies));
      check(
        checks,
        "realtime keeps working during the outage",
        outage.n > 0 && outage.p95 < 1_000,
        `${during.reduce((a, r) => a + r.written, 0)} notes written, ${outage.n} arrivals, p95 ${Math.round(outage.p95)} ms`,
      );
      check(
        checks,
        "the server stays up",
        server.running && server.log.listening === 1,
        `${server.log.listening} start`,
      );
    } else {
      check(
        checks,
        "the server stops within 25 s during the outage, and starts once the database is back",
        stopped !== null && stopped.code === 0 && stopped.ms < 25_000 && server.running,
        `exit ${stopped?.code} after ${stopped?.ms} ms; ${startAttempts} starts tried, the last ` +
          `${round((startedAt - restoredAt) / 1000)} s after the database came back`,
      );
    }
    check(
      checks,
      "every device is live again within 30 s",
      back.ok && back.lastBackAt - Math.max(restoredAt, startedAt) <= 30_000,
      back.ok
        ? `${round(Math.max(0, back.lastBackAt - Math.max(restoredAt, startedAt)) / 1000)} s after the ` +
            `${restart ? "server started" : "database came back"}`
        : `${back.notLive.length} not live`,
    );
    // Failed stores are retried every 30 s.
    await sleep(35_000);
    const readyAfter = await fetch(`${server.base}/readyz`).then((r) => r.status);
    check(checks, "/readyz is ready again", readyAfter === 200, `answered ${readyAfter}`);
    await room.quietAndSettle();
    const after = await room.report(true);
    const refused = noRefusals(checks, after);
    const lost = await noLostChange(checks, room, settings.databaseUrl, 60_000);
    const rssAfter = server.rssBytes() ?? 0;
    if (!restart) {
      check(
        checks,
        "memory stays bounded through the outage",
        rssAfter < rssBefore * 1.5,
        `RSS ${Math.round(rssBefore / 2 ** 20)} MB before, ${Math.round(rssAfter / 2 ** 20)} MB after`,
      );
    }
    return finish(out, name, room.devices.length, checks, {
      restoredAfterMs: restoredAt - cutAt,
      readyDuring: {
        probes: outageProbes.length,
        statuses: outageProbes.reduce<Record<string, number>>((a, [, st]) => ({ ...a, [st]: (a[st] ?? 0) + 1 }), {}),
      },
      baselinePropagation: summarize(baseline.flatMap((r) => r.latencies)),
      outagePropagation: summarize(during.flatMap((r) => r.latencies)),
      outageDriverLoopDelayMs: worstLoopDelay(during),
      outageWritten: during.reduce((a, r) => a + r.written, 0),
      outageTally: mergeTallies(during.map((r) => r.tally)),
      outageBehaviorErrors: during.map((r) => r.behaviorErrors),
      refusals: refused,
      ...lost,
      rssMb: { before: rssBefore / 2 ** 20, after: rssAfter / 2 ** 20 },
      serverWarnings: server.log.warnings,
      startAttempts,
    });
  } finally {
    readiness.stop();
    await room?.exit();
    await server.stop();
    await dbProxy.stop();
  }
}

// ---------------------------------------------------------------- paused participant

/** A backup of long notes for every table, merged into the room so a whole table is a large answer. */
function longNotes(seed: RoomSeed, perTable: number): OfflineBackup {
  const text = "The intake queue doubles on Mondays because referrals arrive in one batch. ".repeat(50);
  const entries = seed.tableIds.flatMap((table) =>
    Array.from({ length: perTable }, (_, i) =>
      normalizeEntry(
        { id: `seed-${table}-${i}`, at: new Date().toISOString(), session: "use-cases", table, text },
        { requireId: true },
      ),
    ),
  );
  const now = new Date().toISOString();
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    game: { ...GAME_INFO },
    exportedAt: now,
    workshop: {
      id: "ws_seed",
      client: "Load room",
      date: now.slice(0, 10),
      session: "use-cases",
      challenge: { front: [] },
      tables: seed.tableIds.map((id, i) => ({ id, name: `Table ${i + 1}`, players: [], useCase: [] })),
      entries: entries.filter((e): e is Entry => e !== null),
      spotlight: null,
      ui: {},
      createdAt: now,
      updatedAt: now,
    },
  };
}

const encode = (build: (e: encoding.Encoder) => void): Uint8Array => {
  const e = encoding.createEncoder();
  build(e);
  return encoding.toUint8Array(e);
};

/** A participant's device on one socket that opens every table, and can stop reading what the server sends. */
class PausedDevice {
  closedAt: number | null = null;
  closeCode = 0;
  asked = 0;

  private constructor(
    private readonly socket: WebSocket,
    private readonly tables: string[],
  ) {
    socket.on("error", () => undefined);
    socket.on("close", (code) => (this.closeCode = code));
  }

  /** Joins as a participant, opens every table, and asks for each of them whole. */
  static async open(server: ServerProcess, seed: RoomSeed, n: number): Promise<PausedDevice> {
    const guest = new ApiClient(server.base, server.origin);
    await guest.call("POST", "/api/join", {
      code: seed.roomCode,
      displayName: `Paused ${n + 1}`,
      tableId: seed.tableIds[n % seed.tableIds.length],
    });
    const { token, docs } = await guest.call<{ token: string; docs: Array<{ name: string }> }>(
      "GET",
      `/api/workshops/${seed.workshopId}/realtime-token`,
    );
    const tables = docs.map((d) => d.name).filter((name) => /:t:[^:]+$/.test(name));
    const socket = new WebSocket(`${server.base.replace(/^http/, "ws")}/collab`, { origin: server.origin });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const device = new PausedDevice(socket, tables);
    for (const name of tables) {
      socket.send(
        encode((e) => {
          encoding.writeVarString(e, name);
          encoding.writeVarUint(e, 2);
          encoding.writeVarUint(e, 0);
          encoding.writeVarString(e, token);
        }),
      );
    }
    device.askForEverything();
    return device;
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  /** Sync step 1 with an empty state vector for every table: each answer is a whole table. */
  askForEverything(): void {
    for (const name of this.tables) {
      if (!this.open) return;
      this.socket.send(
        encode((e) => {
          encoding.writeVarString(e, name);
          encoding.writeVarUint(e, 0);
          encoding.writeVarUint(e, 0);
          encoding.writeVarUint8Array(e, new Uint8Array([0]));
        }),
      );
      this.asked += 1;
    }
  }

  private get raw(): { pause(): void; resume(): void } {
    return (this.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
  }

  pause(): void {
    this.raw.pause();
  }

  resume(): void {
    this.raw.resume();
  }

  /** Notes when the device first sees its socket closed: a write to it fails once the server has cut it. */
  notice(now: number): void {
    if (this.closedAt === null && !this.open) this.closedAt = now;
  }

  terminate(): void {
    this.socket.terminate();
  }
}

/**
 * Participants' devices that ask for every table again and again and stop reading the answers: their answers wait,
 * the server closes each of them, and the rest of the room does not slow down. With many such devices (--paused-
 * devices), what waits to be sent stays within the server's budget, and the server stays up within a container's
 * memory (--server-memory, --server-heap).
 */
async function pausedParticipant(settings: Settings, out: Out): Promise<ScenarioResult> {
  const checks: Check[] = [];
  const count = settings.pausedDevices;
  const { server, seeds } = await startStack(settings, 1);
  const seed = seeds[0]!;
  let room: Room | null = null;
  const devices: PausedDevice[] = [];
  try {
    const lead = new ApiClient(server.base, server.origin);
    await lead.call("POST", "/api/auth/dev", seed.facilitators[0]);
    await lead.call("POST", `/api/workshops/${seed.workshopId}/import`, longNotes(seed, 60));

    out(`== paused participants: a room of 120 and ${count} device${count === 1 ? "" : "s"} that stop reading`);
    room = await Room.join(settings, seeds, 120, server.base, server.origin);
    room.workers.sendAll({ type: "run" });
    await sleep(20_000);
    await room.report(true);
    /** The server's CPU, in cores, over what `run` takes. */
    const cores = async (run: () => Promise<void>): Promise<number | null> => {
      const [cpu, at] = [server.cpuSeconds(), nowMs()];
      await run();
      const after = server.cpuSeconds();
      return cpu === null || after === null ? null : round((after - cpu) / ((nowMs() - at) / 1000), 2);
    };
    const roomCores = await cores(() => sleep(30_000));
    const aloneReports = await room.report(true);
    const alone = summarize(aloneReports.flatMap((r) => r.latencies));

    // The devices join and read like any other: what the room costs with that many more in it.
    for (let n = 0; n < count; n += 1) devices.push(await PausedDevice.open(server, seed, n));
    await sleep(5_000);
    await room.report(true);
    const joinedCores = await cores(() => sleep(30_000));
    const joinedReports = await room.report(true);
    const baseline = summarize(joinedReports.flatMap((r) => r.latencies));

    // Stop reading, and keep asking for every table, within the budgets for sync step 1s and their answers.
    for (const device of devices) device.pause();
    const pausedAt = nowMs();
    const cpuAtPause = server.cpuSeconds();
    const warningsBefore = { ...server.log.warnings };
    const warned = (key: string) => (server.log.warnings[key] ?? 0) - (warningsBefore[key] ?? 0);
    await room.report(true);
    // The server's CPU in cores over each 5 seconds since the pause: the answers come at the start.
    const coresEach5s: number[] = [];
    let [cpuAtStep, stepAt] = [cpuAtPause, pausedAt];
    while (nowMs() - pausedAt < 180_000 && server.running && devices.some((device) => device.open)) {
      for (const device of devices) {
        device.askForEverything();
        device.notice(nowMs());
      }
      await sleep(800);
      const cpu = server.cpuSeconds();
      if (cpu !== null && cpuAtStep !== null && nowMs() - stepAt >= 5_000) {
        coresEach5s.push(round((cpu - cpuAtStep) / ((nowMs() - stepAt) / 1000), 2));
        [cpuAtStep, stepAt] = [cpu, nowMs()];
      }
    }
    for (const device of devices) device.notice(nowMs());
    const pausedForMs = nowMs() - pausedAt;
    const cpuAfter = server.cpuSeconds();
    const pausedCores =
      cpuAtPause === null || cpuAfter === null ? null : round((cpuAfter - cpuAtPause) / (pausedForMs / 1000), 2);
    const during = await room.report(true);
    const duringPropagation = summarize(during.flatMap((r) => r.latencies));
    const running = server.running;
    const memory = server.memoryUse();
    for (const device of devices) device.resume();
    await sleep(3_000);
    const closedAfter = summarize(devices.map((d) => (d.closedAt ?? nowMs()) - pausedAt));
    const closeCodes = devices.reduce<Record<string, number>>(
      (all, d) => ({ ...all, [d.closeCode || "none"]: (all[d.closeCode || "none"] ?? 0) + 1 }),
      {},
    );
    const asked = devices.reduce((sum, d) => sum + d.asked, 0);
    check(
      checks,
      "the server stays up",
      running && (memory?.oomKills ?? 0) === 0,
      running
        ? `${round(pausedForMs / 1000)} s with ${count} paused device${count === 1 ? "" : "s"}` +
            (memory ? `; peak ${Math.round((memory.peakBytes ?? 0) / 2 ** 20)} MiB` : "")
        : `it exited (${memory?.oomKills ? "killed for memory" : "see its log"})`,
    );
    check(
      checks,
      "the server closes every device that stopped reading",
      devices.every((d) => d.closedAt !== null),
      `${devices.filter((d) => d.closedAt !== null).length} of ${count}, after ${round(closedAfter.p50 / 1000)} s ` +
        `(p50) to ${round(closedAfter.max / 1000)} s, ${asked} requests for a whole table; ` +
        `${warned(STOPPED_READING)} closed as not reading, ${warned(SHED)} times the sockets holding the most`,
    );
    // Against the same room before anything paused, alone and with the same devices in it, reading. The two windows
    // differ from each other by up to twice from run to run (395 and 854 ms in one, 640 and 599 ms in another), so
    // the slower of the two is what the room does without a paused device.
    const unpaused = Math.max(alone.p95, baseline.p95);
    check(
      checks,
      "nobody else slows down",
      duringPropagation.n > 0 && duringPropagation.p95 < Math.max(2 * unpaused, unpaused + 100),
      `propagation p95 ${Math.round(alone.p95)} ms for the room alone, ${Math.round(baseline.p95)} ms with ` +
        `${count === 1 ? "the device" : `the ${count} devices`} reading, ${Math.round(duringPropagation.p95)} ms ` +
        `while ${count === 1 ? "it was" : "they were"} paused (max ${Math.round(duringPropagation.max)} ms); ` +
        `the server used ${roomCores}, ${joinedCores} and ${pausedCores} of a core`,
    );
    if (!running) return finish(out, "paused participant", room.devices.length + count, checks, { pausedForMs });
    await room.quietAndSettle();
    const after = await room.report(true);
    const refused = noRefusals(checks, [...during, ...after]);
    return finish(out, "paused participant", room.devices.length + count, checks, {
      pausedDevices: count,
      pausedForMs,
      closedAfterMs: closedAfter,
      asked,
      closeCodes,
      memory,
      alone,
      baseline,
      duringPropagation,
      serverCores: { room: roomCores, joined: joinedCores, paused: pausedCores, pausedEach5s: coresEach5s },
      serverLoad: server.log.load,
      driverLoopDelayAloneMs: worstLoopDelay(aloneReports),
      driverLoopDelayJoinedMs: worstLoopDelay(joinedReports),
      driverLoopDelayMs: worstLoopDelay(during),
      refusals: refused,
      serverWarnings: server.log.warnings,
    });
  } finally {
    for (const device of devices) device.terminate();
    await room?.exit();
    await server.stop();
  }
}

const SCENARIOS: Record<string, (settings: Settings, out: Out) => Promise<ScenarioResult>> = {
  "reconnect-storm": reconnectStorm,
  restart: serverRestart,
  "db-outage": (s, o) => databaseOutage(s, o, false),
  "db-outage-restart": (s, o) => databaseOutage(s, o, true),
  paused: pausedParticipant,
};

export async function runScenarios(settings: Settings, which: string, out: Out): Promise<ScenarioResult[]> {
  const names = which === "all" ? Object.keys(SCENARIOS) : which.split(",");
  for (const name of names) {
    if (!SCENARIOS[name])
      throw new Error(`No scenario "${name}". Choose from: ${Object.keys(SCENARIOS).join(", ")}, all`);
  }
  const results: ScenarioResult[] = [];
  for (const name of names) results.push(await SCENARIOS[name]!(settings, out));
  return results;
}
