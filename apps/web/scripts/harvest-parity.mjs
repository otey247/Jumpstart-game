#!/usr/bin/env node
// Builds the Harvest parity fixture: imports test/fixtures/harvest-workshop.json into the offline companion
// (built from the vendored generator, opened in Chromium) and records its Markdown, CSV, and Harvest preview
// for a set of export options. The unit tests check that the web client's exports match these exactly.
//
//   node apps/web/scripts/harvest-parity.mjs
//
// Run it again whenever the vendored companion or the fixture changes. Nothing leaves this machine.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import * as prettier from "prettier";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");
const VENDOR = path.join(ROOT, "packages", "content", "vendor", "ground-truth", "generator");
const FIXTURES = path.join(HERE, "..", "test", "fixtures");
const INPUT = path.join(FIXTURES, "harvest-workshop.json");
const OUTPUT = path.join(FIXTURES, "harvest-expected.json");

/** The export options checked. Each is merged over the companion's defaults (all sessions, all tables). */
export const CASES = [
  {},
  { conf: true },
  { session: "current-state" },
  { session: "use-cases", table: "t_c" },
  { table: "t_a", conf: true },
  { session: "deep-dive" },
  { table: "t_b" },
];

async function main() {
  const { buildCompanionHtml } = await import(pathToFileURL(path.join(VENDOR, "render-app.mjs")).href);
  const { loadGame } = await import(pathToFileURL(path.join(VENDOR, "lib", "data.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gt-parity-"));
  const app = path.join(tmp, "companion.html");
  fs.writeFileSync(app, buildCompanionHtml(loadGame()));
  const fixture = fs.readFileSync(INPUT, "utf8");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "en-US", timezoneId: "UTC", viewport: { width: 1440, height: 900 } });
    const problems = [];
    page.on("pageerror", (e) => problems.push(e.message));
    page.on("request", (r) => {
      if (!/^(file|data|blob|about):/.test(r.url())) problems.push(`request to ${r.url()}`);
    });
    await page.goto(pathToFileURL(app).href);
    await page.waitForFunction(() => !!window.groundTruth);
    await page.evaluate((text) => window.groundTruth.importJson(text, "new"), fixture);
    const cases = [];
    for (const opts of CASES) {
      const [markdown, csv] = await page.evaluate(
        (o) => [window.groundTruth.exportMarkdown(o), window.groundTruth.exportCsv(o)],
        opts,
      );
      cases.push({ opts, markdown, csv });
    }
    await page.click('.tab[data-view="harvest"]');
    await page.waitForSelector("#view-harvest:not([hidden]) #harvest-doc h1");
    const previewHtml = await page.innerHTML("#harvest-doc");
    if (problems.length) throw new Error(problems.join("\n"));
    const out = {
      about: "Exports of harvest-workshop.json by the offline companion. Regenerate with scripts/harvest-parity.mjs.",
      cases,
      previewHtml,
    };
    const text = await prettier.format(JSON.stringify(out, null, 2), { parser: "json", printWidth: 120 });
    fs.writeFileSync(OUTPUT, text);
    console.log(`Wrote ${path.relative(ROOT, OUTPUT)} (${cases.length} cases)`);
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
