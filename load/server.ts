// The server under load: the production bundle as its own process, on its own database and port. Its log lines are
// counted (never kept), and its CPU time and memory are read from /proc.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import pg from "pg";
import { SERVER_BUNDLE } from "./build-server.ts";
import { CpuLimit } from "./cpu-limit.ts";
import { bump, counts, sleep } from "./lib.ts";
import { MemoryLimit, type MemoryUse } from "./memory-limit.ts";

export interface ServerOptions {
  port: number;
  databaseUrl: string;
  /** Where the process runs: a scratch directory, so no .env is picked up. */
  cwd: string;
  secret: string;
  env?: Record<string, string>;
  /** Hold the process to this share of one core (cpu-limit.ts), as a `containerCpu` of that size does. */
  cpuLimit?: number;
  /** Hold the process to this many bytes (memory-limit.ts), as a container's memory limit does. */
  memoryLimit?: number;
  /** The heap limit in MiB (`--max-old-space-size`), as the image sets it for its container size. */
  heapMb?: number;
}

const CLOCK_TICKS = Number(execFileSync("getconf", ["CLK_TCK"]).toString().trim()) || 100;

const MAX_KEPT_WARNINGS = 200;

/** What the server logged, counted: warnings and errors by message, responses by status, and its stderr lines. */
export class ServerLog {
  readonly warnings = counts();
  readonly statuses = counts();
  readonly stderr = counts();
  /** The figures of each `Realtime load` line, once a minute: counts and timings only. */
  readonly load: Array<Record<string, unknown>> = [];
  /** The first warnings and errors as logged, with their fields: the server logs no content, names, or codes. */
  readonly warned: Array<Record<string, unknown>> = [];
  listening = 0;

  line(text: string): void {
    let entry: { level?: unknown; msg?: unknown; res?: { statusCode?: unknown } } & Record<string, unknown>;
    try {
      entry = JSON.parse(text) as typeof entry;
    } catch {
      bump(this.stderr, "stdout, not JSON");
      return;
    }
    const msg = typeof entry.msg === "string" ? entry.msg : "";
    if (msg === "request completed" && typeof entry.res?.statusCode === "number") {
      bump(this.statuses, String(entry.res.statusCode));
    }
    if (msg.startsWith("Server listening")) this.listening += 1;
    if (msg === "Realtime load") {
      const { level: _level, time: _time, pid: _pid, hostname: _hostname, msg: _msg, ...figures } = entry;
      this.load.push(figures);
    }
    if (typeof entry.level === "number" && entry.level >= 40) {
      bump(this.warnings, `${entry.level}: ${msg}`);
      if (this.warned.length < MAX_KEPT_WARNINGS) this.warned.push(entry);
    }
  }

  /** Hocuspocus prints some closes on stderr as plain text: counted by close code, never kept. */
  errLine(text: string): void {
    const code = /code: (\d+)/.exec(text)?.[1];
    bump(this.stderr, code ? `close ${code}` : "other");
  }

  reset(): void {
    for (const record of [this.warnings, this.statuses, this.stderr])
      for (const key of Object.keys(record)) delete record[key];
    this.load.length = 0;
    this.warned.length = 0;
  }
}

export class ServerProcess {
  readonly log = new ServerLog();
  /** What the memory limit's group used, read when the process exits. */
  memory: MemoryUse | null = null;
  private memoryLimit: MemoryLimit | null = null;
  private child: ChildProcess | null = null;
  private exited: Promise<{ code: number | null; signal: string | null }> | null = null;

  constructor(readonly options: ServerOptions) {}

  get origin(): string {
    return `http://localhost:${this.options.port}`;
  }

  get base(): string {
    return `http://127.0.0.1:${this.options.port}`;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get running(): boolean {
    return this.child !== null;
  }

  /** Starts the bundle and resolves once /readyz answers 200. */
  async start(timeoutMs = 60_000): Promise<void> {
    this.launch();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this.child) throw new Error("The server exited while starting");
      try {
        const res = await fetch(`${this.base}/readyz`);
        if (res.status === 200) return;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) throw new Error("The server did not become ready");
      await sleep(200);
    }
  }

  /** Starts the bundle without waiting for it: it is still loading, migrating, or starting to listen. */
  launch(): void {
    if (this.child) throw new Error("The server is already running");
    mkdirSync(this.options.cwd, { recursive: true });
    const child = spawn(process.execPath, [SERVER_BUNDLE], {
      cwd: this.options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "development",
        AUTH_MODE: "dev",
        HOST: "127.0.0.1",
        PORT: String(this.options.port),
        APP_ORIGIN: this.origin,
        APP_SECRET: this.options.secret,
        DATABASE_URL: this.options.databaseUrl,
        DATABASE_SSL: "disable",
        LOG_LEVEL: "info",
        // No web shell: the load drives the API and the realtime endpoint only.
        WEB_DIST: `${this.options.cwd}/no-web-shell`,
        ...(this.options.heapMb === undefined ? {} : { NODE_OPTIONS: `--max-old-space-size=${this.options.heapMb}` }),
        ...this.options.env,
      },
    });
    this.child = child;
    if (this.options.cpuLimit !== undefined && child.pid !== undefined) {
      const limit = CpuLimit.create(`gt-load-server-${this.options.port}`, this.options.cpuLimit);
      limit.add(child.pid);
      child.once("exit", () => limit.remove());
    }
    if (this.options.memoryLimit !== undefined && child.pid !== undefined) {
      const limit = MemoryLimit.create(`gt-load-server-memory-${this.options.port}`, this.options.memoryLimit);
      limit.add(child.pid);
      this.memoryLimit = limit;
      child.once("exit", () => {
        this.memory = limit.use();
        limit.remove();
        this.memoryLimit = null;
      });
    }
    createInterface({ input: child.stdout! }).on("line", (line) => this.log.line(line));
    createInterface({ input: child.stderr! }).on("line", (line) => this.log.errLine(line));
    this.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        resolve({ code, signal });
      });
    });
  }

  /** Sends a signal and waits for the process to exit. */
  async stop(signal: NodeJS.Signals = "SIGTERM", timeoutMs = 40_000): Promise<{ code: number | null; ms: number }> {
    const child = this.child;
    const exited = this.exited;
    if (!child || !exited) return { code: null, ms: 0 };
    const started = Date.now();
    child.kill(signal);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const { code } = await exited;
    clearTimeout(timer);
    return { code, ms: Date.now() - started };
  }

  /** CPU seconds the process has used, user and system. */
  cpuSeconds(): number | null {
    const pid = this.pid;
    if (!pid) return null;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // utime and stime are fields 14 and 15 of the whole line, 12 and 13 after the command name.
      return (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS;
    } catch {
      return null;
    }
  }

  /** What the memory limit's group has used, while the process runs; after, what it used. */
  memoryUse(): MemoryUse | null {
    return this.memoryLimit?.use() ?? this.memory;
  }

  /** Resident memory in bytes. */
  rssBytes(): number | null {
    const pid = this.pid;
    if (!pid) return null;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = /VmRSS:\s+(\d+) kB/.exec(status)?.[1];
      return kb ? Number(kb) * 1024 : null;
    } catch {
      return null;
    }
  }
}

/** Empties a database the driver owns, so a run starts from nothing; the server migrates it on start. */
export async function resetDatabase(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  try {
    await client.connect();
  } catch (err) {
    if ((err as { code?: string }).code === "3D000") {
      throw new Error("The load database does not exist: create it (createdb gt_load) or pass --database.", {
        cause: err,
      });
    }
    throw err;
  }
  try {
    await client.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.query("CREATE SCHEMA public");
  } finally {
    await client.end();
  }
}
