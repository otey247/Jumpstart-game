// A smoke test of the production bundle: it starts, reports itself live and ready, refuses a realtime connection from
// another origin and accepts one from its own, and stops cleanly on SIGTERM.
//
//   node --import tsx load/smoke.ts [--no-build] [--port 18392] [--database postgres://...]
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { buildServer } from "./build-server.ts";
import { resetDatabase, ServerProcess } from "./server.ts";

/** Opens a realtime socket with an Origin header and reports how the server answered the upgrade. */
function upgrade(url: string, origin: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { origin });
    ws.once("open", () => {
      ws.close();
      resolve("open");
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(String(res.statusCode));
      ws.terminate();
    });
    ws.once("error", (err) => resolve(`error: ${err.message}`));
  });
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "18392" },
      database: { type: "string", default: process.env.LOAD_DATABASE_URL ?? "postgres://gt:gt@localhost:5432/gt_load" },
      scratch: { type: "string", default: join(tmpdir(), "gt-smoke") },
      "no-build": { type: "boolean", default: false },
    },
  });
  if (!values["no-build"]) await buildServer();
  await resetDatabase(values.database);
  const server = new ServerProcess({
    port: Number(values.port),
    databaseUrl: values.database,
    cwd: values.scratch,
    secret: randomBytes(32).toString("base64"),
  });
  const results: Array<[string, boolean, string]> = [];
  const check = (name: string, pass: boolean, detail: string) => results.push([name, pass, detail]);
  try {
    const started = Date.now();
    await server.start();
    check("starts and migrates an empty database", true, `ready in ${Date.now() - started} ms`);
    const health = await fetch(`${server.base}/healthz`);
    check("/healthz answers 200", health.status === 200, `answered ${health.status}`);
    const ready = await fetch(`${server.base}/readyz`);
    const body = (await ready.json()) as { checks?: unknown };
    check("/readyz answers 200", ready.status === 200, `answered ${ready.status} ${JSON.stringify(body.checks)}`);
    const collab = `${server.base.replace(/^http/, "ws")}/collab`;
    const foreign = await upgrade(collab, "https://elsewhere.example");
    check("/collab refuses another origin", foreign === "403", `upgrade answered ${foreign}`);
    const own = await upgrade(collab, server.origin);
    check("/collab accepts the app's origin", own === "open", `upgrade answered ${own}`);
    const stopped = await server.stop("SIGTERM");
    check(
      "SIGTERM stops it cleanly",
      stopped.code === 0 && stopped.ms < 25_000,
      `exit ${stopped.code} in ${stopped.ms} ms`,
    );
  } finally {
    if (server.running) await server.stop("SIGKILL");
  }
  const warnings = Object.entries(server.log.warnings).filter(([msg]) => !msg.includes("No web app build found"));
  check("logs no warning or error", warnings.length === 0, warnings.map(([m, n]) => `${m} ${n}`).join("; ") || "none");
  for (const [name, pass, detail] of results) process.stdout.write(`${pass ? "pass" : "FAIL"}  ${name}: ${detail}\n`);
  return results.every(([, pass]) => pass);
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
