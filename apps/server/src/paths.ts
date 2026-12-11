import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resolved from this module's own location. In development this file is src/paths.ts; in production its code is
// inlined into dist/server.js. Both sit one level below the server package, so the same relative paths hold in both
// layouts. Keep path logic here: modules in subdirectories would resolve differently once bundled.
const here = dirname(fileURLToPath(import.meta.url));

/** The server package directory (apps/server). */
export const SERVER_ROOT = resolve(here, "..");

/** Plain SQL migrations, applied in file-name order. */
export const MIGRATIONS_DIR = resolve(SERVER_ROOT, "migrations");

/** The built web client, when WEB_DIST is not set: apps/web/dist. */
export const DEFAULT_WEB_DIST = resolve(SERVER_ROOT, "../web/dist");
