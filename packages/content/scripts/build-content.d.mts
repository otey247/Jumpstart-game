// Types for build-content.mjs, so the TypeScript tests can import it.

import type { GameJson } from "../src/types.ts";

export interface StaleFile {
  file: string;
  problem: "missing" | "out of date" | "not produced by the build";
}

/** Absolute path of packages/content/generated. */
export declare const GENERATED_DIR: string;

/** Schema problems as "<json path>: <message>"; empty when the content matches the schema. */
export declare function schemaProblems(game: unknown): string[];

/** The vendored loader's cross-reference checks; empty when every reference resolves. */
export declare function crossRefProblems(game: GameJson): string[];

/** Read and validate the vendored content (or another file). Throws listing every problem. */
export declare function loadContent(file?: string): GameJson;

/** Every card face the app shows, keyed by card code, action id, and special-card name. */
export declare function renderCardMap(game: GameJson): Record<string, string>;

/** The shared glyph set as inline SVG, by glyph id. */
export declare function renderGlyphMap(): Record<string, string>;

/** Every generated file, by name, as a fresh build writes it. */
export declare function renderOutputs(game?: GameJson): Map<string, string>;

/** Files in `dir` that differ from `files`. */
export declare function staleFiles(files: Map<string, string>, dir?: string): StaleFile[];

/** Write `files` into `dir` and remove anything else there. */
export declare function writeOutputs(files: Map<string, string>, dir?: string): void;
