// Holds the server to a container's memory: a memory cgroup of its own, below the driver's, with the limit a
// container of that size has. The kernel kills a process that needs more, as a container's runtime does (exit
// 137). Linux only, and it needs a writable cgroup hierarchy (root): v1's memory controller, or v2.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface MemoryUse {
  /** The most the group held at once, page cache included. */
  peakBytes: number | null;
  /** Processes the kernel killed in the group for want of memory. */
  oomKills: number | null;
}

export class MemoryLimit {
  private constructor(
    private readonly dir: string,
    private readonly v2: boolean,
  ) {}

  /** Creates (or reuses) the group `name` below the driver's own, limited to `bytes`. */
  static create(name: string, bytes: number): MemoryLimit {
    if (!(bytes > 0)) throw new Error("--server-memory takes a size in MiB greater than 0, like 2048");
    const lines = readFileSync("/proc/self/cgroup", "utf8").split("\n");
    const v1 = lines.find((line) => /^\d+:memory:/.test(line));
    const own = v1 ? v1.replace(/^\d+:memory:/, "") : (lines.find((line) => line.startsWith("0::")) ?? "0::/").slice(3);
    const dir = v1 ? join("/sys/fs/cgroup/memory", own, name) : join("/sys/fs/cgroup", own, name);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, v1 ? "memory.limit_in_bytes" : "memory.max"), String(bytes));
    } catch (err) {
      throw new Error(`--server-memory needs a cgroup it can write (Linux, as root): ${(err as Error).message}`, {
        cause: err,
      });
    }
    return new MemoryLimit(dir, !v1);
  }

  /** Moves a process, with all its threads, into the group. */
  add(pid: number): void {
    writeFileSync(join(this.dir, "cgroup.procs"), String(pid));
  }

  /** What the group has used so far. */
  use(): MemoryUse {
    const read = (file: string): string | null => {
      try {
        return readFileSync(join(this.dir, file), "utf8");
      } catch {
        return null;
      }
    };
    const peak = read(this.v2 ? "memory.peak" : "memory.max_usage_in_bytes");
    const events = read(this.v2 ? "memory.events" : "memory.oom_control");
    return {
      peakBytes: peak === null ? null : Number(peak.trim()),
      oomKills: events === null ? null : Number(/oom_kill (\d+)/.exec(events)?.[1] ?? 0),
    };
  }

  /** Removes the group once its processes have exited. */
  remove(): void {
    try {
      rmdirSync(this.dir);
    } catch {
      // Still holds a process.
    }
  }
}
