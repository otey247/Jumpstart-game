import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { FastifyBaseLogger } from "fastify";

interface InFlight {
  request: IncomingMessage;
  response: ServerResponse;
}

/** The server is still working on the request: it has arrived in full, and its answer has not been written yet. */
const working = ({ request, response }: InFlight): boolean => request.complete && !response.writableEnded;

/** Once a close's grace is over, how often it looks again for connections that only wait on their clients. */
const RECHECK_MS = 250;

/**
 * The HTTP connections a server holds, and the requests each has in flight, so that a close ends the connections
 * nothing is using. A server that closes waits for every connection to end. Node ends those idle between two requests,
 * but it counts a connection whose first request has not arrived as busy (a browser's speculative preconnect sends
 * nothing at all), and it keeps a connection alive after answering a request that was in flight when the close
 * began. Either would hold the close until its client or the keep-alive timeout gave up. So would a client that sends
 * its request slowly or never finishes it, or reads its answer slowly, so those connections end once the close's
 * grace is over.
 *
 * WebSocket upgrades never count as requests: the realtime server owns those sockets and has closed them before
 * `close` runs.
 */
export class HttpConnections {
  private readonly inFlight = new Map<Socket, Set<InFlight>>();
  private closing = false;
  private cutTimer: NodeJS.Timeout | null = null;

  constructor(
    server: Server,
    /** Hears how many connections a close ended while they waited on their clients. */
    private readonly log?: Pick<FastifyBaseLogger, "warn">,
  ) {
    server.on("connection", (socket: Socket) => {
      this.inFlight.set(socket, new Set());
      socket.once("close", () => {
        this.inFlight.delete(socket);
        if (this.inFlight.size === 0) this.stopCutting();
      });
      // The server can still accept connections while its close hooks run; none of them will be answered.
      if (this.closing) socket.destroy();
    });
    // Ahead of the app's own listener, so the request counts before anything can answer it.
    server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
      const socket = request.socket as Socket;
      const requests = this.inFlight.get(socket);
      if (!requests) return;
      const entry = { request, response };
      requests.add(entry);
      response.once("close", () => this.settle(socket, entry));
    });
  }

  /** Connections open now, busy or not. */
  get size(): number {
    return this.inFlight.size;
  }

  /**
   * Ends every connection with no request in flight, and each other one once its last request is answered. After
   * `graceMs`, it also ends each connection that only waits on its client: one whose request is still arriving, or
   * whose answer is written but still being sent. A request the server is still working on is never cut, so nothing
   * it does goes unanswered for want of time. Returns how many connections it ended at once.
   */
  close(graceMs = Infinity): number {
    this.closing = true;
    let ended = 0;
    for (const [socket, requests] of this.inFlight) {
      if (requests.size > 0) continue;
      socket.destroy();
      ended += 1;
    }
    if (Number.isFinite(graceMs) && this.cutTimer === null && this.inFlight.size > ended) {
      this.cutTimer = setTimeout(() => this.startCutting(), Math.max(0, graceMs));
      this.cutTimer.unref();
    }
    return ended;
  }

  private settle(socket: Socket, entry: InFlight): void {
    const requests = this.inFlight.get(socket);
    if (!requests?.delete(entry)) return;
    // Ends the connection once the response is written, as Node does for a response marked to close it.
    if (this.closing && requests.size === 0) socket.destroySoon();
  }

  private startCutting(): void {
    // A request the server was still working on can write its answer later, to a client that reads it slowly.
    this.cutTimer = setInterval(() => this.cutClientWaits(), RECHECK_MS);
    this.cutTimer.unref();
    this.cutClientWaits();
  }

  private cutClientWaits(): void {
    let cut = 0;
    for (const [socket, requests] of this.inFlight) {
      if (requests.size === 0 || socket.destroyed || [...requests].some(working)) continue;
      socket.destroy();
      cut += 1;
    }
    if (cut > 0) this.log?.warn({ connections: cut }, "Ended connections still waiting on their clients at shutdown");
  }

  private stopCutting(): void {
    if (this.cutTimer) clearInterval(this.cutTimer);
    this.cutTimer = null;
  }
}
