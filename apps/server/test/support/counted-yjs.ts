// A copy of the installed Yjs build that counts the work its integration loops do, for tests only. Production code
// never imports it. The copy is written next to the real one under node_modules/.cache so that its lib0 imports
// resolve to the same files, and it is loaded once per test process.
//
// Counted, per Item.integrate:
// - walk: steps of the two walks to the start of a map key's chain (only for items without an origin);
// - scan: iterations of the conflict loop;
// - items: items integrated (garbage-collected arrivals are not items);
// - splices / moved: splits and merges in a client's struct array, and how many array slots each one shifted;
// - copied: values copied when an item that holds several is split;
// - visits: structs a deletion range of an update covers (readAndApplyDeleteSet), deleted already or not.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as YType from "yjs";

export interface ScanCounts {
  walk: number;
  scan: number;
  items: number;
  splices: number;
  moved: number;
  copied: number;
  visits: number;
}

export interface CountedYjs {
  Y: typeof YType;
  counts: ScanCounts;
  reset(): void;
  /** walk + scan: the steps the cost bounds estimate. */
  steps(): number;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SOURCE = join(ROOT, "node_modules/yjs/dist/yjs.mjs");
const TARGET = join(ROOT, "node_modules/.cache/gt-counted-yjs/yjs.mjs");

function patch(source: string, find: string, replace: string, times = 1): string {
  const parts = source.split(find);
  if (parts.length - 1 !== times) {
    throw new Error(
      `The installed Yjs changed: expected ${times} of ${JSON.stringify(find)}, found ${parts.length - 1}`,
    );
  }
  return parts.join(replace);
}

function instrument(source: string): string {
  let out = source;
  out = patch(
    out,
    "while (o !== null && o.left !== null) {",
    "while (o !== null && o.left !== null) { __gtCounts.walk++;",
  );
  out = patch(
    out,
    "while (r !== null && r.left !== null) {",
    "while (r !== null && r.left !== null) { __gtCounts.walk++;",
  );
  out = patch(
    out,
    "while (o !== null && o !== this.right) {",
    "while (o !== null && o !== this.right) { __gtCounts.scan++;",
  );
  out = patch(
    out,
    "    if (this.parent) {\n      if ((!this.left && (!this.right || this.right.left !== null))",
    "    if (this.parent) {\n      __gtCounts.items++;\n      if ((!this.left && (!this.right || this.right.left !== null))",
  );
  out = patch(out, "structs.splice(", "__gtSplice(structs, ", 5);
  out = patch(
    out,
    "const right = new ContentAny(this.arr.slice(offset));",
    "__gtCounts.copied += this.arr.length; const right = new ContentAny(this.arr.slice(offset));",
  );
  out = patch(
    out,
    "          // @ts-ignore\n          struct = structs[index++];",
    "          __gtCounts.visits++;\n          struct = structs[index++];",
  );
  // Two copies of Yjs in one process print a warning meant for applications; this copy is deliberate.
  out = patch(out, "if (glo[importIdentifier] === true) {", "if (false) {");
  const header =
    "export const __gtCounts = { walk: 0, scan: 0, items: 0, splices: 0, moved: 0, copied: 0, visits: 0 };\n" +
    "const __gtSplice = (a, at, ...rest) => { __gtCounts.splices++; __gtCounts.moved += Math.max(0, a.length - at); return a.splice(at, ...rest) };\n";
  return header + out;
}

let loaded: Promise<CountedYjs> | null = null;

export function loadCountedYjs(): Promise<CountedYjs> {
  loaded ??= (async () => {
    const code = instrument(readFileSync(SOURCE, "utf8"));
    mkdirSync(dirname(TARGET), { recursive: true });
    const temp = `${TARGET}.${process.pid}.tmp`;
    writeFileSync(temp, code);
    renameSync(temp, TARGET);
    const mod = (await import(pathToFileURL(TARGET).href)) as typeof YType & { __gtCounts: ScanCounts };
    const counts = mod.__gtCounts;
    return {
      Y: mod,
      counts,
      reset() {
        counts.walk = counts.scan = counts.items = counts.splices = counts.moved = counts.copied = counts.visits = 0;
      },
      steps: () => counts.walk + counts.scan,
    };
  })();
  return loaded;
}
