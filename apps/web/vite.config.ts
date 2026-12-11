import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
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

export default defineConfig({
  root: here,
  publicDir: "public",
  plugins: [gtAssets(contentDir)],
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
