// The vendored renderer, as the offline companion uses it: the reference the generated files must match.

export { renderCardMap, renderGlyphMap } from "../../vendor/ground-truth/generator/render-app.mjs";
export {
  GLYPH_IDS,
  CHALLENGE_FIT_STEPS,
  challengeFitCss,
  measureOverflow,
} from "../../vendor/ground-truth/generator/lib/brand.mjs";
export { allCardCodes, GameValidationError } from "../../vendor/ground-truth/generator/lib/data.mjs";
