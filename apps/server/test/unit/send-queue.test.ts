import { describe, expect, it } from "vitest";
import { MAX_QUEUE_BUDGET, MIN_QUEUE_BUDGET, processMemory, sendQueueBudget } from "../../src/realtime/send-queue.ts";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe("sendQueueBudget", () => {
  it("is half the memory outside the heap, in a container", () => {
    // 2 GiB with --max-old-space-size=1536, whose heap limit V8 reports as about 1,584 MiB.
    expect(sendQueueBudget({ constrained: 2 * GiB, total: 16 * GiB, heapLimit: 1584 * MiB })).toBe(232 * MiB);
    expect(sendQueueBudget({ constrained: 4 * GiB, total: 16 * GiB, heapLimit: 3120 * MiB })).toBe(488 * MiB);
  });

  it("uses the machine's memory when nothing constrains the process", () => {
    expect(sendQueueBudget({ constrained: 0, total: 3 * GiB, heapLimit: 2 * GiB })).toBe(512 * MiB);
    // A limit above the machine's memory is no limit.
    expect(sendQueueBudget({ constrained: 64 * GiB, total: 3 * GiB, heapLimit: 2 * GiB })).toBe(512 * MiB);
  });

  it("stays between its floor and its ceiling", () => {
    expect(sendQueueBudget({ constrained: 1 * GiB, total: 16 * GiB, heapLimit: 1 * GiB })).toBe(MIN_QUEUE_BUDGET);
    expect(sendQueueBudget({ constrained: 1 * GiB, total: 16 * GiB, heapLimit: 2 * GiB })).toBe(MIN_QUEUE_BUDGET);
    expect(sendQueueBudget({ constrained: 0, total: 64 * GiB, heapLimit: 4 * GiB })).toBe(MAX_QUEUE_BUDGET);
  });

  it("reads this process's memory", () => {
    const memory = processMemory();
    expect(memory.total).toBeGreaterThan(0);
    expect(memory.heapLimit).toBeGreaterThan(0);
    const budget = sendQueueBudget(memory);
    expect(budget).toBeGreaterThanOrEqual(MIN_QUEUE_BUDGET);
    expect(budget).toBeLessThanOrEqual(MAX_QUEUE_BUDGET);
  });
});
