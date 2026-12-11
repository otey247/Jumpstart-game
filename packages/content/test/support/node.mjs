// Node helpers for the content tests. The package compiles without Node types (src must stay browser safe),
// so tests reach the file system and child processes through this module and its declarations.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const packagePath = (...parts) => path.join(PACKAGE_DIR, ...parts);

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gt-content-"));
}

export function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

export const readText = (file) => fs.readFileSync(file, "utf8");
export const writeText = (file, text) => fs.writeFileSync(file, text);
export const listDir = (dir) => fs.readdirSync(dir).sort();
export const exists = (file) => fs.existsSync(file);
export const joinPath = (...parts) => path.join(...parts);

/** Run a script under the current Node binary from the package directory. */
export function runNode(script, args = []) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: PACKAGE_DIR, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
