import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";
import type { FastifyBaseLogger } from "fastify";
import { HttpError } from "./errors.ts";
import { DEFAULT_PACE, Pace, pacedBody, pacedFile, type Late, type PaceSettings } from "./pace.ts";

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
  /** The pace a backup's body must keep while it arrives in its turn, and an export's file while it leaves. */
  pace: PaceSettings;
  /**
   * Bytes of export files that may be on their way out with their turns given back. An export whose file would take
   * the files in flight past this keeps its turn until the file has left.
   */
  sendingBytes: number;
}

/** Heap for each piece of work at once: room for one at the bounds beside a workshop at its bounds open on devices. */
export const HEAP_PER_SLOT = 1024 * 1024 * 1024;

/** A piece of work at a time for each gibibyte of the heap limit, and always one. */
export function workSlots(heapLimit: number = getHeapStatistics().heap_size_limit): number {
  return Math.max(1, Math.floor(heapLimit / HEAP_PER_SLOT));
}

/**
 * Room for two exports of workshops at their bounds (28 MiB each) to leave while a third piece of work runs. The
 * files are outside the heap, in the half of that memory the realtime send budget leaves free (realtime/send-queue.ts).
 */
export const SENDING_BYTES = 64 * 1024 * 1024;

export const defaultWorkGateSettings = (): WorkGateSettings => ({
  slots: workSlots(),
  maxWaitMs: 30_000,
  pace: DEFAULT_PACE,
  sendingBytes: SENDING_BYTES,
});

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

/** A request's turn, from the moment it starts. */
export interface Turn {
  /**
   * The request's body, to read in place of the request itself. It has to keep the gate's pace: when it does not,
   * the body fails with `refusal()`, which the request is answered with.
   */
  body(request: IncomingMessage, refusal: () => Error): Readable;
  /**
   * Runs the request's work. The turn lasts at least until the work settles: a client that leaves meanwhile does not
   * make room for more work while this one still holds its memory.
   */
  work<T>(run: () => Promise<T>): Promise<T>;
  /**
   * The work is done and `file` is its answer. Gives the turn back for the next piece of work, unless the files on
   * their way out are too many already, and returns the file to send: it has to keep the gate's pace, and the
   * response is destroyed when it does not. The session's next backup still waits until this response closes.
   */
  send(file: Buffer): Readable;
}

/**
 * Turns for backup work, first come, first served: `slots` at once, and one per session, running or waiting. A turn
 * lasts until its response closes, whether it was sent or the connection dropped, and until its work has settled, so
 * every way a request ends gives its turn back and none gives it back while the work still runs. What the client
 * decides is held to a pace (http/pace.ts): a body that arrives too slowly is refused, and an export's file leaves
 * after the turn was given back, is counted against `sendingBytes`, and is cut off when it leaves too slowly. A
 * request that waits longer than `maxWaitMs` is refused with 503 `busy`. Once the server closes, every request still
 * waiting, and every later one, is refused with 503 `server_restarting`.
 */
export class WorkGate {
  private running = 0;
  private closed = false;
  private sending = 0;
  private readonly queue: Waiter[] = [];
  private readonly sessions = new Set<string>();

  constructor(
    readonly settings: WorkGateSettings,
    /**
     * Hears of each request refused because it waited too long (backups pile up beyond what the server runs), and of
     * each transfer ended because it was too slow.
     */
    private readonly log?: Pick<FastifyBaseLogger, "warn">,
  ) {}

  /** Turns running and waiting now. */
  get load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.queue.length };
  }

  /** Bytes of export files on their way out now, their turns given back. */
  get sendingBytes(): number {
    return this.sending;
  }

  /**
   * Waits for a turn for the work that `response` answers, on behalf of session `session`. Refuses at once with 429
   * `backup_in_progress` while the session has a turn running or waiting, or a file still on its way out.
   */
  async enter(session: string, response: ServerResponse): Promise<Turn> {
    if (this.closed) throw restarting();
    if (this.sessions.has(session)) throw alreadyRunning();
    // A response that already closed would never give its turn back.
    if (response.destroyed) throw requestGone();
    this.sessions.add(session);
    let ended = false;
    let running = false;
    let responseClosed = false;
    let working = 0;
    let sending = 0;
    let pace: Pace | null = null;
    let waiter: Waiter | null = null;
    let refuse: ((err: HttpError) => void) | null = null;
    const giveBack = (): void => {
      if (!running) return;
      running = false;
      this.running -= 1;
      this.startWaiting();
    };
    const end = (refusal: HttpError = requestGone()): void => {
      if (ended) return;
      ended = true;
      response.off("close", onClose);
      pace?.stop();
      this.sessions.delete(session);
      this.sending -= sending;
      if (running) {
        giveBack();
      } else if (waiter) {
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        refuse?.(refusal);
      }
    };
    const onClose = () => {
      responseClosed = true;
      pace?.stop();
      if (working === 0) end();
    };
    const tooSlow = (transfer: "upload" | "export", why: Late, moved: number, total?: number) =>
      this.log?.warn({ transfer, why, moved, total }, "A backup moved too slowly and was ended");
    const turn: Turn = {
      body: (request, refusal) => {
        pace?.stop();
        const body = pacedBody(
          request,
          (pace = new Pace(this.settings.pace, (why, moved) => {
            tooSlow("upload", why, moved);
            body.destroy(refusal());
          })),
        );
        return body;
      },
      work: async (run) => {
        // The request ended before its work began, and gave its turn back: nobody waits for the answer.
        if (ended) throw requestGone();
        working += 1;
        try {
          return await run();
        } finally {
          working -= 1;
          if (responseClosed && working === 0) end();
        }
      },
      send: (file) => {
        pace?.stop();
        if (running && !ended && this.sending + file.length <= this.settings.sendingBytes) {
          sending = file.length;
          this.sending += sending;
          giveBack();
        }
        return pacedFile(
          file,
          (pace = new Pace(this.settings.pace, (why, moved) => {
            tooSlow("export", why, moved, file.length);
            response.destroy();
          })),
        );
      },
    };
    response.on("close", onClose);
    if (this.running < this.settings.slots && this.queue.length === 0) {
      running = true;
      this.running += 1;
      return turn;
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
    return turn;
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
