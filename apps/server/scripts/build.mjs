// Bundles the server into dist/server.js for production (`npm run build -w @gt/server`).
// Workspace packages (@gt/*) ship as TypeScript source, so they are compiled into the bundle. Every other package
// stays external and is loaded from node_modules at runtime, as installed by `npm ci --omit=dev`.
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = resolve(root, "dist");

/** Marks every bare import external except the workspace packages. */
const externalPackages = {
  name: "external-packages",
  setup(builder) {
    builder.onResolve({ filter: /^[^./]/ }, (args) =>
      args.path.startsWith("@gt/") ? undefined : { path: args.path, external: true },
    );
  },
};

rmSync(outdir, { recursive: true, force: true });

await build({
  entryPoints: [resolve(root, "src/main.ts")],
  outfile: resolve(outdir, "server.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  plugins: [externalPackages],
  logLevel: "info",
});
