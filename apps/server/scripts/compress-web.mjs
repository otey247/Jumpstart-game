// Writes a Brotli (.br) and a gzip (.gz) copy beside every text file of the web build, for the server to send to
// browsers that accept them (src/http/static.ts): `npm run compress:web -w @gt/server`, which the root build runs
// after the web build. The copies are made once, at the highest compression, so serving them costs the server nothing.
//
// The service worker's list of files to keep is written by the web build, before this runs, and names no copy.
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

/** Files that are text. Fonts (woff2) and images (png) are compressed already. */
export const COMPRESSED_EXTENSIONS = new Set([".js", ".css", ".html", ".svg", ".webmanifest", ".json", ".txt"]);
const COPY_EXTENSIONS = [".br", ".gz"];

/** Every file under `dir`, without the folders whose names start with a dot (Vite's build manifest). */
function filesIn(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesIn(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * Compresses the web build in `dist`. A copy is written only when it is smaller than the file, and copies left by an
 * earlier run are removed first, so none outlives its file. Returns what it wrote, by path relative to `dist`.
 */
export function compressWebBuild(dist) {
  const all = filesIn(dist);
  for (const path of all) if (COPY_EXTENSIONS.includes(extname(path))) rmSync(path);
  const written = [];
  for (const path of all) {
    if (!COMPRESSED_EXTENSIONS.has(extname(path))) continue;
    const source = readFileSync(path);
    const copies = {
      ".br": brotliCompressSync(source, {
        params: {
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
        },
      }),
      ".gz": gzipSync(source, { level: constants.Z_BEST_COMPRESSION }),
    };
    const sizes = { file: relative(dist, path), bytes: source.length, br: null, gz: null };
    for (const [extension, copy] of Object.entries(copies)) {
      if (copy.length >= source.length) continue;
      writeFileSync(path + extension, copy);
      sizes[extension.slice(1)] = copy.length;
    }
    written.push(sizes);
  }
  return written;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const dist = resolve(process.argv[2] ?? join(root, "apps", "web", "dist"));
  if (!statSync(join(dist, "index.html"), { throwIfNoEntry: false })) {
    console.error(`No web build at ${dist}. Build apps/web first.`);
    process.exit(1);
  }
  const written = compressWebBuild(dist);
  const total = (key) => written.reduce((sum, file) => sum + (file[key] ?? file.bytes), 0);
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
  console.log(
    `Compressed ${written.length} files of the web build: ${kb(total("bytes"))} as they are, ` +
      `${kb(total("gz"))} with gzip, ${kb(total("br"))} with Brotli.`,
  );
}
