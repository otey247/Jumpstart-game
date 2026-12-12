import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * The client address of an upgrade request, as Fastify computes `request.ip` with TRUST_PROXY: behind the ingress,
 * the last X-Forwarded-For entry (the one the ingress appended); otherwise the socket's peer.
 */
export function clientAddress(request: IncomingMessage, trustProxy: boolean): string {
  const peer = request.socket.remoteAddress ?? "";
  if (!trustProxy) return peer;
  const header = request.headers["x-forwarded-for"];
  const value = Array.isArray(header) ? header.join(",") : header;
  const last = value
    ?.split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .at(-1);
  return last ?? peer;
}

const STATUS_TEXT: Record<number, string> = {
  403: "Forbidden",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

/** The bytes of a message sent over a WebSocket, as `ws` sends them without the frame's header. */
export function byteLengthOf(data: string | ArrayBufferLike | Blob | ArrayBufferView): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (data instanceof Blob) return data.size;
  return data.byteLength;
}

/** Answers an upgrade request with a bare HTTP status and closes the socket once the answer is written. */
export function refuseUpgrade(socket: Duplex, status: number): void {
  if (socket.destroyed) return;
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
