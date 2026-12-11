import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/pool.ts";
import { resetDatabase, startServer, testConfig, testPool, type TestServer } from "./helpers.ts";

let db: Db;
let server: TestServer;
const lines: string[] = [];

beforeAll(async () => {
  db = testPool();
  await resetDatabase(db);
  server = await startServer(db, {
    config: testConfig({ LOG_LEVEL: "debug" }),
    overrides: { logStream: { write: (line) => void lines.push(line) } },
  });
});

afterAll(async () => {
  await server.close();
  await db.end();
});

describe("logs", () => {
  it("never contain cookies, tokens, codes, query strings, or names people typed", async () => {
    const facilitator = server.browser();
    await facilitator.signIn("fac@example.com", "Fiona Uniquefac");
    const staffToken = facilitator.cookies.get("gt_sid")!;
    const workshop = await facilitator.createWorkshop({ client: "Clientname Confidential" });
    const code = await facilitator.createCode(workshop.id, { kind: "room", label: "Labeltext Private" });
    const guest = server.browser();
    await guest.post("/api/join/preview", { code: code.code });
    await guest.join(code.code, "Zelda Uniquename");
    const guestToken = guest.cookies.get("gt_sid")!;
    await guest.patch("/api/me", { displayName: "Zelda Renamed" });
    const realtime = (await guest.get(`/api/workshops/${workshop.id}/realtime-token`)).json().token as string;
    await guest.get("/api/me?returnTo=/querysecret&code=QUERYCODE");
    // A refused request: its body must not reach the logs either.
    await server.browser().post("/api/join", { code: code.code, displayName: "Zelda", extra: "Bodysecret" });
    await facilitator.get("/healthz");

    const text = lines.join("");
    for (const secret of [
      staffToken,
      guestToken,
      realtime,
      code.code,
      code.code.replace("-", ""),
      "Fiona",
      "Zelda",
      "Clientname",
      "Labeltext",
      "querysecret",
      "QUERYCODE",
      "Bodysecret",
    ]) {
      expect(text, secret).not.toContain(secret);
    }

    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const requests = entries.filter((e) => e.msg === "incoming request").map((e) => e.req as { url: string });
    expect(requests.map((r) => r.url)).toContain("/api/me");
    expect(requests.some((r) => r.url === "/healthz")).toBe(false);
    const completed = entries.filter((e) => e.msg === "request completed").map((e) => e.res as { statusCode: number });
    expect(completed.map((r) => r.statusCode)).toContain(400);
  });
});
