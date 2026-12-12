// The orchestrator's tools: worker processes over IPC, and the sampler that watches the server, the driver, the
// machine, and PostgreSQL while devices run.
import { fork, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { nowMs, sleep, summarize, type Summary } from "./lib.ts";
import type { ServerProcess } from "./server.ts";
import type { FromWorker, ToWorker } from "./worker.ts";

const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));
const CLOCK_TICKS = Number(execFileSync("getconf", ["CLK_TCK"]).toString().trim()) || 100;

type Of<T extends FromWorker["type"]> = Extract<FromWorker, { type: T }>;

/** The worker processes, each running a share of the devices. */
export class Workers {
  private readonly queues = new Map<string, FromWorker[]>();
  private readonly wake = new Set<() => void>();
  /** Workers that ended before they were asked to: waiting for their answers fails at once. */
  private readonly died: string[] = [];
  private exiting = false;

  private constructor(readonly children: ChildProcess[]) {
    children.forEach((child, index) => {
      child.on("message", (message: FromWorker) => {
        const queue = this.queues.get(message.type) ?? [];
        queue.push(message);
        this.queues.set(message.type, queue);
        for (const fn of [...this.wake]) fn();
      });
      // Sending to a worker that has gone emits an error on the child; the exit below is what counts.
      child.on("error", () => undefined);
      child.once("exit", (code, signal) => {
        if (!this.exiting) this.died.push(`worker ${index} ended with ${code ?? signal}`);
        for (const fn of [...this.wake]) fn();
      });
    });
  }

  static start(count: number): Workers {
    const children = Array.from({ length: count }, () =>
      fork(WORKER, [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"] }),
    );
    return new Workers(children);
  }

  get pids(): number[] {
    return this.children.map((c) => c.pid ?? 0).filter(Boolean);
  }

  send(index: number, message: ToWorker): void {
    const child = this.children[index];
    if (child?.connected) child.send(message);
  }

  sendAll(message: ToWorker): void {
    for (const child of this.children) if (child.connected) child.send(message);
  }

  /** Waits for one message of a type from every worker (or `count` of them). */
  async collect<T extends FromWorker["type"]>(
    type: T,
    timeoutMs: number,
    count = this.children.length,
  ): Promise<Of<T>[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.died.length) throw new Error(`A worker ended early: ${this.died.join("; ")}`);
      const queue = this.queues.get(type) ?? [];
      if (queue.length >= count) {
        this.queues.set(type, queue.slice(count));
        return queue.slice(0, count) as Of<T>[];
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for "${type}" from the workers (${queue.length} of ${count})`);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.wake.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, 1_000));
        this.wake.add(done);
      });
    }
  }

  /** Asks every worker for a message and waits for the answers. */
  async ask<T extends FromWorker["type"]>(message: ToWorker, answer: T, timeoutMs = 60_000): Promise<Of<T>[]> {
    this.sendAll(message);
    return this.collect(answer, timeoutMs);
  }

  async exit(): Promise<void> {
    this.exiting = true;
    const exits = this.children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once("exit", () => resolve());
        }),
    );
    this.sendAll({ type: "exit" });
    const timer = setTimeout(() => this.children.forEach((c) => c.kill("SIGKILL")), 20_000);
    await Promise.all(exits);
    clearTimeout(timer);
  }
}

function processCpuSeconds(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS;
  } catch {
    return null;
  }
}

/** Busy and total CPU time of the whole machine, in seconds. */
function machineCpuSeconds(): { busy: number; total: number } {
  const line = readFileSync("/proc/stat", "utf8").split("\n")[0]!;
  const v = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (v[3] ?? 0) + (v[4] ?? 0);
  const total = v.slice(0, 8).reduce((a, b) => a + b, 0);
  return { busy: (total - idle) / CLOCK_TICKS, total: total / CLOCK_TICKS };
}

export interface Sample {
  at: number;
  phase: string;
  /** Cores used over the last second: the server, the driver (workers and orchestrator), and the rest. */
  server: number;
  driver: number;
  other: number;
  rssMb: number;
}

export interface PhaseSummary {
  seconds: number;
  /** Server CPU in percent of one core. */
  serverCpu: { mean: number; p95: number; max: number };
  driverCores: { mean: number; max: number };
  otherCores: { mean: number; max: number };
  rssMb: { start: number; end: number; max: number };
  /** Time to answer /healthz, probed every 250 ms. */
  probe: Summary;
  probeFailures: number;
  pgConnections: { max: number };
  storeWritesPerSecond: { mean: number; max: number };
  /** Cores used by the database's PostgreSQL backends (counted in otherCores too), when PostgreSQL runs here. */
  postgresCores: { mean: number; max: number };
}

/** Samples the server, the driver, the machine, and PostgreSQL while a run goes on. */
export class Sampler {
  phase = "start";
  readonly samples: Sample[] = [];
  readonly probes: Array<{ phase: string; ms: number; ok: boolean }> = [];
  readonly pgSamples: Array<{ phase: string; connections: number; writesPerSecond: number; cores: number }> = [];
  /** CPU seconds each PostgreSQL backend of the database had used at the last sample, by process id. */
  private readonly backendCpu = new Map<number, number>();
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private client: pg.Client | null = null;
  private stopped = false;

  constructor(
    private readonly server: ServerProcess,
    private readonly driverPids: () => number[],
    private readonly databaseUrl: string,
    /** Where the probe goes: the server itself, never through a proxy. */
    private readonly probeBase: string,
  ) {}

  async start(): Promise<void> {
    this.client = new pg.Client({ connectionString: this.databaseUrl });
    this.client.on("error", () => undefined);
    await this.client.connect();
    let last = this.readCpu();
    this.timers.push(
      setInterval(() => {
        const now = this.readCpu();
        const dt = (now.at - last.at) / 1000;
        if (dt > 0) {
          const server = Math.max(0, (now.server - last.server) / dt);
          const driver = Math.max(0, (now.driver - last.driver) / dt);
          const machine = Math.max(0, (now.machine - last.machine) / dt);
          this.samples.push({
            at: now.at,
            phase: this.phase,
            server,
            driver,
            other: Math.max(0, machine - server - driver),
            rssMb: (this.server.rssBytes() ?? 0) / 2 ** 20,
          });
        }
        last = now;
      }, 1_000),
    );
    void this.probeLoop();
    let lastWrites: { at: number; n: number } | null = null;
    this.timers.push(
      setInterval(async () => {
        const client = this.client;
        if (!client) return;
        try {
          const { rows } = await client.query<{ connections: number; writes: string; pids: number[] }>(
            `SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()
                       AND pid <> pg_backend_pid()) AS connections,
                    (SELECT coalesce(sum(n_tup_ins + n_tup_upd), 0) FROM pg_stat_user_tables
                       WHERE relname = 'documents') AS writes,
                    (SELECT coalesce(array_agg(pid), '{}') FROM pg_stat_activity WHERE datname = current_database()
                       AND pid <> pg_backend_pid()) AS pids`,
          );
          const at = nowMs();
          const n = Number(rows[0]?.writes ?? 0);
          const seconds = lastWrites ? (at - lastWrites.at) / 1000 : 0;
          const writesPerSecond = lastWrites ? (n - lastWrites.n) / seconds : 0;
          const cores = this.backendCores(rows[0]?.pids ?? [], lastWrites !== null, seconds);
          lastWrites = { at, n };
          this.pgSamples.push({ phase: this.phase, connections: rows[0]?.connections ?? 0, writesPerSecond, cores });
        } catch {
          // The database may be away on purpose (an outage scenario).
        }
      }, 2_000),
    );
  }

  /**
   * Cores the database's PostgreSQL backends used since the last sample, read from /proc when PostgreSQL runs on this
   * machine (0 otherwise). A backend first seen after the first sample counts from its start.
   */
  private backendCores(pids: number[], counting: boolean, seconds: number): number {
    let used = 0;
    const seen = new Set<number>();
    for (const pid of pids) {
      const now = processCpuSeconds(pid);
      if (now === null) continue;
      seen.add(pid);
      used += now - (this.backendCpu.get(pid) ?? (counting ? 0 : now));
      this.backendCpu.set(pid, now);
    }
    for (const pid of this.backendCpu.keys()) if (!seen.has(pid)) this.backendCpu.delete(pid);
    return counting && seconds > 0 ? Math.max(0, used / seconds) : 0;
  }

  private readCpu(): { at: number; server: number; driver: number; machine: number } {
    let driver = process.cpuUsage().user / 1e6 + process.cpuUsage().system / 1e6;
    for (const pid of this.driverPids()) driver += processCpuSeconds(pid) ?? 0;
    return { at: nowMs(), server: this.server.cpuSeconds() ?? 0, driver, machine: machineCpuSeconds().busy };
  }

  private async probeLoop(): Promise<void> {
    while (!this.stopped) {
      const started = nowMs();
      const phase = this.phase;
      let ok: boolean;
      try {
        const res = await fetch(`${this.probeBase}/healthz`, { signal: AbortSignal.timeout(10_000) });
        await res.arrayBuffer();
        ok = res.ok;
      } catch {
        ok = false;
      }
      const ms = nowMs() - started;
      this.probes.push({ phase, ms, ok });
      await sleep(Math.max(0, 250 - ms));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.client?.end().catch(() => undefined);
    this.client = null;
  }

  summary(phase: string): PhaseSummary {
    const s = this.samples.filter((x) => x.phase === phase);
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const max = (xs: number[]) => (xs.length ? Math.max(...xs) : 0);
    const cpu = s.map((x) => x.server * 100);
    const probes = this.probes.filter((p) => p.phase === phase);
    const pgs = this.pgSamples.filter((p) => p.phase === phase);
    const writes = pgs.slice(1).map((p) => p.writesPerSecond);
    const backends = pgs.slice(1).map((p) => p.cores);
    return {
      seconds: s.length,
      serverCpu: { mean: mean(cpu), p95: summarize(cpu).p95, max: max(cpu) },
      driverCores: { mean: mean(s.map((x) => x.driver)), max: max(s.map((x) => x.driver)) },
      otherCores: { mean: mean(s.map((x) => x.other)), max: max(s.map((x) => x.other)) },
      rssMb: { start: s[0]?.rssMb ?? 0, end: s.at(-1)?.rssMb ?? 0, max: max(s.map((x) => x.rssMb)) },
      probe: summarize(probes.filter((p) => p.ok).map((p) => p.ms)),
      probeFailures: probes.filter((p) => !p.ok).length,
      pgConnections: { max: max(pgs.map((p) => p.connections)) },
      storeWritesPerSecond: { mean: mean(writes), max: max(writes) },
      postgresCores: { mean: mean(backends), max: max(backends) },
    };
  }
}
