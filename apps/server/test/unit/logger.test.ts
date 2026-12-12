import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig, type Env } from "../../src/config.ts";
import { findPrettyPrinter, loggedPath, loggerOptions, type LogOutput } from "../../src/logger.ts";

const config = (env: Env = {}) =>
  loadConfig({
    NODE_ENV: "development",
    APP_ORIGIN: "http://localhost:5173",
    DATABASE_URL: "postgres://gt:gt@localhost:5432/gt_dev",
    APP_SECRET: Buffer.alloc(32, 1).toString("base64"),
    AUTH_MODE: "dev",
    ...env,
  });

const terminal = (prettyPrinter: string | null): LogOutput => ({
  terminal: true,
  findPrettyPrinter: () => prettyPrinter,
});

describe("loggerOptions", () => {
  it("prints readable lines in development on a terminal, with the pino-pretty it found", () => {
    const options = loggerOptions(config(), undefined, terminal("/app/node_modules/pino-pretty/index.js"));
    expect(options.transport).toMatchObject({ target: "/app/node_modules/pino-pretty/index.js" });
  });

  it("logs JSON in development on a terminal when pino-pretty is not installed, and the server still starts", async () => {
    const options = loggerOptions(config(), undefined, terminal(null));
    expect(options.transport).toBeUndefined();
    const app = fastify({ logger: options });
    await app.ready();
    await app.close();
  });

  it("logs JSON when stdout is not a terminal, and always in production", () => {
    const found = "/app/node_modules/pino-pretty/index.js";
    expect(loggerOptions(config(), undefined, { terminal: false, findPrettyPrinter: () => found }).transport).toBe(
      undefined,
    );
    const production = config({
      NODE_ENV: "production",
      APP_ORIGIN: "https://groundtruth.example.com",
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://login.example.com/tenant/v2.0",
      OIDC_CLIENT_ID: "client",
      OIDC_CLIENT_SECRET: "secret",
      OIDC_ALLOWED_EMAIL_DOMAINS: "example.com",
    });
    expect(loggerOptions(production, undefined, terminal(found)).transport).toBeUndefined();
  });
});

describe("findPrettyPrinter", () => {
  it("returns pino-pretty's path where it is installed, and null where it is not", () => {
    expect(findPrettyPrinter()).toMatch(/[/\\]pino-pretty[/\\]/);
    expect(
      findPrettyPrinter(() => {
        throw new Error("Cannot find module 'pino-pretty'");
      }),
    ).toBeNull();
  });
});

describe("loggedPath", () => {
  const request = (url: string, pattern?: string, params: unknown = {}) => ({
    method: "GET",
    url,
    ip: "192.0.2.1",
    routeOptions: pattern === undefined ? {} : { url: pattern },
    params,
  });

  it("is the path asked for, without its query string", () => {
    expect(loggedPath(request("/api/me?returnTo=/somewhere&code=abc", "/api/me"))).toBe("/api/me");
    expect(
      loggedPath(
        request("/api/workshops/ws_1/tables/t_2?x=1", "/api/workshops/:wid/tables/:tid", { wid: "ws_1", tid: "t_2" }),
      ),
    ).toBe("/api/workshops/ws_1/tables/t_2");
    // No route matched: there is no pattern to go by.
    expect(loggedPath(request("/assets/missing.js?v=2"))).toBe("/assets/missing.js");
    expect(loggedPath({ method: "GET", url: "/nowhere", ip: "192.0.2.1" })).toBe("/nowhere");
  });

  it("names a parameter that holds an email and leaves its value out, however the address was spelled", () => {
    const pattern = "/api/workshops/:wid/members/:email";
    for (const email of ["jane.doe%40client.example", "jane.doe@client.example", "JANE.DOE%40CLIENT.EXAMPLE"]) {
      const params = { wid: "ws_1", email: decodeURIComponent(email) };
      expect(loggedPath(request(`/api/workshops/ws_1/members/${email}?x=1`, pattern, params))).toBe(
        "/api/workshops/ws_1/members/:email",
      );
    }
    // The other parameters are written as an address holds them, whatever they hold.
    const odd = { wid: "a/b c", email: "x@y.example" };
    expect(loggedPath(request("/api/workshops/a%2Fb%20c/members/x%40y.example", pattern, odd))).toBe(
      "/api/workshops/a%2Fb%20c/members/:email",
    );
    expect(
      loggedPath(
        request("/api/workshops/__proto__/members/x%40y.example", pattern, { wid: "__proto__", email: "x@y.example" }),
      ),
    ).toBe("/api/workshops/__proto__/members/:email");
  });
});
