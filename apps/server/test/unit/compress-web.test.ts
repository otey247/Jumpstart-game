// The compressed copies the build leaves beside the web app's files (scripts/compress-web.mjs).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPRESSED_EXTENSIONS, compressWebBuild } from "../../scripts/compress-web.mjs";

let dist: string;
const TEXT = "The trucks wait two hours at the dock. ".repeat(200);

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), "gt-compress-"));
  for (const dir of ["assets", "fonts", "icons", ".vite"]) mkdirSync(join(dist, dir));
});

afterEach(() => {
  rmSync(dist, { recursive: true, force: true });
});

const write = (path: string, body: string | Buffer = TEXT) => writeFileSync(join(dist, path), body);
/** Every file of the build, by path, sorted. */
function files(dir = ""): string[] {
  return readdirSync(join(dist, dir), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]))
    .sort();
}

describe("compressWebBuild", () => {
  it("writes a Brotli and a gzip copy beside each text file, each smaller and the same once unpacked", () => {
    const text = ["index.html", "sw.js", "manifest.webmanifest", "assets/app-1a2b3c.js", "assets/app-4d5e6f.css"];
    for (const path of [...text, "icons/icon.svg"]) write(path);
    const written = compressWebBuild(dist);
    expect(written.map((w) => w.file).sort()).toEqual([...text, "icons/icon.svg"].sort());
    for (const path of [...text, "icons/icon.svg"]) {
      const br = readFileSync(join(dist, `${path}.br`));
      const gz = readFileSync(join(dist, `${path}.gz`));
      expect(brotliDecompressSync(br).toString(), path).toBe(TEXT);
      expect(gunzipSync(gz).toString(), path).toBe(TEXT);
      expect(br.length, path).toBeLessThan(TEXT.length / 10);
      expect(gz.length, path).toBeLessThan(TEXT.length / 10);
      expect(written.find((w) => w.file === path)).toEqual({
        file: path,
        bytes: TEXT.length,
        br: br.length,
        gz: gz.length,
      });
    }
  });

  it("leaves fonts and images alone, which are compressed already, and the build's own notes", () => {
    write("fonts/inter.woff2", Buffer.alloc(5_000, 0x61));
    write("icons/icon-192.png", Buffer.alloc(5_000, 0x61));
    write(".vite/manifest.json");
    write("index.html");
    expect(compressWebBuild(dist).map((w) => w.file)).toEqual(["index.html"]);
    expect(files()).toEqual([
      ".vite/manifest.json",
      "fonts/inter.woff2",
      "icons/icon-192.png",
      "index.html",
      "index.html.br",
      "index.html.gz",
    ]);
    expect([...COMPRESSED_EXTENSIONS].sort()).toEqual([
      ".css",
      ".html",
      ".js",
      ".json",
      ".svg",
      ".txt",
      ".webmanifest",
    ]);
  });

  it("writes no copy that is not smaller than its file", () => {
    write("manifest.webmanifest", "{}");
    write("assets/tiny-0a0a0a.js", "x");
    const written = compressWebBuild(dist);
    expect(written).toEqual([
      { file: "assets/tiny-0a0a0a.js", bytes: 1, br: null, gz: null },
      { file: "manifest.webmanifest", bytes: 2, br: null, gz: null },
    ]);
    expect(files()).toEqual(["assets/tiny-0a0a0a.js", "manifest.webmanifest"]);
  });

  it("makes the same copies when run again, and removes the copies of files that are gone", () => {
    write("index.html");
    write("assets/old-111111.js");
    compressWebBuild(dist);
    const first = readFileSync(join(dist, "index.html.br"));
    rmSync(join(dist, "assets/old-111111.js"));
    // A copy of a copy would be served to nobody, and a copy without its file would be served as the file.
    const again = compressWebBuild(dist);
    expect(again.map((w) => w.file)).toEqual(["index.html"]);
    expect(files()).toEqual(["index.html", "index.html.br", "index.html.gz"]);
    expect(readFileSync(join(dist, "index.html.br")).equals(first)).toBe(true);
    expect(existsSync(join(dist, "assets/old-111111.js.br"))).toBe(false);
  });
});
