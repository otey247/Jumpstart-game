import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Loads `.env` for local development: from the working directory or the nearest parent that has one (npm runs
 * workspace scripts from apps/server, and the file lives at the repository root). Variables already set win.
 * Production reads the real environment only.
 */
export function loadDotEnv(env: NodeJS.ProcessEnv = process.env, from = process.cwd()): string | null {
  if (env.NODE_ENV === "production") return null;
  let dir = resolve(from);
  for (let depth = 0; depth < 3; depth++) {
    const file = join(dir, ".env");
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return file;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
