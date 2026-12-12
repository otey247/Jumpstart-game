// A proxy in front of the hosted server that counts what crosses the wire: every request a device sends, a page's
// and its service worker's alike, with the answer's status and the bytes of its body. The browser's own request
// events can't tell a download from a file its cache answered; the far side of the connection can.

import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Hit {
  path: string;
  status: number;
  /** Bytes of the answer's body as sent, compressed or not. */
  bytes: number;
}

export interface CountingProxy {
  /** Where the browser goes: an origin of its own, with its own cache and service worker. */
  origin: string;
  hits: Hit[];
  close(): Promise<void>;
}

/** Start a proxy to `target` on a free port. It forwards GET and HEAD requests unchanged and counts the answers. */
export async function countingProxy(target: string): Promise<CountingProxy> {
  const to = new URL(target);
  const hits: Hit[] = [];
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    const upstream = httpRequest(
      {
        host: to.hostname,
        port: to.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: to.host },
      },
      (answer) => {
        const hit: Hit = { path, status: answer.statusCode ?? 0, bytes: 0 };
        hits.push(hit);
        res.writeHead(hit.status, answer.headers);
        answer.on("data", (chunk: Buffer) => (hit.bytes += chunk.length));
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      hits.push({ path, status: 0, bytes: 0 });
      res.writeHead(502).end();
    });
    req.pipe(upstream);
  });
  // The realtime socket is not forwarded: a page that asks for one finds none.
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://localhost:${port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
