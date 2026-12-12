import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithOxc, type Plugin } from "vite";
import { gtAssets } from "./vite-plugin-gt-assets.ts";
import { gtBudget } from "./vite-plugin-gt-budget.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const contentDir = path.resolve(here, "../../packages/content");

// The policy the server sends (docs/architecture.md), so development and the end-to-end tests run under the same
// rules: no inline script, no inline event handlers, nothing from another origin.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

/** The web app manifest the build adds at /manifest.webmanifest. */
const WEB_MANIFEST = {
  name: "Ground Truth",
  short_name: "Ground Truth",
  lang: "en-US",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#f5f5f7",
  theme_color: "#121a38",
  // Made from icons/ground-truth.svg by scripts/build-icons.mjs; served from public/icons.
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

interface ManifestChunk {
  file: string;
  css?: string[];
  assets?: string[];
}

/**
 * Builds src/sw.ts into /sw.js with the files the service worker keeps: the app shell ("/"), every file in Vite's
 * build manifest (each page's chunk and the chunks they share, so any page opens offline after one visit), the
 * fonts and brand files, and the icons. Its version is a hash of those files and index.html, so any change makes a
 * new service worker. Also adds the web app manifest and links it from index.html.
 */
function gtServiceWorker(): Plugin {
  let outDir = "";
  let publicDir = "";
  return {
    name: "gt-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      publicDir = config.publicDir;
    },
    transformIndexHtml() {
      return [{ tag: "link", attrs: { rel: "manifest", href: "/manifest.webmanifest" }, injectTo: "head" }];
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "manifest.webmanifest",
        source: `${JSON.stringify(WEB_MANIFEST, null, 2)}\n`,
      });
    },
    async writeBundle(_options, bundle) {
      const manifestFile = path.join(outDir, ".vite", "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Record<string, ManifestChunk>;
      const files = new Set<string>();
      for (const chunk of Object.values(manifest)) {
        files.add(chunk.file);
        for (const f of chunk.css ?? []) files.add(f);
        for (const f of chunk.assets ?? []) files.add(f);
      }
      for (const name of Object.keys(bundle)) {
        if (/^(?:fonts|brand)\/[A-Za-z0-9._-]+\.(?:woff2|png|svg)$/.test(name)) files.add(name);
      }
      const icons = publicDir ? path.join(publicDir, "icons") : "";
      if (icons && fs.existsSync(icons)) {
        for (const name of fs.readdirSync(icons)) {
          if (/^[A-Za-z0-9._-]+\.(?:png|svg)$/.test(name)) files.add(`icons/${name}`);
        }
      }
      const precache = ["/", "/manifest.webmanifest", ...[...files].sort().map((f) => `/${f}`)];
      const version = createHash("sha256")
        .update(precache.join("\n"))
        .update(fs.readFileSync(path.join(outDir, "index.html")))
        .digest("hex")
        .slice(0, 16);
      const source = fs.readFileSync(path.join(here, "src", "sw.ts"), "utf8");
      const { code } = await transformWithOxc(source, "sw.ts", { lang: "ts", target: "es2022" });
      const body = code
        .replace(/^\s*export\s*\{\s*\};?\s*$/m, "")
        .replaceAll("__GT_PRECACHE__", JSON.stringify(precache))
        .replaceAll("__GT_VERSION__", JSON.stringify(version));
      // A classic worker script: no modules.
      if (/^\s*(?:import|export)\b/m.test(body))
        throw new Error("gt-service-worker: src/sw.ts must not import or export");
      fs.writeFileSync(path.join(outDir, "sw.js"), `(() => {\n${body}\n})();\n`);
    },
  };
}

export default defineConfig({
  root: here,
  publicDir: "public",
  plugins: [gtAssets(contentDir), gtServiceWorker(), gtBudget()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "assets",
    manifest: true,
    target: "es2022",
    sourcemap: false,
    rolldownOptions: {
      treeshake: {
        // The game content and the model only declare values (nothing registers itself or changes a global), so a
        // page that uses none of a module's exports skips it. Without this, every page would load all of both, and
        // the realtime libraries the model imports, before showing anything. CSS keeps its side effects.
        moduleSideEffects: [
          {
            test: /[\\/]packages[\\/](?:model|content)[\\/](?:src|generated|vendor)[\\/][^?]*\.(?:ts|js|json)$/,
            sideEffects: false,
          },
        ],
      },
      output: {
        // Each page loads its own chunk (the router imports pages lazily) and the shared chunks it needs. Code that
        // rarely changes gets chunks of its own, so a release that changes only the app keeps them cached: the
        // realtime libraries every workshop page loads, the game content every page loads, and the card faces
        // the pages that show cards load.
        codeSplitting: {
          groups: [
            {
              name: "sync",
              test: /[\\/]node_modules[\\/](?:yjs|lib0|y-protocols|y-indexeddb|@hocuspocus|@lifeomic)[\\/]/,
            },
            { name: "cards", test: /[\\/]packages[\\/]content[\\/]generated[\\/]cards\.(?:js|json)$/ },
            { name: "content", test: /[\\/]packages[\\/]content[\\/](?:src|vendor)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    headers: { "Content-Security-Policy": CSP },
    proxy: {
      "/api": { target: "http://localhost:8080" },
      "/collab": { target: "ws://localhost:8080", ws: true },
    },
  },
  preview: {
    port: 4173,
    strictPort: true,
    headers: { "Content-Security-Policy": CSP },
  },
});
