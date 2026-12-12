import type { ServerResponse } from "node:http";
import { getHeapStatistics } from "node:v8";
import type { FastifyBaseLogger } from "fastify";
import { HttpError } from "./errors.ts";

/**
 * How much backup work the server does at once (docs/architecture.md, "Backup format"). An export reads every document of
 * the workshop the caller can read, an import builds every document of a new one, and a merge does both: for a
 * workshop at its bounds, each holds 400 to 600 MiB of heap for a few seconds (docs/capacity.md, "Workshops at their
 * bounds"). Run all at once, a dozen exports of one such workshop take the server past its heap and stop it.
 */
export interface WorkGateSettings {
  /** Pieces of work at once. */
  slots: number;
  /** How long a request waits for its turn before it is refused, in milliseconds. */
  maxWaitMs: number;
}

/** Heap for each piece of work at once: room for one at the bounds beside a workshop at its bounds open on devices. */
export const HEAP_PER_SLOT = 1024 * 1024 * 1024;

/** A piece of work at a time for each gibibyte of the heap limit, and always one. */
export function workSlots(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  return Math.max(1, Math.floor(heapLimit / HEAP_PER_SLOT));
}

export const defaultWorkGateSettings = (): WorkGateSettings => ({ slots: workSlots(), maxWaitMs: 30_000 });

function busy(): HttpError {
  const err = new HttpError(503, "busy", "The server is busy with other backups. Try again in a minute.");
  err.retryAfterS = 60;
  return err;
}

/** The server is stopping: work that has not started is refused rather than cut short by the stop. */
function restarting(): HttpError {
  const err = new HttpError(503, "server_restarting", "The server is restarting. Try again in a minute.");
  err.retryAfterS = 60;
  return err;
}

const alreadyRunning = () =>
  new HttpError(
    429,
    "backup_in_progress",
    "Your last backup request is still running. Wait for it to finish, then try again.",
  );

/** The request left before its turn: nobody hears this. */
const requestGone = () => new HttpError(499, "request_gone", "The request ended before its turn.");

interface Waiter {
  /** Starts the request's work. */
  start(): void;
  /** Ends the request's turn before its work starts, refusing it with `refusal`. */
  end(refusal: HttpError): void;
}

/**
 * Turns for backup work, first come, first served: `slots` at once, and one per session, running or waiting. A turn
 * lasts until its response closes, whether it was sent or the connection dropped, so every way a request ends gives
 * its turn back. A request that waits longer than `maxWaitMs` is refused with 503 `busy`. Once the server closes, every
 * request still waiting, and every later one, is refused with 503 `server_restarting`.
 */
export class WorkGate {
  private running = 0;
  private closed = false;
  private readonly queue: Waiter[] = [];
  private readonly sessions = new Set<string>();

  constructor(
    readonly settings: WorkGateSettings,
    /** Hears of each request refused because it waited too long: backups pile up beyond what the server runs. */
    private readonly log?: Pick<FastifyBaseLogger, "warn">,
  ) {}

  /** Turns running and waiting now. */
  get load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.queue.length };
  }

  /**
   * Waits for a turn for the work that `response` answers, on behalf of session `session`. Refuses at once with 429
   * `backup_in_progress` while the session has a turn running or waiting.
   */
  async enter(session: string, response: ServerResponse): Promise<void> {
    if (this.closed) throw restarting();
    if (this.sessions.has(session)) throw alreadyRunning();
    // A response that already closed would never give its turn back.
    if (response.destroyed) throw requestGone();
    this.sessions.add(session);
    let ended = false;
    let running = false;
    let waiter: Waiter | null = null;
    let refuse: ((err: HttpError) => void) | null = null;
    const end = (refusal: HttpError = requestGone()): void => {
      if (ended) return;
      ended = true;
      response.off("close", onClose);
      this.sessions.delete(session);
      if (running) {
        this.running -= 1;
        this.startWaiting();
      } else if (waiter) {
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        refuse?.(refusal);
      }
    };
    const onClose = () => end();
    response.on("close", onClose);
    if (this.running < this.settings.slots && this.queue.length === 0) {
      running = true;
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.log?.warn({ running: this.running, waiting: this.queue.length }, "Backup work waited too long");
        end(busy());
      }, this.settings.maxWaitMs);
      refuse = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      waiter = {
        start: () => {
          clearTimeout(timer);
          running = true;
          this.running += 1;
          resolve();
        },
        end,
      };
      this.queue.push(waiter);
    });
  }

  /**
   * The server is stopping: refuses every request still waiting, and every later one, so none starts work the stop
   * would cut short or waits past the stop's deadline. Work already running finishes.
   */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.queue]) waiter.end(restarting());
  }

  private startWaiting(): void {
    while (!this.closed && this.running < this.settings.slots && this.queue.length > 0) this.queue.shift()!.start();
  }
}
