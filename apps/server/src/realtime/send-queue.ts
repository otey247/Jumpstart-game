// What waits to be sent to devices, over the whole server (docs/architecture.md, "Realtime", "What waits to be sent").
//
// Bytes the server has written to a socket wait until the device reads them: in the operating system's send buffer
// for the socket first, then in the process's memory. Both are outside the JavaScript heap, so the heap limit does not
// bound them, and both count toward the container's memory; a device that asks for documents and stops reading makes
// the server hold every answer. Each socket has its own cap; this sizes the cap on all of them together from the
// memory the container leaves outside the heap.

import { totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";

/** The least and the most all sockets together may hold waiting to be sent, whatever the memory. */
export const MIN_QUEUE_BUDGET = 32 * 1024 * 1024;
export const MAX_QUEUE_BUDGET = 1024 * 1024 * 1024;

export interface ProcessMemory {
  /** The memory the operating system allows the process (a container's limit), or 0 when it sets none. */
  constrained: number;
  /** The machine's memory. */
  total: number;
  /** The most the JavaScript heap may take (Node's `--max-old-space-size`, and the heap's own overhead). */
  heapLimit: number;
}

export function processMemory(): ProcessMemory {
  return {
    constrained: process.constrainedMemory() ?? 0,
    total: totalmem(),
    heapLimit: getHeapStatistics().heap_size_limit,
  };
}

/**
 * Bytes all sockets together may hold waiting to be sent: half of the memory the process has outside its heap, the
 * other half left for everything else that lives there (the code, the buffers of what devices send, and the encoded
 * documents being stored or sent). 232 MiB in a container of 2 GiB running with `--max-old-space-size=1536`, which
 * V8 reports as a heap limit of about 1,584 MiB.
 */
export function sendQueueBudget({ constrained, total, heapLimit }: ProcessMemory): number {
  const memory = constrained > 0 && constrained < total ? constrained : total;
  const outside = Math.floor((memory - heapLimit) / 2);
  return Math.min(MAX_QUEUE_BUDGET, Math.max(MIN_QUEUE_BUDGET, outside));
}
