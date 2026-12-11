// Card faces, glyphs, and card CSS for the web app, from the generated files (npm run build -w @gt/content).
// Kept apart from the package root so the server and the model never load the card markup.

export { CARDS, GLYPHS } from "../generated/cards.js";
export { CARD_CSS, FONT_CSS } from "../generated/css.js";
export { CHALLENGE_FIT_STEPS, measureOverflow } from "../generated/measure-overflow.js";
export type { OverflowReport } from "../generated/measure-overflow.js";
