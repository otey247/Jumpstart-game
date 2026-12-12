// Holds the server to a share of one core the way a container's CPU limit does: a CPU quota over Kubernetes'
// default 100 ms period, in a cgroup of its own. Linux only, and it needs a writable cgroup
// hierarchy (root): v2 when /sys/fs/cgroup is unified, else v1's cpu controller.
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PERIOD_US = 100_000;

export class CpuLimit {
  private constructor(private readonly dir: string) {}

  /** Creates (or reuses) the group `name` with a quota of `cores`. */
  static create(name: string, cores: number): CpuLimit {
    if (!(cores > 0)) throw new Error("--server-cpu takes a share of a core greater than 0, like 0.5");
    const v2 = existsSync("/sys/fs/cgroup/cgroup.controllers");
    const dir = v2 ? join("/sys/fs/cgroup", name) : join("/sys/fs/cgroup/cpu", name);
    const quota = String(Math.round(cores * PERIOD_US));
    try {
      mkdirSync(dir, { recursive: true });
      if (v2) {
        writeFileSync(join(dir, "cpu.max"), `${quota} ${PERIOD_US}`);
      } else {
        writeFileSync(join(dir, "cpu.cfs_period_us"), String(PERIOD_US));
        writeFileSync(join(dir, "cpu.cfs_quota_us"), quota);
      }
    } catch (err) {
      throw new Error(`--server-cpu needs a cgroup it can write (Linux, as root): ${(err as Error).message}`, {
        cause: err,
      });
    }
    return new CpuLimit(dir);
  }

  /** Moves a process, with all its threads, into the group. */
  add(pid: number): void {
    writeFileSync(join(this.dir, "cgroup.procs"), String(pid));
  }

  /** Removes the group once its processes have exited; one still in use is left for the next run to reuse. */
  remove(): void {
    try {
      rmdirSync(this.dir);
    } catch {
      // Still holds a process.
    }
  }
}
