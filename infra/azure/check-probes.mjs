// Checks the compiled template's container probes (docs/operations.md, "What runs where"):
//
//   node infra/azure/check-probes.mjs main.json
//
// The app runs as one replica, so a probe that asks the database turns a database outage into an app outage: a
// failing readiness probe takes the only replica out of the ingress, and a failing liveness or startup probe restarts
// it. /readyz asks the database, so no probe may use it. Readiness uses /servingz, which answers without the database
// and turns 503 when the server is told to stop.

import { readFileSync } from "node:fs";

/** Endpoints that query the database. */
const DATABASE_CHECKS = new Set(["/readyz"]);
const READINESS_PATH = "/servingz";

/** Every `probes` array in the template, with the name of the container that holds it. */
function* probeSets(node, container = "") {
  if (Array.isArray(node)) {
    for (const item of node) yield* probeSets(item, container);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const name = typeof node.name === "string" ? node.name : container;
  if (Array.isArray(node.probes)) yield { container: name, probes: node.probes };
  for (const [key, value] of Object.entries(node)) if (key !== "probes") yield* probeSets(value, name);
}

export function checkProbes(template) {
  const problems = [];
  let sets = 0;
  for (const { container, probes } of probeSets(template)) {
    sets += 1;
    const readiness = probes.filter((probe) => probe?.type === "Readiness");
    if (readiness.length !== 1) problems.push(`${container}: expected one Readiness probe, found ${readiness.length}`);
    for (const probe of probes) {
      const path = probe?.httpGet?.path;
      if (typeof path !== "string") {
        problems.push(`${container}: the ${probe?.type} probe has no HTTP path`);
      } else if (DATABASE_CHECKS.has(path)) {
        problems.push(`${container}: the ${probe.type} probe uses ${path}, which asks the database`);
      } else if (probe.type === "Readiness" && path !== READINESS_PATH) {
        problems.push(`${container}: the Readiness probe uses ${path}, not ${READINESS_PATH}`);
      }
    }
  }
  if (sets === 0) problems.push("no container probes found in the template");
  return problems;
}

if (import.meta.url === new URL(process.argv[1] ?? "", "file:").href) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node infra/azure/check-probes.mjs <compiled template>");
    process.exit(2);
  }
  const problems = checkProbes(JSON.parse(readFileSync(file, "utf8")));
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length > 0) process.exit(1);
  process.stdout.write("Container probes: none asks the database.\n");
}
