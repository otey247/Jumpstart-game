// Any device moves, marks, edits, deletes and puts back any note at any time (storm.ts).
// STORM_SEEDS=1-5000 npx vitest run --project unit packages/model/test/moves-storm.test.ts runs others.

import { describe, expect, it } from "vitest";
import { runStorm } from "./storm.ts";

const { env } = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process;
const range = /^(\d+)-(\d+)$/.exec(env.STORM_SEEDS ?? "");

describe("everyone moving, editing and deleting the same notes at once", () => {
  if (range) {
    it("keeps one copy of each note, every edit and every delete", { timeout: 0 }, () => {
      const failed: string[] = [];
      for (let seed = Number(range[1]); seed <= Number(range[2]); seed++) {
        try {
          runStorm(seed, 100);
        } catch (err) {
          failed.push(`${seed}: ${String((err as Error).message).split("\n")[0]}`);
        }
      }
      expect(failed).toEqual([]);
    });
    return;
  }
  // Seeds that found something while the protocol was made, and a few others.
  const seeds = [
    1, 2, 3, 5, 8, 13, 36, 120, 136, 144, 211, 239, 254, 276, 279, 446, 643, 761, 769, 796, 892, 951, 1150, 1402, 1421,
    1740, 1996, 2399, 4363, 4577, 7803, 10704, 11125, 30667, 31056, 31923, 32449, 40201, 54189,
  ];
  for (const seed of seeds) {
    it(`keeps one copy of each note, every edit and every delete (seed ${seed})`, () => runStorm(seed, 100));
  }
});
