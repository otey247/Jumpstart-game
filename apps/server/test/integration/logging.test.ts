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

  it("never contain a member's email, which some requests carry in their address", async () => {
    const facilitator = server.browser();
    await facilitator.signIn("lead@example.com");
    const workshop = await facilitator.createWorkshop({ client: "Harbor Foods" });
    const email = "jane.pending-member@client-company.example";
    const member = `/api/workshops/${workshop.id}/members/${encodeURIComponent(email)}`;
    const from = lines.length;
    const scribe = { role: "scribe", tableIds: [workshop.tables[0]!.id] };
    const added = await facilitator.post(`/api/workshops/${workshop.id}/members`, { email, ...scribe });
    expect(added.statusCode).toBe(201);
    expect((await facilitator.patch(member, { role: "facilitator" })).statusCode).toBe(200);
    // A request refused before its route runs is logged like any other.
    const refused = await facilitator.delete(member, { "content-type": "text/plain" });
    expect([refused.statusCode, refused.json().error.code]).toEqual([403, "json_required"]);
    // The address as some clients write it, with the @ as it is.
    expect((await facilitator.patch(member.replace("%40", "@"), scribe)).statusCode).toBe(200);
    expect((await facilitator.delete(member)).statusCode).toBe(204);

    const written = lines.slice(from);
    const text = written.join("");
    for (const part of [email, encodeURIComponent(email), "jane.pending-member", "client-company"]) {
      expect(text, part).not.toContain(part);
    }
    // The line still says which workshop, and which kind of request it was.
    const requests = written
      .map((line) => JSON.parse(line) as { msg?: string; req?: { method: string; url: string } })
      .filter((e) => e.msg === "incoming request")
      .map((e) => `${e.req!.method} ${e.req!.url}`);
    expect(requests).toEqual([
      `POST /api/workshops/${workshop.id}/members`,
      `PATCH /api/workshops/${workshop.id}/members/:email`,
      `DELETE /api/workshops/${workshop.id}/members/:email`,
      `PATCH /api/workshops/${workshop.id}/members/:email`,
      `DELETE /api/workshops/${workshop.id}/members/:email`,
    ]);
  });

  it("leave out the probes, which ask every few seconds", async () => {
    const from = lines.length;
    for (const probe of ["/healthz", "/readyz", "/servingz"])
      expect((await server.app.inject(probe)).statusCode).toBe(200);
    expect((await server.app.inject("/api/time")).statusCode).toBe(200);
    const requests = lines
      .slice(from)
      .map((line) => JSON.parse(line) as { msg?: string; req?: { url: string } })
      .filter((e) => e.msg === "incoming request")
      .map((e) => e.req!.url);
    expect(requests).toEqual(["/api/time"]);
  });
});
