import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, transformWithOxc, type Plugin } from "vite";
import { gtAssets } from "./vite-plugin-gt-assets.ts";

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
};

interface ManifestChunk {
  file: string;
  css?: string[];
  assets?: string[];
}

/**
 * Builds src/sw.ts into /sw.js with the files the service worker keeps: the app shell ("/"), every file in Vite's
 * build manifest, and the fonts and brand files. Its version is a hash of those files and index.html, so any change
 * makes a new service worker. Also adds the web app manifest and links it from index.html.
 */
function gtServiceWorker(): Plugin {
  let outDir = "";
  return {
    name: "gt-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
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
  plugins: [gtAssets(contentDir), gtServiceWorker()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "assets",
    manifest: true,
    target: "es2022",
    sourcemap: false,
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
