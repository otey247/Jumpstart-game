// Bundles the server for the load runs with the settings of apps/server/scripts/build.mjs, into
// apps/server/.tmp/server.js. That file is git-ignored and sits one level below apps/server, as dist/ does, so the
// bundle finds the migrations. The production build itself (dist/) is never touched. The bundle starts with a comment
// that turns the lint off, because `eslint apps/server` would otherwise lint the generated code.
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER_BUNDLE = resolve(REPO_ROOT, "apps/server/.tmp/server.js");

/** Marks every bare import external except the workspace packages, as the production build does. */
const externalPackages: Plugin = {
  name: "external-packages",
  setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, (args) =>
      args.path.startsWith("@gt/") ? undefined : { path: args.path, external: true },
    );
  },
};

export async function buildServer(): Promise<string> {
  mkdirSync(dirname(SERVER_BUNDLE), { recursive: true });
  await build({
    entryPoints: [resolve(REPO_ROOT, "apps/server/src/main.ts")],
    outfile: SERVER_BUNDLE,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    banner: { js: "/* eslint-disable */" },
    plugins: [externalPackages],
    logLevel: "warning",
  });
  return SERVER_BUNDLE;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildServer();
  console.warn(`Built ${SERVER_BUNDLE}`);
}
