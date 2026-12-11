#!/usr/bin/env node
// Vendors the Ground Truth game content from the Jump Start knowledge base (otey247/JSAIIP).
//
// The knowledge base is the single source of truth for card copy, rules, session decks, the harvest
// mapping, the shared card renderer, fonts, and brand assets. This repo never edits those files:
// it copies them here, records where they came from, and fails CI if a vendored file is edited locally.
//
//   node scripts/sync-content.mjs                      copy from ../JSAIIP (or GT_SOURCE_DIR / --from)
//   node scripts/sync-content.mjs --from <dir>         copy from a ground-truth folder elsewhere
//   node scripts/sync-content.mjs --check              verify vendored files match SOURCE.json
//
// After a sync, run `npm run build -w @gt/content` to regenerate the card faces, then the tests.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = path.join(ROOT, "packages", "content", "vendor");
const DEST = path.join(VENDOR, "ground-truth");
const SOURCE_JSON = path.join(VENDOR, "SOURCE.json");
const UPSTREAM = { repository: "otey247/JSAIIP", path: "03-facilitate/workshop-games/ground-truth" };

/** Files copied from the upstream ground-truth folder, by path relative to it. */
const FILES = [
  // Content: the source of truth for everything the game says.
  "ground-truth-cards.json",
  "ground-truth-cards.schema.json",
  // The shared renderer: the app's card faces are the same markup and CSS as the printed deck.
  "generator/lib/brand.mjs",
  "generator/lib/data.mjs",
  // Fonts and brand assets.
  "assets/fonts/Ubuntu-300.woff2",
  "assets/fonts/Ubuntu-400.woff2",
  "assets/fonts/Ubuntu-500.woff2",
  "assets/fonts/Ubuntu-700.woff2",
  "assets/fonts/Ubuntu-700i.woff2",
  "assets/fonts/UFL.txt",
  "assets/brand/sogeti-capgemini-lockup-white.png",
  "assets/brand/sogeti-sail.svg",
  // Reference only (never built or served): the offline single-file companion this app ports,
  // its acceptance test, how it pre-renders cards, and the harvest guide its exports follow.
  "generator/render-app.mjs",
  "generator/templates/companion.html",
  "tests/companion.test.mjs",
  "ground-truth-harvest-guide.md",
];

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function check() {
  if (!fs.existsSync(SOURCE_JSON)) fail("packages/content/vendor/SOURCE.json is missing. Run npm run content:sync.");
  const source = JSON.parse(fs.readFileSync(SOURCE_JSON, "utf8"));
  const problems = [];
  const listed = Object.keys(source.files || {});
  for (const rel of FILES) if (!listed.includes(rel)) problems.push(`${rel}: expected but not recorded in SOURCE.json`);
  for (const rel of listed) {
    const file = path.join(DEST, rel);
    if (!fs.existsSync(file)) problems.push(`${rel}: missing`);
    else if (sha256(file) !== source.files[rel])
      problems.push(`${rel}: edited locally (edit it upstream in JSAIIP, then sync)`);
  }
  const onDisk = walk(DEST).map((f) => path.relative(DEST, f).split(path.sep).join("/"));
  for (const rel of onDisk) if (!listed.includes(rel)) problems.push(`${rel}: not part of the vendored set`);
  if (problems.length) fail(`Vendored content does not match SOURCE.json:\n  ${problems.join("\n  ")}`);
  console.log(
    `Vendored content matches ${source.upstream.repository}@${String(source.upstream.commit).slice(0, 8)} (${listed.length} files).`,
  );
}

function sync() {
  const from = path.resolve(
    opt("--from") || process.env.GT_SOURCE_DIR || path.join(ROOT, "..", "JSAIIP", ...UPSTREAM.path.split("/")),
  );
  if (!fs.existsSync(path.join(from, "ground-truth-cards.json"))) {
    fail(`No ground-truth-cards.json in ${from}. Pass --from <path to JSAIIP/${UPSTREAM.path}>.`);
  }
  const git = (...a) => spawnSync("git", ["-C", from, ...a], { encoding: "utf8" });
  const commit = git("rev-parse", "HEAD").stdout.trim() || "unknown";
  const dirty = git("status", "--porcelain", "--", ".").stdout.trim().length > 0;

  fs.rmSync(DEST, { recursive: true, force: true });
  const files = {};
  for (const rel of FILES) {
    const src = path.join(from, rel);
    if (!fs.existsSync(src)) fail(`Upstream file is missing: ${rel}`);
    const dest = path.join(DEST, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    files[rel] = sha256(dest);
  }
  const source = {
    upstream: { ...UPSTREAM, commit, uncommittedChanges: dirty },
    syncedAt: new Date().toISOString(),
    files,
  };
  fs.writeFileSync(SOURCE_JSON, `${JSON.stringify(source, null, 2)}\n`);
  console.log(
    `Vendored ${FILES.length} files from ${UPSTREAM.repository}@${commit.slice(0, 8)}${dirty ? " (with uncommitted changes)" : ""}.`,
  );
  if (dirty)
    console.warn("Warning: the upstream folder has uncommitted changes. Commit them in JSAIIP before shipping.");
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p) : [p];
  });
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (flag("--check")) check();
else sync();
