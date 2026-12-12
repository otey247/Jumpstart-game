// The pace a backup must keep while it arrives or leaves (docs/architecture.md, "Backup format").
//
// A backup's body is read in its turn, and an export's file is memory until it has left, so a client that sends or
// reads slowly decides how long the server holds both. A transfer therefore has to keep moving: a set number of bytes
// in every window, and done within a longest time, whatever the client does.

import type { IncomingMessage } from "node:http";
import { Readable, Transform } from "node:stream";

export interface PaceSettings {
  /** Bytes a second a transfer must move, counted over each window. */
  minBytesPerS: number;
  /** A window, in milliseconds. A transfer that stops is ended within two of them. */
  windowMs: number;
  /** The longest a transfer may take in all, in milliseconds. */
  maxMs: number;
}

/**
 * 32 KiB a second, a quarter of a megabit, over each 10 seconds, so a transfer that stops is ended within 20 seconds,
 * inside the 30 seconds the next backup waits for its turn. Four minutes in all, which is as long as the platform's
 * ingress lets any request take.
 */
export const DEFAULT_PACE: PaceSettings = { minBytesPerS: 32 * 1024, windowMs: 10_000, maxMs: 240_000 };

/** Why a transfer was ended: it moved too little in one window, or it took longer than any may. */
export type Late = "stalled" | "too_long";

/**
 * Watches one transfer: `add` what moved as it moves, `rest` once all of it is on its way, `stop` once it is over.
 * Calls `onLate` once at most.
 */
export class Pace {
  private moved = 0;
  private atWindowStart = 0;
  private window: NodeJS.Timeout | null = null;
  private deadline: NodeJS.Timeout | null;
  private readonly late: (why: Late) => void;

  constructor(
    private readonly settings: PaceSettings,
    onLate: (why: Late, moved: number) => void,
  ) {
    const least = (settings.minBytesPerS * settings.windowMs) / 1000;
    this.late = (why) => {
      this.stop();
      onLate(why, this.moved);
    };
    this.everyWindow(() => {
      if (this.moved - this.atWindowStart < least) this.late("stalled");
      else this.atWindowStart = this.moved;
    });
    this.deadline = setTimeout(() => this.late("too_long"), settings.maxMs);
    // Neither holds the process open: a stop ends what still moves through the connections it closes.
    this.deadline.unref();
  }

  add(bytes: number): void {
    this.moved += bytes;
  }

  /**
   * The last of it has been handed over, and what the connection has not taken yet is less than a window's worth: it
   * has one more window to leave, however little that is.
   */
  rest(): void {
    if (!this.deadline) return;
    this.everyWindow(() => this.late("stalled"));
  }

  stop(): void {
    if (this.window) clearInterval(this.window);
    if (this.deadline) clearTimeout(this.deadline);
    this.window = null;
    this.deadline = null;
  }

  private everyWindow(check: () => void): void {
    if (this.window) clearInterval(this.window);
    this.window = setInterval(check, this.settings.windowMs);
    this.window.unref();
  }
}

/**
 * A request's body as it arrives, counted by `pace`: what Fastify reads in place of the request itself (a preParsing
 * hook returns it). The pace stops when the body has arrived whole or the request ends.
 */
export function pacedBody(request: IncomingMessage, pace: Pace): Readable {
  const body = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      pace.add(chunk.length);
      done(null, chunk);
    },
    flush(done) {
      pace.stop();
      done();
    },
  });
  // A request that breaks off says so to whoever reads the body, as it would without the count.
  request.once("error", (err) => body.destroy(err));
  body.once("close", () => pace.stop());
  return request.pipe(body);
}

/** How much of a file goes to the response at a time: what moved is known to this many bytes. */
const PIECE = 64 * 1024;

/**
 * A file as it leaves, counted by `pace`: a piece is taken only when the response has room for it, so the count
 * follows what the client's connection has taken. The pieces are views of `file`, not copies. The pace goes on after
 * the last piece, until whoever sends the file stops it: the response still holds the end of the file then.
 */
export function pacedFile(file: Buffer, pace: Pace): Readable {
  let at = 0;
  return new Readable({
    highWaterMark: PIECE,
    read() {
      if (at >= file.length) {
        pace.rest();
        this.push(null);
        return;
      }
      const piece = file.subarray(at, at + PIECE);
      at += piece.length;
      pace.add(piece.length);
      this.push(piece);
    },
  });
}
