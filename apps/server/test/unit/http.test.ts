import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createNoopBridge, emptyPresence, guardBridge, countConnection } from "../../src/realtime/bridge.ts";
import { loadDotEnv } from "../../src/env.ts";
import { HttpError } from "../../src/http/errors.ts";
import { isApiPath, pathOf } from "../../src/http/security.ts";
import { parseBody } from "../../src/http/validate.ts";
import { cleanName, emailDomain, normalizeEmail } from "../../src/text.ts";
import { purgeAfterFor, startOfDay, todayUtc } from "../../src/workshops/queries.ts";

function errorOf(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error("Expected an HttpError");
}

describe("parseBody", () => {
  const Schema = z.strictObject({
    name: z.string({ error: "Enter a name." }),
    count: z.number().int().optional(),
  });

  it("returns the parsed body", () => {
    expect(parseBody(Schema, { name: "Pat", count: 2 })).toEqual({ name: "Pat", count: 2 });
    expect(parseBody(z.strictObject({ a: z.string().optional() }), undefined)).toEqual({});
  });

  it("explains the first problem in a sentence", () => {
    expect(errorOf(() => parseBody(Schema, {}))).toMatchObject({
      statusCode: 400,
      code: "invalid_request",
      message: "Enter a name.",
      field: "name",
    });
    expect(errorOf(() => parseBody(Schema, { name: "x", count: 1.5 })).message).toBe(
      "Check the count value and try again.",
    );
    expect(errorOf(() => parseBody(Schema, { name: "x", extra: 1 })).message).toBe(
      "The request has a field that is not accepted: extra.",
    );
    expect(errorOf(() => parseBody(Schema, [1, 2])).message).toBe("Send the request body as a JSON object.");
  });
});

describe("text", () => {
  it("cleans one-line names", () => {
    expect(cleanName("  Table\n one\t ")).toBe("Table one");
    expect(cleanName("a\u0000b c\u007fd")).toBe("a b c d");
    expect(cleanName("x".repeat(200))).toHaveLength(120);
    expect(cleanName("abc   ", 3)).toBe("abc");
  });

  it("normalizes emails", () => {
    expect(normalizeEmail(" Pat@Example.COM ")).toBe("pat@example.com");
    expect(emailDomain("pat@Mail.Example.com")).toBe("mail.example.com");
  });
});

describe("paths", () => {
  it("tells API paths from app paths", () => {
    expect(pathOf("/api/me?x=1")).toBe("/api/me");
    expect(pathOf("/join#code=ABCD-2345")).toBe("/join");
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/api/workshops")).toBe(true);
    expect(isApiPath("/api?x")).toBe(true);
    expect(isApiPath("/apis")).toBe(false);
    expect(isApiPath("/w/ws_1/api")).toBe(false);
  });
});

describe("workshop dates", () => {
  it("counts retention from midnight UTC of the workshop date", () => {
    expect(startOfDay("2026-03-01").toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(purgeAfterFor("2026-03-01", 90).toISOString()).toBe("2026-05-30T00:00:00.000Z");
    expect(todayUtc(new Date("2026-03-01T23:59:59Z"))).toBe("2026-03-01");
  });
});

describe("realtime bridge seam", () => {
  it("does nothing by default and reports nobody connected", async () => {
    const bridge = createNoopBridge();
    await expect(bridge.onWorkshopDeleted("ws_1")).resolves.toBeUndefined();
    await expect(bridge.presence("ws_1")).resolves.toEqual({
      total: 0,
      byRole: { facilitator: 0, scribe: 0, participant: 0 },
      byTable: {},
    });
  });

  it("counts sessions by role and by each table they are attached to", () => {
    const snapshot = emptyPresence();
    countConnection(snapshot, "scribe", ["t_1", "t_2", "t_1"]);
    countConnection(snapshot, "participant", ["t_1"]);
    countConnection(snapshot, "participant", ["__proto__"]);
    countConnection(snapshot, "facilitator", []);
    expect(snapshot).toEqual({
      total: 4,
      byRole: { facilitator: 1, scribe: 1, participant: 2 },
      byTable: {
        t_1: { facilitator: 0, scribe: 1, participant: 1 },
        t_2: { facilitator: 0, scribe: 1, participant: 0 },
        ["__proto__"]: { facilitator: 0, scribe: 0, participant: 1 },
      },
    });
    expect(Object.getPrototypeOf(snapshot.byTable)).toBeNull();
    expect(Object.keys(snapshot.byTable)).toEqual(["t_1", "t_2", "__proto__"]);
  });

  it("logs a failing hook instead of failing the request, and skips empty session lists", async () => {
    const errors: string[] = [];
    let calls = 0;
    const failing = {
      ...createNoopBridge(),
      onTablesChanged: async () => {
        throw new Error("realtime down");
      },
      onSessionsEnded: async () => {
        calls += 1;
      },
    };
    const guarded = guardBridge(failing, { error: (_obj, msg) => errors.push(msg) });
    await expect(guarded.onTablesChanged("ws_1")).resolves.toBeUndefined();
    expect(errors).toEqual(["Realtime hook failed"]);
    await guarded.onSessionsEnded([]);
    expect(calls).toBe(0);
    await guarded.onSessionsEnded(["h1"]);
    expect(calls).toBe(1);
  });
});

describe("loadDotEnv", () => {
  it("loads the nearest .env without overriding variables already set", () => {
    const root = mkdtempSync(join(tmpdir(), "gt-env-"));
    const nested = join(root, "apps", "server");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, ".env"), "GT_TEST_DOTENV_A=from-file\nGT_TEST_DOTENV_B=from-file\n");
    process.env.GT_TEST_DOTENV_B = "already-set";
    try {
      expect(loadDotEnv({ NODE_ENV: "test" }, nested)).toBe(join(root, ".env"));
      expect(process.env.GT_TEST_DOTENV_A).toBe("from-file");
      expect(process.env.GT_TEST_DOTENV_B).toBe("already-set");
      expect(loadDotEnv({ NODE_ENV: "production" }, nested)).toBeNull();
    } finally {
      delete process.env.GT_TEST_DOTENV_A;
      delete process.env.GT_TEST_DOTENV_B;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
