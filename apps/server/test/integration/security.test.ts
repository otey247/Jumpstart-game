import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compressWebBuild } from "../../scripts/compress-web.mjs";
import type { Db } from "../../src/db/pool.ts";
import { DEFAULT_RATE_LIMITS } from "../../src/http/rate-limits.ts";
import {
  errorCode,
  ORIGIN,
  resetDatabase,
  startServer,
  testConfig,
  testPool,
  type Browser,
  type TestServer,
} from "./helpers.ts";

const CSP =
  "default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;" +
  "font-src 'self';connect-src 'self';worker-src 'self';manifest-src 'self';object-src 'none';base-uri 'none';" +
  "frame-ancestors 'none';form-action 'self'";

let db: Db;
let server: TestServer;
let facilitator: Browser;

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db);
  facilitator = server.browser();
  await facilitator.signIn("fac@example.com");
});

afterAll(async () => {
  await server.close();
  await db.end();
});

describe("cross-site request checks", () => {
  it("refuses state-changing requests without the app's Origin", async () => {
    for (const origin of [undefined, "http://evil.test", `${ORIGIN}.evil.test`, "null"]) {
      const res = await server.app.inject({
        method: "POST",
        url: "/api/workshops",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        cookies: Object.fromEntries(facilitator.cookies),
        payload: "{}",
      });
      expect(res.statusCode, String(origin)).toBe(403);
      expect(errorCode(res)).toBe("origin_not_allowed");
    }
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM workshops");
    expect(rows[0]!.n).toBe(0);
    // Reads need no Origin.
    expect((await server.app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(200);
  });

  it("refuses state-changing requests that are not JSON, including bodyless ones", async () => {
    for (const type of [
      undefined,
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
    ]) {
      const res = await server.app.inject({
        method: "POST",
        url: "/api/auth/dev",
        headers: { origin: ORIGIN, ...(type ? { "content-type": type } : {}) },
        payload: type === undefined ? undefined : "email=a@example.com",
      });
      expect(res.statusCode, String(type)).toBe(403);
      expect(errorCode(res)).toBe("json_required");
    }
    const logout = await server.app.inject({ method: "POST", url: "/api/auth/logout", headers: { origin: ORIGIN } });
    expect(errorCode(logout)).toBe("json_required");
    const charset = await facilitator.post("/api/workshops", {}, { "content-type": "application/json; charset=utf-8" });
    expect(charset.statusCode).toBe(201);
  });

  it("explains malformed JSON and oversized or unexpected bodies", async () => {
    const res = await server.app.inject({
      method: "POST",
      url: "/api/auth/dev",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: '{"email": ',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: { code: "invalid_json", message: "The request body is not valid JSON." } });
    const poisoned = await server.app.inject({
      method: "POST",
      url: "/api/auth/dev",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: '{"email":"a@example.com","__proto__":{"isAdmin":true}}',
    });
    expect(poisoned.statusCode).toBe(400);
    const array = await facilitator.post("/api/workshops", ["not", "an", "object"]);
    expect(array.statusCode).toBe(400);
    expect(array.json().error.message).toBe("Send the request body as a JSON object.");
    const huge = await facilitator.post("/api/workshops", { client: "x".repeat(2 * 1024 * 1024) });
    expect(huge.statusCode).toBe(413);
    expect(errorCode(huge)).toBe("payload_too_large");
  });
});

describe("response headers", () => {
  it("sends the security headers and keeps API responses out of caches", async () => {
    const res = await facilitator.get("/api/me");
    expect(res.headers["content-security-policy"]).toBe(CSP);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    // HSTS only in production: development runs over plain http.
    expect(res.headers["strict-transport-security"]).toBeUndefined();

    for (const url of ["/api/nothing-here", "/api/workshops/ws_missing"]) {
      const missing = await facilitator.get(url);
      expect(missing.statusCode).toBe(404);
      expect(missing.headers["cache-control"]).toBe("no-store");
      expect(missing.json().error.code).toMatch(/not_found$/);
    }
  });
});

describe("under a production configuration", () => {
  let production: TestServer;
  const HTTPS_ORIGIN = "https://gt.example.com";

  beforeAll(async () => {
    production = await startServer(db, {
      config: testConfig({
        NODE_ENV: "production",
        APP_ORIGIN: HTTPS_ORIGIN,
        AUTH_MODE: "oidc",
        OIDC_ISSUER: "https://login.example.com/tenant/v2.0",
        OIDC_CLIENT_ID: "client",
        OIDC_CLIENT_SECRET: "secret",
        OIDC_ALLOWED_EMAIL_DOMAINS: "example.com",
      }),
    });
  });

  afterAll(async () => {
    await production.close();
  });

  it("issues __Host- session cookies that are Secure, HttpOnly, and SameSite=Lax", async () => {
    // Codes are made on the development server; both share the database and the secret.
    const workshop = await facilitator.createWorkshop();
    const code = await facilitator.createCode(workshop.id, { kind: "room" });
    const guest = production.browser();
    const res = await guest.post("/api/join", { code: code.code, displayName: "Pat" });
    expect(res.statusCode).toBe(201);
    expect(res.headers["set-cookie"]).toMatch(
      /^__Host-gt_sid=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(res.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    expect((await guest.get("/api/me")).json().principal).toMatchObject({ kind: "guest", displayName: "Pat" });

    const logout = await guest.post("/api/auth/logout");
    expect(logout.statusCode).toBe(204);
    expect(logout.headers["set-cookie"]).toMatch(
      /^__Host-gt_sid=; Max-Age=0; Path=\/; .*HttpOnly; Secure; SameSite=Lax/,
    );
    expect((await guest.get("/api/me")).json().principal).toBeNull();
  });

  it("checks requests against the production origin and has no development sign-in", async () => {
    const devOrigin = await production.browser(ORIGIN).post("/api/join", { code: "ABCD-2345", displayName: "x" });
    expect(errorCode(devOrigin)).toBe("origin_not_allowed");
    const dev = await production.browser().post("/api/auth/dev", { email: "fac@example.com" });
    expect(dev.statusCode).toBe(404);
    expect((await production.browser().get("/api/me")).json()).toEqual({ principal: null, authMode: "oidc" });
  });
});

describe("rate limits", () => {
  it("cover the API, not the app shell or health probes", async () => {
    const dist = mkdtempSync(join(tmpdir(), "gt-web-"));
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>Ground Truth live</title>");
    const limited = await startServer(db, {
      config: testConfig({ WEB_DIST: dist }),
      overrides: { rateLimits: { address: { max: 3, timeWindow: 60_000 } }, rateLimitClock: () => 0 },
    });
    try {
      const browser = limited.browser();
      for (let i = 0; i < 3; i++) expect((await browser.get("/api/time")).statusCode).toBe(200);
      const blocked = await browser.get("/api/me");
      expect(blocked.statusCode).toBe(429);
      expect(errorCode(blocked)).toBe("rate_limited");
      expect(blocked.headers["retry-after"]).toBeDefined();
      for (let i = 0; i < 5; i++) {
        expect((await browser.get("/")).statusCode).toBe(200);
        expect((await browser.get("/workshops/ws_1")).statusCode).toBe(200);
        expect((await browser.get("/healthz")).statusCode).toBe(200);
        expect((await browser.get("/readyz")).statusCode).toBe(200);
      }
    } finally {
      await limited.close();
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it("allow twenty sign-in requests a minute", async () => {
    const limited = await startServer(db, { overrides: { rateLimits: DEFAULT_RATE_LIMITS, rateLimitClock: () => 0 } });
    try {
      for (let i = 0; i < 20; i++) {
        expect((await limited.browser().post("/api/auth/dev", { email: `user${i}@example.com` })).statusCode).toBe(200);
      }
      expect((await limited.browser().post("/api/auth/dev", { email: "late@example.com" })).statusCode).toBe(429);
      expect((await limited.browser().get("/api/me")).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
});

describe("API paths spelled another way", () => {
  // The router decodes percent-escapes and accepts absolute-form request targets, so each of these reaches an API
  // route. inject() rewrites absolute-form targets, so these requests go over a real socket.
  let spelled: TestServer;
  let port: number;
  let cookie: string;

  beforeAll(async () => {
    spelled = await startServer(db, { overrides: { rateLimits: { join: { max: 2, timeWindow: 60_000 } } } });
    await spelled.app.listen({ port: 0, host: "127.0.0.1" });
    port = (spelled.app.server.address() as AddressInfo).port;
    // The facilitator's session, which this server accepts too: both share the database and the secret.
    cookie = [...facilitator.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  });

  afterAll(async () => {
    await spelled.close();
  });

  interface RawResponse {
    status: number;
    headers: IncomingHttpHeaders;
    body: string;
  }

  /** Sends the request target exactly as given. */
  const send = (method: string, target: string, headers: Record<string, string>, body = "") =>
    new Promise<RawResponse>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method,
          path: target,
          agent: false,
          headers: { host: "gt.test", ...headers, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  const workshopCount = async () =>
    (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM workshops")).rows[0]!.n;

  it("get the cross-site checks and stay out of caches", async () => {
    const before = await workshopCount();
    for (const target of ["/%61pi/workshops", `${ORIGIN}/api/workshops`, `${ORIGIN}/%61pi/workshops`]) {
      const res = await send("POST", target, { cookie, "content-type": "application/json" }, "{}");
      expect(res.status, target).toBe(403);
      expect(JSON.parse(res.body).error.code, target).toBe("origin_not_allowed");
      expect(res.headers["cache-control"], target).toBe("no-store");
    }
    expect(await workshopCount()).toBe(before);

    // A bodyless request, the kind a cross-site form or fetch could send.
    const logout = await send("POST", "/%61pi/auth/logout", { cookie });
    expect(logout.status).toBe(403);
    expect((await facilitator.get("/api/me")).json().principal).toMatchObject({ email: "fac@example.com" });

    const read = await send("GET", "/%61pi/me", { cookie });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body).principal).toMatchObject({ email: "fac@example.com" });
    expect(read.headers["cache-control"]).toBe("no-store");
  });

  it("count against the rate limits", async () => {
    const preview = (target: string) =>
      send(
        "POST",
        target,
        { origin: ORIGIN, "content-type": "application/json" },
        JSON.stringify({ code: "ABCD-2345" }),
      );
    for (let i = 0; i < 2; i++) expect((await preview("/api/join/preview")).status).toBe(404);
    for (const target of ["/api/join/preview", "/%61pi/join/preview", `${ORIGIN}/api/join/preview`]) {
      const res = await preview(target);
      expect(res.status, target).toBe(429);
      expect(JSON.parse(res.body).error.code, target).toBe("rate_limited");
    }
  });
});

describe("behind the platform's ingress (TRUST_PROXY=true)", () => {
  it("counts rate limits against the address the ingress saw, whatever the client adds", async () => {
    const proxied = await startServer(db, {
      config: testConfig({ TRUST_PROXY: "true" }),
      overrides: { rateLimits: { join: { max: 2, timeWindow: 60_000 } } },
    });
    try {
      // The ingress connects from 10.0.0.5 and appends the address it saw; entries to its left came from the client.
      const preview = (forwardedFor: string) =>
        proxied.app.inject({
          method: "POST",
          url: "/api/join/preview",
          remoteAddress: "10.0.0.5",
          headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": forwardedFor },
          payload: JSON.stringify({ code: "ABCD-2345" }),
        });
      for (let i = 1; i <= 2; i++) expect((await preview(`203.0.113.${i}, 198.51.100.7`)).statusCode).toBe(404);
      const blocked = await preview("203.0.113.3, 198.51.100.7");
      expect(blocked.statusCode).toBe(429);
      expect(errorCode(blocked)).toBe("rate_limited");
      // Someone else behind the same ingress has their own budget.
      expect((await preview("198.51.100.8")).statusCode).toBe(404);
    } finally {
      await proxied.close();
    }
  });
});

describe("the web app", () => {
  let web: TestServer;
  let dist: string;
  /** The shell, long enough that a compressed copy is smaller. */
  const SHELL = `<!doctype html><title>Ground Truth live</title>${'<link rel="modulepreload" href="/assets/x.js">'.repeat(20)}`;
  const CARDS = `export const cards = [${'{ code: "D7", lens: "data", title: "Sensitive data" }, '.repeat(400)}];`;

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), "gt-web-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "index.html"), SHELL);
    writeFileSync(join(dist, "assets", "app-3f9a1c.js"), "console.log('app');");
    writeFileSync(join(dist, "assets", "cards-7d2e90.js"), CARDS);
    writeFileSync(join(dist, "assets", "font-51ab33.woff2"), Buffer.alloc(4_000, 0x61));
    writeFileSync(join(dist, "sw.js"), "self.addEventListener('fetch', () => {});");
    writeFileSync(join(dist, "manifest.webmanifest"), "{}");
    writeFileSync(join(dist, ".env"), "SECRET=1");
    // As the build leaves it: compressed copies beside the files worth compressing.
    compressWebBuild(dist);
    web = await startServer(db, { config: testConfig({ WEB_DIST: dist }) });
  });

  afterAll(async () => {
    await web.close();
    rmSync(dist, { recursive: true, force: true });
  });

  const get = (url: string, method: "GET" | "HEAD" = "GET") => web.app.inject({ method, url });

  it("caches hashed assets for a year and revalidates everything else", async () => {
    const asset = await get("/assets/app-3f9a1c.js");
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(asset.headers["content-type"]).toMatch(/javascript/);
    for (const url of ["/", "/index.html", "/sw.js", "/manifest.webmanifest"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["cache-control"], url).toBe("no-cache");
    }
    const shell = await get("/");
    expect(shell.body).toContain("Ground Truth live");
    expect(shell.headers["content-security-policy"]).toBe(CSP);
    expect(shell.headers["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
  });

  it("sends the compressed copy a browser accepts, for files and for the app shell, and says the answer varies", async () => {
    const accepting = (url: string, accept?: string) =>
      web.app.inject({ method: "GET", url, headers: accept === undefined ? {} : { "accept-encoding": accept } });
    const files: Array<[url: string, body: string, type: RegExp, cache: string]> = [
      ["/assets/cards-7d2e90.js", CARDS, /javascript/, "public, max-age=31536000, immutable"],
      ["/", SHELL, /^text\/html/, "no-cache"],
      ["/index.html", SHELL, /^text\/html/, "no-cache"],
      // A client route: the shell again, by another way through the server.
      ["/workshops/ws_abc/tables/t_1", SHELL, /^text\/html/, "no-cache"],
    ];
    for (const [url, body, type, cache] of files) {
      // What Chrome, Firefox, and Safari send.
      const brotli = await accepting(url, "gzip, deflate, br, zstd");
      expect([url, brotli.statusCode, brotli.headers["content-encoding"]]).toEqual([url, 200, "br"]);
      expect(brotli.rawPayload.length, url).toBeLessThan(body.length / 2);
      expect(brotliDecompressSync(brotli.rawPayload).toString(), url).toBe(body);
      const gzip = await accepting(url, "gzip, deflate");
      expect([url, gzip.headers["content-encoding"]]).toEqual([url, "gzip"]);
      expect(gzip.rawPayload.length, url).toBeLessThan(body.length / 2);
      expect(gunzipSync(gzip.rawPayload).toString(), url).toBe(body);
      const plain = await accepting(url);
      expect([url, plain.headers["content-encoding"], plain.body]).toEqual([url, undefined, body]);
      // Each answer keeps the file's own type and caching, and tells caches that it depends on what was accepted.
      for (const res of [brotli, gzip, plain]) {
        expect(res.headers["content-type"], url).toMatch(type);
        expect(res.headers["cache-control"], url).toBe(cache);
        expect(String(res.headers.vary).toLowerCase(), url).toContain("accept-encoding");
      }
    }
    // A file with no smaller copy, and one that is compressed already, go out as they are.
    for (const url of ["/assets/app-3f9a1c.js", "/assets/font-51ab33.woff2", "/manifest.webmanifest"]) {
      const res = await accepting(url, "gzip, deflate, br, zstd");
      expect([url, res.statusCode, res.headers["content-encoding"]]).toEqual([url, 200, undefined]);
    }
  });

  it("serves the app shell for client routes and 404s for everything else", async () => {
    for (const url of ["/join", "/workshops/ws_abc/tables/t_1", "/signed-out?error=signin_failed"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^text\/html/);
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.body).toContain("Ground Truth live");
    }
    expect((await get("/join", "HEAD")).statusCode).toBe(200);

    for (const url of ["/assets/missing-123.js", "/favicon.ico", "/%2e%2e/package.json", "/api/unknown", "/collab"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: { code: "not_found", message: "There is nothing at this address." } });
    }
    // Dotfiles in the build are never served; the path reads as a client route.
    const dotfile = await get("/.env");
    expect(dotfile.body).not.toContain("SECRET");
    expect(dotfile.body).toContain("Ground Truth live");

    const post = await web.app.inject({ method: "POST", url: "/join", headers: { origin: ORIGIN } });
    expect(post.statusCode).toBe(404);
  });
});
