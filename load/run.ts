// The load driver (docs/capacity.md). Starts the production bundle on its own database, seeds rooms over REST,
// spreads simulated devices over worker processes, plays a busy workshop, and reports what it measured. Resilience
// scenarios (scenarios.ts) run with --scenario.
//
//   npm run test:load -- --rooms 1 --participants 120 --duration 180
//   npm run test:load -- --matrix
//   npm run test:load -- --runs 1x250,1x500 --thin-participants --server-cpu 0.25
//   npm run test:load -- --scenario all
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildServer } from "./build-server.ts";
import type { Tally } from "./device.ts";
import { addCounts, counts, nowMs, round, sleep, summarize, type Summary } from "./lib.ts";
import { Sampler, Workers, type PhaseSummary } from "./orchestrator.ts";
import { BUSY, deal, devicesFor, type RoomSeed } from "./plan.ts";
import { runScenarios } from "./scenarios.ts";
import { seedRoom } from "./seed.ts";
import { resetDatabase, ServerProcess } from "./server.ts";
import type { DeviceHolding, WorkerReport } from "./worker.ts";

export interface Settings {
  port: number;
  databaseUrl: string;
  scratch: string;
  workers: number;
  joinWindowMs: number;
  /** Participants as thin devices (thin.ts): for finding the server's knee past what full stores can drive. */
  thinParticipants: boolean;
  /** Hold the server to this share of one core (cpu-limit.ts); unlimited when absent. */
  serverCpu?: number;
  /** Hold the server to this much memory in MiB (memory-limit.ts); unlimited when absent. */
  serverMemoryMb?: number;
  /** The server's heap limit in MiB; Node's default when absent. */
  serverHeapMb?: number;
  /** Devices that stop reading in the paused scenario. */
  pausedDevices: number;
}

const out = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

export function emptyTally(): Tally {
  return {
    http: counts(),
    closes: counts(),
    upgrades: counts(),
    authFailed: counts(),
    docClosed: counts(),
    recoveries: 0,
    signedOut: 0,
    gone: 0,
  };
}

export function mergeTallies(tallies: Tally[]): Tally {
  const sum = emptyTally();
  for (const t of tallies) {
    addCounts(sum.http, t.http);
    addCounts(sum.closes, t.closes);
    addCounts(sum.upgrades, t.upgrades);
    addCounts(sum.authFailed, t.authFailed);
    addCounts(sum.docClosed, t.docClosed);
    sum.recoveries += t.recoveries;
    sum.signedOut += t.signedOut;
    sum.gone += t.gone;
  }
  return sum;
}

/** What honest traffic must never meet: every one of these is a finding. */
export function refusals(t: Tally): Record<string, number> {
  const closes4029 = t.closes["4029"] ?? 0;
  return {
    http429: t.http["429"] ?? 0,
    upgrade429: t.upgrades["429"] ?? 0,
    close4029: closes4029,
    updateRefused: t.docClosed["update-refused"] ?? 0,
    authFailed: Object.values(t.authFailed).reduce((a, b) => a + b, 0),
    recoveries: t.recoveries,
    signedOut: t.signedOut,
    gone: t.gone,
  };
}

/** Socket closes the device did not make itself (1000, 1005) and refusals() does not count (4029), by code. */
export function otherCloses(t: Tally): Record<string, number> {
  const other = counts();
  for (const [code, n] of Object.entries(t.closes))
    if (code !== "1000" && code !== "1005" && code !== "4029") other[code] = n;
  return other;
}

export interface Reach {
  events: number;
  /** Per event, when the last device of the room saw it, in milliseconds after it was written. */
  allDevices: Summary;
  /** Every arrival at every device. */
  arrivals: Summary;
  /** Events some device of the room never saw. */
  missed: number;
}

/** When each clock or broadcast change reached the devices of its room. */
export function reach(reports: WorkerReport[], prefix: string, roomSizes: Map<number, number>): Reach {
  const sent = reports.flatMap((r) => r.liveSent).filter(([key]) => key.startsWith(prefix));
  const seen = reports.flatMap((r) => r.liveSeen).filter(([key]) => key.startsWith(prefix));
  const byKey = new Map<string, Array<[string, number, number, string]>>();
  for (const s of seen) {
    const list = byKey.get(`${s[2]}|${s[0]}`) ?? [];
    list.push(s);
    byKey.set(`${s[2]}|${s[0]}`, list);
  }
  const perEvent: number[] = [];
  const arrivals: number[] = [];
  let missed = 0;
  for (const [key, at, room, sender] of sent) {
    const first = new Map<string, number>();
    for (const [, seenAt, , device] of byKey.get(`${room}|${key}`) ?? []) {
      if (device === sender || seenAt < at - 50) continue;
      first.set(device, Math.min(first.get(device) ?? Infinity, seenAt));
    }
    const receivers = (roomSizes.get(room) ?? 1) - 1;
    const times = [...first.values()].map((t) => Math.max(0, t - at));
    arrivals.push(...times);
    if (first.size < receivers) missed += 1;
    else perEvent.push(Math.max(...times));
  }
  return { events: sent.length, allDevices: summarize(perEvent), arrivals: summarize(arrivals), missed };
}

export interface HoldingCheck {
  devices: number;
  /** Notes a device should hold and does not, summed over devices. */
  missing: number;
  /** Notes a device holds and should not. */
  extra: number;
}

/** Whether every device ended up with exactly the notes it may read. */
export function checkHoldings(holdings: DeviceHolding[]): Record<string, HoldingCheck> & { unsynced: number } {
  const rooms = new Map<number, { all: Set<string>; confidential: Set<string>; byScribe: Map<number, Set<string>> }>();
  for (const h of holdings) {
    if (h.kind !== "scribe") continue;
    const room = rooms.get(h.room) ?? { all: new Set(), confidential: new Set(), byScribe: new Map() };
    for (const id of h.wrote ?? []) room.all.add(id);
    for (const id of h.confidential ?? []) room.confidential.add(id);
    room.byScribe.set(h.n, new Set(h.confidential ?? []));
    rooms.set(h.room, room);
  }
  const result: Record<string, HoldingCheck> = {
    facilitator: { devices: 0, missing: 0, extra: 0 },
    scribe: { devices: 0, missing: 0, extra: 0 },
    participant: { devices: 0, missing: 0, extra: 0 },
  };
  let unsynced = 0;
  for (const h of holdings) {
    const room = rooms.get(h.room);
    if (!room) continue;
    const expected = new Set<string>();
    for (const id of room.all) {
      const confidential = room.confidential.has(id);
      if (!confidential || h.kind === "facilitator" || (h.kind === "scribe" && room.byScribe.get(h.n)?.has(id))) {
        expected.add(id);
      }
    }
    const held = new Set(h.ids);
    const check = result[h.kind]!;
    check.devices += 1;
    for (const id of expected) if (!held.has(id)) check.missing += 1;
    for (const id of held) if (!expected.has(id)) check.extra += 1;
    if (h.unsynced) unsynced += 1;
  }
  return Object.assign(result, { unsynced });
}

export interface LoadResult {
  label: string;
  thinParticipants: boolean;
  /** The share of one core the server was held to, or null when it was not held. */
  serverCpuLimit: number | null;
  rooms: number;
  participantsPerRoom: number;
  devices: number;
  workers: number;
  seconds: number;
  machine: { cpus: number; model: string; loadBefore: number[]; loadAfter: number[] };
  join: {
    wallMs: number;
    perDevice: Summary;
    failed: string[];
    refusals: Record<string, number>;
    /** Socket closes the server made for any other reason, such as a reset or an error: honest traffic has none. */
    otherCloses: Record<string, number>;
    server: PhaseSummary;
  };
  run: {
    notesWritten: number;
    notesPerMinute: number;
    propagation: Summary;
    clock: Reach;
    broadcast: Reach;
    refusals: Record<string, number>;
    otherCloses: Record<string, number>;
    tally: Tally;
    behaviorErrors: Record<string, number>;
    server: PhaseSummary;
    driverCoresFromWorkers: number;
    /** The busiest worker's event-loop delay: what the driver itself adds to the propagation times. */
    driverLoopDelayMs: { p50: number; p99: number; max: number };
  };
  holdings: ReturnType<typeof checkHoldings>;
  serverLog: { warnings: Record<string, number>; statuses: Record<string, number>; stderr: Record<string, number> };
  shutdown: { code: number | null; ms: number };
  knee: { p95Over1s: boolean; cpuSaturated: boolean };
}

/** Starts the server on an empty database and seeds the rooms. */
export async function startStack(
  settings: Settings,
  rooms: number,
  env: Record<string, string> = {},
): Promise<{ server: ServerProcess; seeds: RoomSeed[] }> {
  await resetDatabase(settings.databaseUrl);
  const server = new ServerProcess({
    port: settings.port,
    databaseUrl: settings.databaseUrl,
    cwd: settings.scratch,
    secret: randomBytes(32).toString("base64"),
    env,
    cpuLimit: settings.serverCpu,
    memoryLimit: settings.serverMemoryMb === undefined ? undefined : settings.serverMemoryMb * 1024 * 1024,
    heapMb: settings.serverHeapMb,
  });
  await server.start();
  const seeds: RoomSeed[] = [];
  for (let i = 0; i < rooms; i += 1) seeds.push(await seedRoom(server.base, server.origin, i));
  return { server, seeds };
}

export async function measure(
  settings: Settings,
  rooms: number,
  participants: number,
  seconds: number,
): Promise<LoadResult> {
  const label =
    `${rooms} room${rooms === 1 ? "" : "s"} of ${participants}` +
    (settings.thinParticipants ? " (thin participants)" : "") +
    (settings.serverCpu ? ` (server held to ${settings.serverCpu} of a core)` : "");
  out(`\n== ${label}: seeding`);
  const loadBefore = loadavg();
  const { server, seeds } = await startStack(settings, rooms);
  const devices = devicesFor(seeds, participants);
  const shares = deal(devices, settings.workers);
  const workers = Workers.start(settings.workers);
  const sampler = new Sampler(server, () => workers.pids, settings.databaseUrl, server.base);
  await sampler.start();
  try {
    sampler.phase = "join";
    out(`== ${label}: ${devices.length} devices joining over ${settings.joinWindowMs / 1000} s`);
    const joinStarted = nowMs();
    shares.forEach((share, worker) =>
      workers.send(worker, {
        type: "plan",
        plan: {
          worker,
          base: server.base,
          origin: server.origin,
          rooms: seeds.map((s) => ({ index: s.index, workshopId: s.workshopId, tableIds: s.tableIds })),
          devices: share,
          joinWindowMs: settings.joinWindowMs,
          pace: BUSY,
          thinParticipants: settings.thinParticipants,
        },
      }),
    );
    const joined = await workers.collect("joined", settings.joinWindowMs + 180_000);
    const joinWallMs = nowMs() - joinStarted;
    const joinReports = (await workers.ask({ type: "report", reset: true }, "report")).map((m) => m.report);

    sampler.phase = "run";
    out(`== ${label}: running for ${seconds} s`);
    workers.sendAll({ type: "run" });
    await sleep(seconds * 1000);
    workers.sendAll({ type: "quiet" });
    sampler.phase = "settle";
    await sleep(10_000);
    const runReports = (await workers.ask({ type: "report", reset: true }, "report")).map((m) => m.report);
    const holdings = (await workers.ask({ type: "holdings" }, "holdings")).flatMap((m) => m.devices);
    await sampler.stop();
    await workers.exit();
    const shutdown = await server.stop("SIGTERM");

    const roomSizes = new Map<number, number>();
    for (const d of devices) roomSizes.set(d.room, (roomSizes.get(d.room) ?? 0) + 1);
    const runTally = mergeTallies(runReports.map((r) => r.tally));
    const behaviorErrors = counts();
    for (const r of runReports) addCounts(behaviorErrors, r.behaviorErrors);
    const written = runReports.reduce((a, r) => a + r.written, 0);
    const propagation = summarize(runReports.flatMap((r) => r.latencies));
    const runServer = sampler.summary("run");
    const result: LoadResult = {
      label,
      thinParticipants: settings.thinParticipants,
      serverCpuLimit: settings.serverCpu ?? null,
      rooms,
      participantsPerRoom: participants,
      devices: devices.length,
      workers: settings.workers,
      seconds,
      machine: { cpus: cpus().length, model: cpus()[0]?.model ?? "", loadBefore, loadAfter: loadavg() },
      join: {
        wallMs: joinWallMs,
        perDevice: summarize(joined.flatMap((j) => j.joinMs)),
        failed: joined.flatMap((j) => j.failed),
        refusals: refusals(mergeTallies(joinReports.map((r) => r.tally))),
        otherCloses: otherCloses(mergeTallies(joinReports.map((r) => r.tally))),
        server: sampler.summary("join"),
      },
      run: {
        notesWritten: written,
        notesPerMinute: (written * 60) / seconds,
        propagation,
        clock: reach(runReports, "clock:", roomSizes),
        broadcast: reach(runReports, "banner:", roomSizes),
        refusals: refusals(runTally),
        otherCloses: otherCloses(runTally),
        tally: runTally,
        behaviorErrors,
        server: runServer,
        driverCoresFromWorkers: runReports.reduce((a, r) => a + r.cpuMs, 0) / (seconds * 1000 + 10_000),
        driverLoopDelayMs: worstLoopDelay(runReports),
      },
      holdings: checkHoldings(holdings),
      serverLog: { warnings: server.log.warnings, statuses: server.log.statuses, stderr: server.log.stderr },
      shutdown,
      knee: {
        p95Over1s: propagation.p95 > 1000,
        cpuSaturated: runServer.serverCpu.mean > 90 * (settings.serverCpu ?? 1),
      },
    };
    printResult(result);
    return result;
  } finally {
    await sampler.stop();
    if (server.running) await server.stop("SIGKILL");
    await workers.exit().catch(() => undefined);
  }
}

/** The worst event-loop delay over the workers, per statistic. */
export function worstLoopDelay(reports: WorkerReport[]): { p50: number; p99: number; max: number } {
  return {
    p50: Math.max(0, ...reports.map((r) => r.loopDelayMs.p50)),
    p99: Math.max(0, ...reports.map((r) => r.loopDelayMs.p99)),
    max: Math.max(0, ...reports.map((r) => r.loopDelayMs.max)),
  };
}

const ms = (n: number): string => `${Math.round(n)} ms`;

function printResult(r: LoadResult): void {
  const nonzero = (rec: Record<string, number>) =>
    Object.entries(rec)
      .filter(([, n]) => n)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ") || "none";
  out(`== ${r.label}: ${r.devices} devices in ${r.workers} workers`);
  out(
    `   joined in ${round(r.join.wallMs / 1000)} s (per device p50 ${ms(r.join.perDevice.p50)}, ` +
      `p95 ${ms(r.join.perDevice.p95)}, max ${ms(r.join.perDevice.max)}); failed ${r.join.failed.length}; ` +
      `refusals while joining: ${nonzero(r.join.refusals)}; other socket closes: ${nonzero(r.join.otherCloses)}`,
  );
  out(
    `   notes: ${r.run.notesWritten} (${round(r.run.notesPerMinute)} a minute), propagation p50 ` +
      `${ms(r.run.propagation.p50)}, p95 ${ms(r.run.propagation.p95)}, p99 ${ms(r.run.propagation.p99)}, ` +
      `max ${ms(r.run.propagation.max)} over ${r.run.propagation.n} arrivals`,
  );
  for (const [name, x] of [
    ["clock", r.run.clock],
    ["broadcast", r.run.broadcast],
  ] as const) {
    out(
      `   ${name}: ${x.events} changes, every device by p50 ${ms(x.allDevices.p50)}, p95 ${ms(x.allDevices.p95)}, ` +
        `max ${ms(x.allDevices.max)}; missed ${x.missed}`,
    );
  }
  const s = r.run.server;
  out(
    `   server CPU mean ${round(s.serverCpu.mean)}%, p95 ${round(s.serverCpu.p95)}%, max ${round(s.serverCpu.max)}% ` +
      `of a core (joining: mean ${round(r.join.server.serverCpu.mean)}%, max ${round(r.join.server.serverCpu.max)}%); ` +
      `RSS ${round(s.rssMb.start)} to ${round(s.rssMb.end)} MB, max ${round(s.rssMb.max)}`,
  );
  out(
    `   /healthz p50 ${ms(s.probe.p50)}, p99 ${ms(s.probe.p99)}, max ${ms(s.probe.max)}; failures ${s.probeFailures}; ` +
      `PostgreSQL connections max ${s.pgConnections.max}; document writes ${round(s.storeWritesPerSecond.mean)}/s, ` +
      `max ${round(s.storeWritesPerSecond.max)}/s; PostgreSQL backends ${round(s.postgresCores.mean, 2)} cores, ` +
      `max ${round(s.postgresCores.max, 2)}`,
  );
  out(
    `   driver event loop (busiest worker) p50 ${ms(r.run.driverLoopDelayMs.p50)}, p99 ${ms(r.run.driverLoopDelayMs.p99)}, ` +
      `max ${ms(r.run.driverLoopDelayMs.max)}`,
  );
  out(
    `   driver ${round(s.driverCores.mean, 2)} cores (max ${round(s.driverCores.max, 2)}), other work on the machine ` +
      `${round(s.otherCores.mean, 2)} cores (max ${round(s.otherCores.max, 2)}); load ${r.machine.loadBefore
        .map((x) => round(x, 2))
        .join(" ")} before`,
  );
  out(
    `   refusals: ${nonzero(r.run.refusals)}; other socket closes: ${nonzero(r.run.otherCloses)}; ` +
      `behavior errors: ${nonzero(r.run.behaviorErrors)}`,
  );
  out(
    `   holdings: ${Object.entries(r.holdings)
      .map(([k, v]) => (typeof v === "number" ? `${k} ${v}` : `${k} missing ${v.missing} extra ${v.extra}`))
      .join("; ")}`,
  );
  out(`   server warnings: ${nonzero(r.serverLog.warnings)}; stderr: ${nonzero(r.serverLog.stderr)}`);
  out(`   shutdown: exit ${r.shutdown.code} in ${r.shutdown.ms} ms; knee: ${JSON.stringify(r.knee)}`);
}

/** Whether a run went as an honest workshop should: nothing refused, and every device holds exactly what it may read. */
export function clean(r: LoadResult): boolean {
  const none = (c: Record<string, number>) => Object.values(c).every((n) => n === 0);
  const held = (["facilitator", "scribe", "participant"] as const).every(
    (kind) => r.holdings[kind]!.missing === 0 && r.holdings[kind]!.extra === 0,
  );
  return (
    r.join.failed.length === 0 &&
    none(r.join.refusals) &&
    none(r.join.otherCloses) &&
    none(r.run.refusals) &&
    none(r.run.otherCloses) &&
    none(r.run.behaviorErrors) &&
    held &&
    r.holdings.unsynced === 0 &&
    r.shutdown.code === 0
  );
}

/** The standard runs: rooms of 40, 80, and 120 participants, then two and four rooms of 80. */
const MATRIX = "1x40,1x80,1x120,2x80,4x80";

/** "2x80,4x120" as [rooms, participants] pairs. */
function parseRuns(text: string): Array<[number, number]> {
  return text.split(",").map((part) => {
    const match = /^(\d+)x(\d+)$/.exec(part.trim());
    if (!match) throw new Error(`A run is rooms x participants, like 2x80, not "${part}"`);
    return [Number(match[1]), Number(match[2])];
  });
}

/** Runs what the flags ask for; false when a run was not clean or a scenario check failed. */
async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      rooms: { type: "string", default: "1" },
      participants: { type: "string", default: "120" },
      duration: { type: "string", default: "180" },
      workers: { type: "string", default: "3" },
      "join-window": { type: "string", default: "45" },
      port: { type: "string", default: "18381" },
      database: { type: "string", default: process.env.LOAD_DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_load" },
      scratch: { type: "string", default: join(tmpdir(), "gt-load") },
      matrix: { type: "boolean", default: false },
      runs: { type: "string" },
      "thin-participants": { type: "boolean", default: false },
      "server-cpu": { type: "string" },
      "server-memory": { type: "string" },
      "server-heap": { type: "string" },
      "paused-devices": { type: "string", default: "1" },
      scenario: { type: "string" },
      out: { type: "string" },
      "no-build": { type: "boolean", default: false },
    },
  });
  const settings: Settings = {
    port: Number(values.port),
    databaseUrl: values.database,
    scratch: values.scratch,
    workers: Number(values.workers),
    joinWindowMs: Number(values["join-window"]) * 1000,
    thinParticipants: values["thin-participants"],
    serverCpu: values["server-cpu"] === undefined ? undefined : Number(values["server-cpu"]),
    serverMemoryMb: values["server-memory"] === undefined ? undefined : Number(values["server-memory"]),
    serverHeapMb: values["server-heap"] === undefined ? undefined : Number(values["server-heap"]),
    pausedDevices: Number(values["paused-devices"]),
  };
  if (!values["no-build"]) await buildServer();
  const results: unknown[] = [];
  const save = () => {
    if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2));
  };
  if (values.scenario) {
    const scenarios = await runScenarios(settings, values.scenario, out);
    results.push(...scenarios);
    save();
    return scenarios.every((scenario) => scenario.pass);
  }
  const runs: Array<[number, number]> =
    values.matrix || values.runs
      ? parseRuns(values.runs ?? MATRIX)
      : [[Number(values.rooms), Number(values.participants)]];
  let ok = true;
  for (const [rooms, participants] of runs) {
    const result = await measure(settings, rooms, participants, Number(values.duration));
    ok &&= clean(result);
    results.push(result);
    save();
  }
  return ok;
}

if (process.argv[1]?.endsWith("run.ts")) {
  main().then(
    (ok) => process.exit(ok ? 0 : 1),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
