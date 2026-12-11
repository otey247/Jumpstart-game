// Serves the vendored fonts and brand files at /fonts/ and /brand/ in development and emits them into the
// build at the same paths. The list comes from packages/content/generated/assets.json, so nothing is copied
// into the repository: the files stay where the content package vendors them.

import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

interface AssetEntry {
  url: string;
  file: string;
}

interface AssetList {
  fonts: AssetEntry[];
  brand: AssetEntry[];
  licenses: AssetEntry[];
}

const URL_RE = /^\/(?:fonts|brand)\/[A-Za-z0-9._-]+$/;

const MIME: Readonly<Record<string, string>> = {
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

/** The served files, by URL, read from the content package's asset list. */
export function readAssetList(contentDir: string): Map<string, string> {
  const listFile = path.join(contentDir, "generated", "assets.json");
  const list = JSON.parse(fs.readFileSync(listFile, "utf8")) as AssetList;
  const out = new Map<string, string>();
  for (const entry of [...list.fonts, ...list.brand, ...list.licenses]) {
    if (!URL_RE.test(entry.url)) throw new Error(`gt-assets: unexpected asset URL ${JSON.stringify(entry.url)}`);
    const file = path.resolve(contentDir, entry.file);
    if (!file.startsWith(path.resolve(contentDir) + path.sep)) {
      throw new Error(`gt-assets: ${entry.url} points outside the content package`);
    }
    if (!fs.existsSync(file)) throw new Error(`gt-assets: missing file for ${entry.url}`);
    out.set(entry.url, file);
  }
  return out;
}

export function gtAssets(contentDir: string): Plugin {
  const assets = readAssetList(contentDir);
  return {
    name: "gt-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0] ?? "";
        const file = assets.get(url);
        if (!file || (req.method !== "GET" && req.method !== "HEAD")) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", MIME[path.extname(file)] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [url, file] of assets) {
        this.emitFile({ type: "asset", fileName: url.slice(1), source: fs.readFileSync(file) });
      }
    },
  };
}
