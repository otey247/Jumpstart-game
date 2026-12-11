#!/usr/bin/env node
// Runs the server (tsx watch, :8080) and the Vite dev server (:5173) together, with prefixed output.
// Vite proxies /api and /collab to the server, so open http://localhost:5173.
import { spawn } from "node:child_process";

const procs = [
  { name: "server", args: ["run", "dev", "-w", "@gt/server"] },
  { name: "web   ", args: ["run", "dev", "-w", "@gt/web"] },
].map(({ name, args }) => {
  const child = spawn("npm", args, { stdio: ["inherit", "pipe", "pipe"], env: process.env });
  const prefix = (stream, out) =>
    stream.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line) out.write(`[${name}] ${line}\n`);
    });
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  child.on("exit", (code) => {
    console.log(`[${name}] exited with ${code}`);
    shutdown(code ?? 1);
  });
  return child;
});

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
