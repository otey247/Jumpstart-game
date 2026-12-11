import raw from "../vendor/ground-truth/ground-truth-cards.json" with { type: "json" };
import type { GameJson } from "./types.ts";

// Typed assignment, not a cast: if the vendored JSON stops matching GameJson, this line fails to compile.
const checked: GameJson = raw;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/**
 * The game content, as vendored from the Jump Start knowledge base. Frozen: the app reads content and never
 * changes it, and a stray write should fail loudly rather than change the game for every view.
 */
export const GAME: GameJson = deepFreeze(checked);
