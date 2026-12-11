import type { GameJson } from "../../src/types.ts";

export declare function renderCardMap(game: GameJson): Record<string, string>;
export declare function renderGlyphMap(): Record<string, string>;
export declare const GLYPH_IDS: readonly string[];
export declare const CHALLENGE_FIT_STEPS: number;
export declare const challengeFitCss: string;
export declare function measureOverflow(root?: unknown): unknown[];
export declare function allCardCodes(game: GameJson): string[];
export declare class GameValidationError extends Error {
  problems: string[];
}
