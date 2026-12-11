// @vitest-environment happy-dom
// Harvest exports match the offline companion's exactly. The expected output comes from the vendored
// companion itself (scripts/harvest-parity.mjs imports the fixture there and records its exports); here the same
// backup is loaded the way the server stores a workshop, and the web client's exports must match byte for byte.

import { afterAll, describe, expect, it } from "vitest";
import { fromOfflineBackup } from "@gt/model";
import { buildCsv, buildMarkdown, mdToHtml } from "../src/companion/harvest-export.ts";
import type { HarvestOpts } from "../src/companion/prefs.ts";
import { LocalStore } from "../src/store/local-store.ts";
import { seedDocs } from "../src/store/seed.ts";
import backupText from "./fixtures/harvest-workshop.json?raw";
import expectedText from "./fixtures/harvest-expected.json?raw";

interface ParityCase {
  opts: Partial<HarvestOpts>;
  markdown: string;
  csv: string;
}
const expected = JSON.parse(expectedText) as { cases: ParityCase[]; previewHtml: string };

const offline = fromOfflineBackup(backupText);
const store = new LocalStore({
  workshopId: offline.id,
  grant: { workshopId: offline.id, role: "facilitator", tableIds: [], archived: false },
  principal: { id: "p_facilitator", name: "Facilitator", role: "facilitator", tableIds: [], tableId: null },
  states: seedDocs(offline.id, offline),
});
afterAll(() => store.destroy());

describe("Harvest exports match the offline companion", () => {
  it("has every note of the fixture after the round trip through the documents", () => {
    expect(store.workshop.entries.map((e) => e.id)).toEqual(offline.entries.map((e) => e.id));
    expect(expected.cases.length).toBeGreaterThan(5);
  });

  it.each(expected.cases.map((c) => [JSON.stringify(c.opts), c] as const))("Markdown with %s", (_label, c) => {
    expect(buildMarkdown(store.workshop, c.opts)).toBe(c.markdown);
  });

  it.each(expected.cases.map((c) => [JSON.stringify(c.opts), c] as const))("CSV with %s", (_label, c) => {
    expect(buildCsv(store.workshop, c.opts)).toBe(c.csv);
  });

  it("renders the Harvest preview as the companion does", () => {
    // Compare what the page shows: the recorded preview is the browser's serialization of the companion's DOM.
    const box = document.createElement("div");
    box.innerHTML = mdToHtml(buildMarkdown(store.workshop, {}));
    expect(box.innerHTML).toBe(expected.previewHtml);
  });

  it("never quotes a confidential note unless confidential notes are included", () => {
    const md = buildMarkdown(store.workshop, {});
    const csv = buildCsv(store.workshop, {});
    for (const secret of ["SECRET-F1", "SECRET-FIND", "SECRET-P3", "SECRET-P4"]) {
      expect(md).not.toContain(secret);
      expect(csv).not.toContain(secret);
    }
    expect(md).toContain("responds to F1, a confidential note");
    expect(buildMarkdown(store.workshop, { conf: true })).toContain("SECRET-F1");
  });

  it("guards spreadsheet cells that would run as formulas", () => {
    const csv = buildCsv(store.workshop, {});
    expect(csv).toContain(`"'=HYPERLINK(""http://example.invalid"")`);
    expect(csv).toContain(`"'-5 percent`);
    expect(csv).toContain(`"'@front-desk`);
  });
});
