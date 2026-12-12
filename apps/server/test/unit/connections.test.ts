import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpConnections } from "../../src/http/connections.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

/** A server whose requests wait until the test answers them. */
async function startServer() {
  const waiting: Array<(response: ServerResponse) => void> = [];
  const server = createServer((_request, response) => waiting.shift()?.(response));
  const connections = new HttpConnections(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => server.close());
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    connections,
    /** Resolves with the response to the next request, once it arrives. */
    nextRequest: () => new Promise<ServerResponse>((resolve) => waiting.push(resolve)),
    /** A raw client connection, returned once the server has accepted it. */
    async open(): Promise<Socket> {
      const accepted = once(server, "connection");
      const socket = connect(port, "127.0.0.1");
      socket.setEncoding("utf8");
      cleanup.push(() => socket.destroy());
      await accepted;
      return socket;
    },
    /** Closes the server: "closed" once it has, "still waiting" if it has not after `withinMs`. */
    close(withinMs = 1_000): Promise<string> {
      const closing = new Promise<string>((resolve) => server.close(() => resolve("closed")));
      const stuck = new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), withinMs).unref());
      return Promise.race([closing, stuck]);
    },
  };
}

describe("HttpConnections", () => {
  it("ends a connection that never sent a request, which would hold the server's close", async () => {
    const http = await startServer();
    const socket = await http.open();
    const ended = once(socket, "close");
    expect(http.connections.size).toBe(1);

    expect(http.connections.close()).toBe(1);
    expect(await http.close()).toBe("closed");
    await ended;
    expect(http.connections.size).toBe(0);
  });

  it("answers a request in flight in full, then ends its connection", async () => {
    const http = await startServer();
    const socket = await http.open();
    let received = "";
    socket.on("data", (chunk: string) => (received += chunk));
    const request = http.nextRequest();
    socket.write("GET /slow HTTP/1.1\r\nHost: gt.test\r\nConnection: keep-alive\r\n\r\n");
    const response = await request;

    expect(http.connections.close()).toBe(0);
    const closing = http.close();
    const ended = once(socket, "close");
    expect(socket.destroyed).toBe(false);
    response.end("done");
    await ended;
    expect(await closing).toBe("closed");
    expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(received).toMatch(/\r\n\r\n(done|4\r\ndone\r\n0\r\n\r\n)$/);
  });

  it("ends a connection whose request never finishes arriving, once the close's grace is over", async () => {
    const http = await startServer();
    const socket = await http.open();
    const request = http.nextRequest();
    socket.write(
      "POST /upload HTTP/1.1\r\nHost: gt.test\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{",
    );
    await request;
    const ended = once(socket, "close");

    expect(http.connections.close(100)).toBe(0);
    expect(await http.close()).toBe("closed");
    await ended;
  });

  it("lets a request the server is still working on finish past the close's grace", async () => {
    const http = await startServer();
    const socket = await http.open();
    let received = "";
    socket.on("data", (chunk: string) => (received += chunk));
    const request = http.nextRequest();
    socket.write("GET /slow HTTP/1.1\r\nHost: gt.test\r\nConnection: keep-alive\r\n\r\n");
    const response = await request;

    expect(http.connections.close(50)).toBe(0);
    const closing = http.close();
    // Proving that something does not happen: well past the grace, the connection is still open.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(socket.destroyed).toBe(false);
    const ended = once(socket, "close");
    response.end("done");
    await ended;
    expect(await closing).toBe("closed");
    expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
  });

  it("ends a connection once its answer, written after the grace, waits on a client that does not read it", async () => {
    const http = await startServer();
    const socket = await http.open();
    socket.pause();
    const request = http.nextRequest();
    socket.write("GET /export HTTP/1.1\r\nHost: gt.test\r\n\r\n");
    const response = await request;

    expect(http.connections.close(50)).toBe(0);
    const closing = http.close(2_000);
    // Proving that something does not happen: past the grace, the request the server works on keeps its connection.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(http.connections.size).toBe(1);
    // More than the operating system holds for one connection, so most of it waits in the server for the client.
    response.end(Buffer.alloc(32 * 1024 * 1024));
    expect(await closing).toBe("closed");
  });

  it("ends a kept-alive connection between requests, and one that opens after the close", async () => {
    const http = await startServer();
    const idle = await http.open();
    const request = http.nextRequest();
    idle.write("GET / HTTP/1.1\r\nHost: gt.test\r\n\r\n");
    const answered = once(idle, "data");
    (await request).end("ok");
    await answered;
    const idleEnded = once(idle, "close");

    expect(http.connections.close()).toBe(1);
    await idleEnded;
    // Still listening until the server closes: a connection that arrives now ends at once.
    const late = await http.open();
    await once(late, "close");
    expect(await http.close()).toBe("closed");
  });
});
