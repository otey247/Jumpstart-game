// Ground Truth — brand tokens, fonts, glyphs, and the ONE shared card renderer (FOUNDATION).
//
// Every renderer (print sheets, print-on-demand, mats, companion app) builds cards from these
// pure functions, so a card looks the same everywhere. All sizes are in mm/pt; wrap a card in
// an element with CSS `zoom` (or transform: scale) to show it at another size on screen.
//
// API summary
//   tokens                         { color:{...}, font:{family}, card:{widthMm,heightMm,safeMm,bleedMm,radiusMm},
//                                    jumbo:{widthMm,heightMm,safeMm} }
//   FONT_DIR, BRAND_DIR            absolute paths to GT/assets/fonts and GT/assets/brand
//   fontFaceCss({ mode:'relative', base:'../assets/fonts' } | { mode:'embed' }) -> CSS string
//       @font-face for Ubuntu 300/400/500/700/700i (family "Ubuntu"). 'embed' inlines base64 woff2.
//   brandAssetUrl('lockup', { mode:'relative', base:'../assets/brand' } | { mode:'embed' }) -> URL string
//   GLYPH_IDS                      every glyph id glyphSvg() knows
//   glyphSvg(id, { color='currentColor', size=6 (mm number or CSS length), strokeWidth=2.5, title?, className? })
//       -> inline <svg> string on a 24-unit grid. Lens: path notch cylinder pair target branch.
//          Actions: hexwedge halfcircle pause chevrons steps. Harvest: dashsquare (Find out),
//          pause (Parking lot), flag (Ground truths; alias 'groundtruths').
//   sailPath(x, y, w, h) -> SVG path d for the Sogeti sail (rectangle with the bottom-right sweep)
//   cardCss({ assets?: { mode:'relative', base } | { mode:'embed' } }?) -> CSS string. Include ONCE per page
//       (after fontFaceCss). `assets` locates the lockup image used on card backs (default: embed).
//   cardFaceHtml(descriptor, game, opts?) -> HTML string for a poker-card face
//       descriptor.kind: 'number' | 'action' | 'lensKey' (see data.mjs). opts:
//       { bleed = 0 (mm), corners = 'square' | 'round', className?, attrs? (extra HTML attributes string) }
//   jumboFaceHtml(kind, side, game, opts?) -> HTML string for a 127 x 178 mm jumbo card face
//       kind: 'challenge' | 'table' ('rules' is accepted as an alias of 'table'); side: 'front' | 'back'.
//       opts: { bleed = 0, corners, clientName?, challenge?: { front?: Fill[], back?: Fill[] } }
//       Fill per template line (same index as specialCards.challenge.lines / .back.lines):
//         null/undefined = blank write-on line; string = text for the first blank;
//         string[] = text for each blank in order.
//   cardBackHtml(game, opts?) -> HTML string for the shared poker-card back (opts: bleed, corners, className)
//   measureOverflow(root?) -> [{ card, part, overflowX, overflowY }]   — browser-side; pass it to
//       Playwright: `await page.evaluate(measureOverflow)`. Empty array means every card fits.
//   escapeHtml(s), typeset(s)      helpers (typeset = escape + typographic quotes/ellipsis)
//
// Printing: call page.pdf({ printBackground:true }). Solid lens/action fields and sails are SVG fills and
// always print, but the Dark Blue card-back fill, the lens tiles, and the lockup image are CSS backgrounds.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GAME_DIR = path.resolve(HERE, "..", "..");
export const FONT_DIR = path.join(GAME_DIR, "assets", "fonts");
export const BRAND_DIR = path.join(GAME_DIR, "assets", "brand");

// ---------------------------------------------------------------- tokens

export const tokens = Object.freeze({
  color: Object.freeze({
    darkBlue: "#121A38", // primary ink, action fields, card back
    capBlue: "#0058AB", // Capgemini Blue: primary action, Challenge header, step numerals
    lightBlue: "#1DB8F2", // focus/active; text only on Dark Blue
    red: "#F53B53", // Cool Tech Red: the wordmark full stop, one key action per view
    coolGrey: "#F5F5F7",
    white: "#FFFFFF",
    inkMuted: "#4A5270", // Dark Blue at reduced emphasis, 7.7:1 on white
    hairline: "#C9CDD6", // neutral rules and dividers
    writeRule: "#8E95A8", // write-on lines on jumbo cards
  }),
  font: Object.freeze({ family: "Ubuntu, 'Segoe UI', Arial, sans-serif" }),
  card: Object.freeze({ widthMm: 63.5, heightMm: 88.9, safeMm: 4, bleedMm: 3, radiusMm: 3.2 }),
  jumbo: Object.freeze({ widthMm: 127, heightMm: 178, safeMm: 7 }),
});
const C = tokens.color;

// ---------------------------------------------------------------- fonts & assets

const FONT_FACES = [
  { file: "Ubuntu-300.woff2", weight: 300, style: "normal" },
  { file: "Ubuntu-400.woff2", weight: 400, style: "normal" },
  { file: "Ubuntu-500.woff2", weight: 500, style: "normal" },
  { file: "Ubuntu-700.woff2", weight: 700, style: "normal" },
  { file: "Ubuntu-700i.woff2", weight: 700, style: "italic" },
];
const b64Cache = new Map();
function dataUri(file, mime) {
  if (!b64Cache.has(file)) b64Cache.set(file, `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`);
  return b64Cache.get(file);
}
const joinUrl = (base, name) => `${String(base).replace(/\/+$/, "")}/${name}`;

/** @font-face rules for Ubuntu. {mode:'relative', base} links the woff2 files; {mode:'embed'} inlines them. */
export function fontFaceCss({ mode = "embed", base = "../assets/fonts" } = {}) {
  return FONT_FACES.map(({ file, weight, style }) => {
    const src = mode === "embed" ? dataUri(path.join(FONT_DIR, file), "font/woff2") : joinUrl(base, file);
    return `@font-face{font-family:"Ubuntu";font-style:${style};font-weight:${weight};font-display:block;src:url("${src}") format("woff2");}`;
  }).join("\n");
}

const BRAND_FILES = { lockup: ["sogeti-capgemini-lockup-white.png", "image/png"], sail: ["sogeti-sail.svg", "image/svg+xml"] };
/** URL for a brand asset ('lockup' | 'sail'), relative to `base` or embedded as a data URI. */
export function brandAssetUrl(name, { mode = "embed", base = "../assets/brand" } = {}) {
  const entry = BRAND_FILES[name];
  if (!entry) throw new Error(`brandAssetUrl: unknown asset "${name}"`);
  return mode === "embed" ? dataUri(path.join(BRAND_DIR, entry[0]), entry[1]) : joinUrl(base, entry[0]);
}

// ---------------------------------------------------------------- text helpers

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}
/** Escape, then set typographic apostrophes, quotes, and ellipses. Does not change wording. */
export function typeset(s) {
  let t = String(s ?? "")
    .replace(/\.\.\./g, "…")
    .replace(/(^|[\s(—-])"/g, "$1“")
    .replace(/"/g, "”")
    .replace(/'/g, "’");
  return escapeHtml(t);
}
/** Keep the last two words together so a line never ends on a single short word. */
function noWidow(html) {
  const i = html.lastIndexOf(" ");
  return i > 0 && html.length - i < 18 ? `${html.slice(0, i)}&nbsp;${html.slice(i + 1)}` : html;
}
/** Card number for the corner index: no zero padding; 6 and 9 carry an underline so they read the right way up. */
const indexNum = (n) => (n === 6 || n === 9 ? `<span class="gt-n69">${n}</span>` : String(n));
const mm = (v) => `${+Number(v).toFixed(3)}mm`;
const f2 = (v) => +Number(v).toFixed(3);

// ---------------------------------------------------------------- glyphs (24-unit grid)

const DOT = (cx, cy, r, c) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}"/>`;
const LINE = (d, c, sw) =>
  `<path d="${d}" fill="none" stroke="${c}" stroke-width="${sw}" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="10"/>`;
const SOLID = (d, c) => `<path d="${d}" fill="${c}"/>`;

function hexPoints(cx, cy, r) {
  return [-90, -30, 30, 90, 150, 210].map((a) => [cx + r * Math.cos((a * Math.PI) / 180), cy + r * Math.sin((a * Math.PI) / 180)]);
}

const GLYPHS = {
  // Workflow: two square nodes joined by a stepped route.
  path: (c, sw) => SOLID("M2 14h6.5v6.5H2zM15.5 3.5H22V10h-6.5z", c) + LINE("M8.5 17.25H12V6.75h3.5", c, sw),
  // Friction: a solid block split by a jagged crack.
  notch: (c) => SOLID("M2 3.5h9L8.8 9.4l4 5.4-2.6 5.7H2z", c) + SOLID("M13.6 3.5H22v17h-9.2l2.6-5.7-4-5.4z", c),
  // Data & systems: three stacked disks.
  cylinder: (c) =>
    `<ellipse cx="12" cy="5" rx="8.5" ry="2.9" fill="${c}"/>` +
    SOLID("M3.5 6.6A8.5 2.9 0 0 0 20.5 6.6V10.9A8.5 2.9 0 0 1 3.5 10.9Z", c) +
    SOLID("M3.5 12.6A8.5 2.9 0 0 0 20.5 12.6V16.9A8.5 2.9 0 0 1 3.5 16.9Z", c),
  // People & trust: two people side by side.
  pair: (c) =>
    DOT(7, 7.6, 3.4, c) + DOT(17, 7.6, 3.4, c) + SOLID("M2.2 20.5a4.8 4.8 0 0 1 9.6 0z", c) + SOLID("M12.2 20.5a4.8 4.8 0 0 1 9.6 0z", c),
  // Value: a ring and a solid center.
  target: (c, sw) => `<circle cx="12" cy="12" r="${f2(9.6 - sw / 2)}" fill="none" stroke="${c}" stroke-width="${sw}"/>` + DOT(12, 12, 3.6, c),
  // Opportunity: a root that forks into two paths.
  branch: (c, sw) => LINE("M12 19V12.5L6 5.5M12 12.5l6-7", c, sw) + DOT(12, 19.5, 2.8, c) + DOT(5.4, 4.8, 2.8, c) + DOT(18.6, 4.8, 2.8, c),

  // Switch lens: a hexagon with one solid wedge.
  hexwedge: (c, sw) => {
    const p = hexPoints(12, 12, 10.2 - sw / 2);
    const outline = `M${p.map(([x, y]) => `${f2(x)} ${f2(y)}`).join("L")}Z`;
    const q = hexPoints(12, 12, 10.2 - sw);
    return LINE(outline, c, sw) + SOLID(`M12 12L${f2(q[0][0])} ${f2(q[0][1])}L${f2(q[1][0])} ${f2(q[1][1])}Z`, c);
  },
  // Their side: a circle, one half solid.
  halfcircle: (c, sw) =>
    `<circle cx="12" cy="12" r="${f2(10 - sw / 2)}" fill="none" stroke="${c}" stroke-width="${sw}"/>` + SOLID("M12 2a10 10 0 0 0 0 20z", c),
  // Park it / Parking lot: two solid bars.
  pause: (c) => SOLID("M4.5 3.5h5.5v17H4.5zM14 3.5h5.5v17H14z", c),
  // Ask why: two chevrons stacked downward (dig one level deeper).
  chevrons: (c, sw) => LINE("M4 4.5l8 6.5 8-6.5M4 12.5l8 6.5 8-6.5", c, sw * 1.1),
  // Build on it: a solid staircase.
  steps: (c) => SOLID("M2 21.5V15.5h6.5V9h6.5V2.5H22v19z", c),
  // Find out: a dashed open square.
  dashsquare: (c, sw) => {
    const a = 3.25, b = 20.75; // stroke centerline
    return LINE(
      `M${a} 8V${a}H8M16 ${a}H${b}V8M${b} 16V${b}H16M8 ${b}H${a}V16M10.4 ${a}h3.2M${b} 10.4v3.2M13.6 ${b}h-3.2M${a} 13.6v-3.2`,
      c,
      sw,
    );
  },
  // Ground truths: a planted flag.
  flag: (c) => SOLID("M3.5 2.5h2.8v19H3.5z", c) + SOLID("M6.3 3.5H21l-3.6 5 3.6 5H6.3z", c),
};
const GLYPH_ALIASES = { groundtruths: "flag", "ground-truths": "flag", findout: "dashsquare", "find-out": "dashsquare", parkinglot: "pause" };
export const GLYPH_IDS = Object.freeze(Object.keys(GLYPHS));

/** Inline SVG for a glyph. size: number = mm, or any CSS length string. */
export function glyphSvg(id, { color = "currentColor", size = 6, strokeWidth = 2.5, title, className = "" } = {}) {
  const key = GLYPHS[id] ? id : GLYPH_ALIASES[id];
  if (!key) throw new Error(`glyphSvg: unknown glyph "${id}" (known: ${GLYPH_IDS.join(", ")})`);
  const s = typeof size === "number" ? mm(size) : size;
  const a11y = title ? `role="img" aria-label="${escapeHtml(title)}"` : `aria-hidden="true" focusable="false"`;
  return `<svg class="gt-glyph${className ? " " + className : ""}" viewBox="0 0 24 24" width="${s}" height="${s}" ${a11y}>${GLYPHS[key](color, strokeWidth)}</svg>`;
}

// ---------------------------------------------------------------- the sail

/**
 * Path for the Sogeti sail: a rectangle whose bottom edge rises gently from the left and then
 * sweeps up into the right edge in one large curve (proportions from assets/brand/sogeti-sail.svg).
 * `rightAt` is where the sweep meets the right edge, as a fraction of h.
 */
export function sailPath(x, y, w, h, { rightAt = 0.5483 } = {}) {
  const X = (u) => f2(x + u * w);
  const Y = (v) => f2(y + v * h);
  const r = rightAt;
  const k = (v) => r + ((v - 0.5483) * (1 - r)) / (1 - 0.5483); // remap the curve when rightAt changes
  return `M${X(0)} ${Y(0)}H${X(1)}V${Y(r)}C${X(1)} ${Y(k(0.7377))} ${X(0.8167)} ${Y(k(0.8991))} ${X(0.5673)} ${Y(k(0.9299))}L${X(0)} ${Y(1)}Z`;
}

// ---------------------------------------------------------------- card CSS

const CARD = tokens.card;
const FIELD_H = 35.5; // numbered/action top field depth at the left edge (mm, trim coordinates)
const JUMBO = tokens.jumbo;

/**
 * Text-size steps for a pre-filled Challenge card. A client's wording is longer than the printed prompts,
 * so a client edition sets the card one step smaller at a time until it fits (fitChallenge in render-print.mjs; the app preview runs the same steps).
 * Step n: card lines at 12 - n/2 pt, the client's words at 12.5 - n/2 pt (9 and 9.5 pt at the last step).
 */
export const CHALLENGE_FIT_STEPS = 6;
export const challengeFitClass = (n) => (n ? `gt-fill-${n}` : "");
export const challengeFitCss = Array.from({ length: CHALLENGE_FIT_STEPS }, (_, i) => {
  const n = i + 1;
  const sel = `.gt-card.gt-fill-${n}`;
  return (
    `${sel} .gt-wrow{font-size:${12 - n / 2}pt;line-height:${n > 3 ? 1.2 : 1.25};min-height:${f2(9.6 - n * 0.45)}mm;padding-top:${f2(2.2 - n * 0.15)}mm}` +
    `${sel} .gt-wline--filled .gt-wrow{min-height:0}` +
    `${sel} .gt-wline--filled .gt-blank,${sel} .gt-blank{font-size:${12.5 - n / 2}pt;line-height:${n > 3 ? 1.2 : 1.25}}` +
    `${sel} .gt-wline--filled{padding-bottom:${f2(3.2 - n * 0.3)}mm}` +
    `${sel} .gt-hint{font-size:${f2(Math.max(7.5, 8.4 - n * 0.15))}pt}`
  );
}).join("\n");

/** Shared stylesheet for every card face and back. Include once per page. */
export function cardCss({ assets = { mode: "embed" } } = {}) {
  const lockup = brandAssetUrl("lockup", assets);
  return `
.gt-card{position:relative;overflow:hidden;box-sizing:border-box;background:${C.white};color:${C.darkBlue};
  font-family:${tokens.font.family};font-weight:400;-webkit-print-color-adjust:exact;print-color-adjust:exact;
  break-inside:avoid;text-rendering:geometricPrecision;-webkit-font-smoothing:antialiased;font-kerning:normal}
.gt-card *{box-sizing:border-box}
:where(.gt-card) :where(p,h2,h3,ol,ul,li){margin:0;padding:0;font-size:inherit;font-weight:inherit}
.gt-card--round{border-radius:${CARD.radiusMm}mm}
.gt-card--jumbo.gt-card--round{border-radius:5mm}
.gt-art{position:absolute;left:0;top:0;display:block}
.gt-trim{position:absolute}
.gt-glyph{display:block;flex:none}

/* ---------- poker faces: shared top field ----------
   Index, corner, and body keep every mark at least CARD.safeMm (4 mm) inside the trim. */
.gt-index{position:absolute;left:3.7mm;top:3.7mm;display:flex;flex-direction:column;align-items:center;width:15.5mm}
.gt-index-n{font-weight:700;font-size:40pt;line-height:.8;letter-spacing:-.035em;font-feature-settings:"tnum" 1,"lnum" 1}
.gt-index .gt-glyph{margin-top:2.3mm}
.gt-n69{text-decoration:underline;text-decoration-thickness:.09em;text-underline-offset:.06em;text-decoration-skip-ink:none}
.gt-hero{position:absolute;right:4.6mm;top:4.6mm}
.gt-corner{position:absolute;right:3.9mm;bottom:3.7mm;display:flex;flex-direction:column;align-items:center;
  transform:rotate(180deg);color:${C.darkBlue}}
.gt-corner-n{font-weight:700;font-size:10pt;line-height:.85;letter-spacing:-.02em}
.gt-corner .gt-glyph{margin-top:1mm}

/* ---------- poker faces: white body ---------- */
.gt-body{position:absolute;left:${CARD.safeMm}mm;right:${CARD.safeMm}mm;top:${FIELD_H + 3}mm;bottom:${CARD.safeMm}mm;
  display:flex;flex-direction:column;overflow:hidden}
.gt-body>*{flex:none}
.gt-label{font-weight:500;font-size:7pt;line-height:1;letter-spacing:.14em;text-transform:uppercase;margin-bottom:1.9mm}
.gt-title{font-weight:700;font-size:13pt;line-height:1.08;letter-spacing:-.005em;margin-bottom:1.7mm}
.gt-prompt{font-weight:400;font-size:10pt;line-height:1.25}
.gt-name{font-weight:500;font-size:8pt;line-height:1.28;margin-top:2.2mm}
.gt-name b{font-weight:700}
.gt-foot{margin-top:auto;margin-right:6.4mm;padding-top:1.5mm;border-top:1px solid ${C.hairline};
  display:flex;gap:1.4mm;align-items:baseline;font-size:7pt;line-height:1.18;color:${C.inkMuted};overflow:hidden}
.gt-foot b{flex:none}
.gt-foot b{font-weight:700;color:${C.darkBlue};letter-spacing:.02em}

/* ---------- action faces ---------- */
.gt-card--action .gt-index{width:auto;left:${CARD.safeMm}mm;top:${CARD.safeMm}mm}
.gt-action-name{position:absolute;left:${CARD.safeMm}mm;right:20mm;top:13.5mm;height:${FIELD_H - 4.4 - 13.5}mm;color:${C.white};
  display:flex;align-items:flex-end;overflow:hidden;font-weight:700;font-size:17pt;line-height:1.02;letter-spacing:-.01em}
.gt-effect{font-weight:500;font-size:11.5pt;line-height:1.2;margin-top:.3mm}
.gt-move{font-weight:400;font-size:10pt;line-height:1.3;margin-top:3mm}

/* ---------- lens key (poker) ---------- */
.gt-card--lenskey .gt-body{top:${CARD.safeMm}mm}
.gt-key-title{font-weight:700;font-size:11pt;line-height:1.08;margin-bottom:2.1mm;padding-right:1mm}
.gt-key-rows{list-style:none;display:flex;flex-direction:column;gap:1.3mm;margin-bottom:2.2mm !important}
.gt-key-row{display:flex;gap:2.4mm;align-items:center}
.gt-tile{flex:none;display:flex;align-items:center;justify-content:center}
.gt-key-text{min-width:0}
.gt-key-name{font-weight:700;font-size:7.8pt;line-height:1.1}
.gt-key-q{font-weight:400;font-size:7pt;line-height:1.18;margin-top:.35mm}
.gt-key-intro{font-size:7pt;line-height:1.25;margin-top:auto;padding-top:1.6mm;border-top:1px solid ${C.hairline}}
.gt-key-footer{font-weight:500;font-size:7pt;line-height:1.25;margin-top:1mm}

/* ---------- card back ---------- */
.gt-card--back{background:${C.darkBlue};color:${C.white}}
.gt-back-mark{position:absolute;left:5.4mm;right:5mm;top:50mm;font-weight:700;font-size:25pt;line-height:.98;letter-spacing:-.018em}
.gt-stop{color:${C.red}}
/* sogeti-design:allow-line Light Blue text sits on the Dark Blue card back */
.gt-back-line{position:absolute;left:5.6mm;right:22mm;top:70.6mm;font-weight:400;font-size:7.6pt;line-height:1.25;color:${C.lightBlue}}
.gt-lockup{position:absolute;right:3mm;bottom:2.2mm;width:19mm;height:12mm;background:url("${lockup}") center/contain no-repeat}

/* ---------- jumbo faces (127 x 178 mm) ---------- */
.gt-jhead{overflow:hidden;position:absolute;left:${JUMBO.safeMm}mm;right:${JUMBO.safeMm}mm;top:${JUMBO.safeMm}mm;color:${C.white}}
.gt-jeyebrow{font-weight:500;font-size:9pt;line-height:1;letter-spacing:.14em;text-transform:uppercase;margin-bottom:3.2mm}
.gt-jtitle{font-weight:700;font-size:32pt;line-height:1.06;letter-spacing:-.02em}
.gt-jguide{font-weight:400;font-size:11.5pt;line-height:1.3;margin-top:3.2mm;max-width:80mm}
.gt-jbody{position:absolute;left:${JUMBO.safeMm + 1}mm;right:${JUMBO.safeMm + 1}mm;bottom:${JUMBO.safeMm}mm;display:flex;flex-direction:column;overflow:hidden}
.gt-jbody>*{flex:none}
.gt-jfoot{margin-top:auto;padding-top:2.4mm;border-top:1px solid ${C.hairline};display:flex;justify-content:space-between;
  align-items:baseline;font-size:8pt;line-height:1.2;color:${C.inkMuted}}
.gt-jfoot b{font-weight:700;color:${C.darkBlue}}
.gt-wlines{list-style:none;display:flex;flex-direction:column}
.gt-wline{padding:0 0 1.5mm}
.gt-wrow{display:flex;align-items:baseline;gap:1.6mm;font-weight:500;font-size:12pt;line-height:1.25;min-height:9.6mm;padding-top:2.2mm}
.gt-wline--filled{padding-bottom:3.2mm}
.gt-wline--filled .gt-wrow{min-height:0;padding-top:2mm}
.gt-wline--filled .gt-blank{font-size:12.5pt}
.gt-wt{flex:none;white-space:nowrap}
.gt-wt--tight{margin-left:-1.6mm}
.gt-blank{flex:1 1 auto;min-width:16mm;align-self:stretch;border-bottom:1px solid ${C.writeRule};display:flex;align-items:flex-end;
  padding:0 .6mm .5mm;font-weight:400;font-size:12pt;line-height:1.25;color:${C.capBlue}}
.gt-blank--short{flex:0 0 34mm}
.gt-hint{font-weight:400;font-size:8.4pt;line-height:1.2;color:${C.inkMuted};margin-top:1mm}
.gt-setup{font-weight:300;font-size:13.5pt;line-height:1.3;margin-bottom:4.4mm}
.gt-steps,.gt-wlines,.gt-jkey-footer{margin-bottom:3mm !important}
.gt-steps{list-style:none;display:flex;flex-direction:column;gap:2.4mm}
.gt-step{display:flex;gap:2.6mm;align-items:baseline}
.gt-step-n{flex:none;width:6.4mm;font-weight:700;font-size:21pt;line-height:.9;color:${C.capBlue};letter-spacing:-.02em}
.gt-step-t{font-weight:400;font-size:11.5pt;line-height:1.3}
.gt-jkey{list-style:none;display:flex;flex-direction:column;gap:2.4mm}
.gt-jkey-row{display:flex;gap:4.4mm;align-items:center}
.gt-jkey-name{font-weight:700;font-size:14pt;line-height:1.1}
.gt-jkey-q{font-weight:400;font-size:11pt;line-height:1.25;margin-top:.5mm}
.gt-jkey-intro{font-weight:400;font-size:10.5pt;line-height:1.35;margin-top:4mm;padding-top:3.2mm;border-top:1px solid ${C.hairline}}
.gt-jkey-footer{font-weight:500;font-size:10.5pt;line-height:1.35;margin-top:1.6mm}
`.trim();
}

// ---------------------------------------------------------------- shared frame

function frame({ w, h, bleed, corners, classes, attrs = "", art = "", inner = "" }) {
  const W = w + 2 * bleed;
  const H = h + 2 * bleed;
  const cls = ["gt-card", ...classes, corners === "round" ? "gt-card--round" : ""].filter(Boolean).join(" ");
  const svg = art
    ? `<svg class="gt-art" viewBox="0 0 ${f2(W)} ${f2(H)}" width="${mm(W)}" height="${mm(H)}" aria-hidden="true" focusable="false">${art}</svg>`
    : "";
  return (
    `<div class="${cls}" style="width:${mm(W)};height:${mm(H)}"${attrs ? " " + attrs : ""}>` +
    svg +
    `<div class="gt-trim" style="left:${mm(bleed)};top:${mm(bleed)};width:${mm(w)};height:${mm(h)}">${inner}</div></div>`
  );
}

/** Solid top field with the sail sweep, extended into the bleed on top, left, and right. */
function topField(w, bleed, depth, color, rightAt) {
  // Field spans x in [-bleed, w+bleed], y in [-bleed, depth] (trim coordinates), drawn in card coordinates.
  return `<path d="${sailPath(0, 0, w + 2 * bleed, depth + bleed, { rightAt })}" fill="${color}"/>`;
}

function lensOf(game, id) {
  const lens = game.lenses.find((l) => l.id === id);
  if (!lens) throw new Error(`cardFaceHtml: unknown lens "${id}"`);
  return lens;
}

// ---------------------------------------------------------------- poker faces

function numberFace(d, game, o) {
  const lens = lensOf(game, d.lensId);
  const card = lens.cards.find((c) => c.n === d.n);
  if (!card) throw new Error(`cardFaceHtml: no card ${lens.code}${d.n}`);
  const code = `${lens.code}${card.n}`;
  // Keep each Name item on one line; break only between items.
  const name = card.mustName.map((m) => typeset(m).replace(/ /g, "&nbsp;")).join(" · ");
  const inner =
    `<div class="gt-index" style="color:${lens.ink}"><div class="gt-index-n">${indexNum(card.n)}</div>` +
    glyphSvg(lens.glyph, { color: lens.ink, size: 6.4, strokeWidth: 2.6 }) +
    `</div>` +
    `<div class="gt-hero">${glyphSvg(lens.glyph, { color: lens.ink, size: 15, strokeWidth: 2.3 })}</div>` +
    `<div class="gt-body gt-fit" data-part="body">` +
    `<p class="gt-label">${typeset(lens.name)}</p>` +
    `<h3 class="gt-title">${noWidow(typeset(card.title))}</h3>` +
    `<p class="gt-prompt">${noWidow(typeset(card.prompt))}</p>` +
    `<p class="gt-name"><b>Name:</b> ${name}</p>` +
    `<p class="gt-foot gt-fit" data-part="foot"><b>${code}</b><span>Feeds: ${noWidow(typeset(lens.landsOn))}</span></p>` +
    `</div>` +
    `<div class="gt-corner"><div class="gt-corner-n">${indexNum(card.n)}</div>${glyphSvg(lens.glyph, { color: C.darkBlue, size: 4.2, strokeWidth: 2.8 })}</div>`;
  return frame({
    w: CARD.widthMm,
    h: CARD.heightMm,
    bleed: o.bleed,
    corners: o.corners,
    classes: ["gt-card--number", `gt-lens-${lens.id}`, o.className],
    attrs: `data-card="${code}" data-kind="number" ${o.attrs || ""}`.trim(),
    art: topField(CARD.widthMm, o.bleed, FIELD_H, lens.color),
    inner,
  });
}

function actionFace(d, game, o) {
  const a = game.actions.find((x) => x.id === d.actionId);
  if (!a) throw new Error(`cardFaceHtml: unknown action "${d.actionId}"`);
  const inner =
    `<div class="gt-index">${glyphSvg(a.glyph, { color: C.white, size: 7, strokeWidth: 2.6 })}</div>` +
    `<div class="gt-hero">${glyphSvg(a.glyph, { color: C.white, size: 15, strokeWidth: 2.3 })}</div>` +
    `<h3 class="gt-action-name gt-fit" data-part="name">${typeset(a.name)}</h3>` +
    `<div class="gt-body gt-fit" data-part="body">` +
    `<p class="gt-effect">${noWidow(typeset(a.effect))}</p>` +
    `<p class="gt-move">${noWidow(typeset(a.move))}</p>` +
    `</div>` +
    `<div class="gt-corner">${glyphSvg(a.glyph, { color: C.darkBlue, size: 4.6, strokeWidth: 2.8 })}</div>`;
  return frame({
    w: CARD.widthMm,
    h: CARD.heightMm,
    bleed: o.bleed,
    corners: o.corners,
    classes: ["gt-card--action", `gt-action-${a.id}`, o.className],
    attrs: `data-card="${a.id}" data-kind="action" ${o.attrs || ""}`.trim(),
    art: topField(CARD.widthMm, o.bleed, FIELD_H, C.darkBlue),
    inner,
  });
}

function tile(lens, sizeMm, glyphMm) {
  return `<span class="gt-tile" style="width:${mm(sizeMm)};height:${mm(sizeMm)};background:${lens.color}">${glyphSvg(lens.glyph, {
    color: lens.ink,
    size: glyphMm,
    strokeWidth: 2.7,
  })}</span>`;
}

function lensKeyFace(d, game, o) {
  const k = game.specialCards.lensKey;
  const rows = game.lenses
    .map(
      (l) =>
        `<li class="gt-key-row">${tile(l, 7.6, 4.8)}<div class="gt-key-text"><p class="gt-key-name">${typeset(l.name)}</p>` +
        `<p class="gt-key-q">${noWidow(typeset(l.question))}</p></div></li>`,
    )
    .join("");
  const inner =
    `<div class="gt-body gt-fit" data-part="body">` +
    `<h3 class="gt-key-title">${typeset(k.title)}</h3>` +
    `<ul class="gt-key-rows">${rows}</ul>` +
    `<p class="gt-key-intro">${noWidow(typeset(k.intro))}</p>` +
    `<p class="gt-key-footer">${typeset(k.footer)}</p>` +
    `</div>`;
  return frame({
    w: CARD.widthMm,
    h: CARD.heightMm,
    bleed: o.bleed,
    corners: o.corners,
    classes: ["gt-card--lenskey", o.className],
    attrs: `data-card="lens-key" data-kind="lensKey" ${o.attrs || ""}`.trim(),
    inner,
  });
}

/** HTML for a poker-card face: descriptor.kind 'number' | 'action' | 'lensKey'. */
export function cardFaceHtml(descriptor, game, opts = {}) {
  const o = { bleed: 0, corners: "square", className: "", attrs: "", ...opts };
  switch (descriptor.kind) {
    case "number":
      return numberFace(descriptor, game, o);
    case "action":
      return actionFace(descriptor, game, o);
    case "lensKey":
      return lensKeyFace(descriptor, game, o);
    case "challenge":
    case "table":
    case "rules":
      throw new Error(`cardFaceHtml: "${descriptor.kind}" is a jumbo card; use jumboFaceHtml(kind, side, game, opts)`);
    default:
      throw new Error(`cardFaceHtml: unknown descriptor kind "${descriptor.kind}"`);
  }
}

/** HTML for the shared poker-card back (identical for every poker card). */
export function cardBackHtml(game, opts = {}) {
  const o = { bleed: 0, corners: "square", className: "", attrs: "", ...opts };
  const b = o.bleed;
  const W = CARD.widthMm + 2 * b;
  const word = game.specialCards.back.wordmark;
  const mark = word.endsWith(".") ? `${typeset(word.slice(0, -1))}<span class="gt-stop">.</span>` : typeset(word);
  const markHtml = mark.replace(/ /, "<br>");
  // Two nested sails, cropped by the top and left edges: Capgemini Blue, then Light Blue.
  const art =
    `<path d="${sailPath(0, 0, W * 0.9, b + 44, { rightAt: 0.5 })}" fill="${C.capBlue}"/>` +
    `<path d="${sailPath(0, 0, W * 0.46, b + 21.5, { rightAt: 0.5 })}" fill="${C.lightBlue}"/>`;
  const inner =
    `<p class="gt-back-mark">${markHtml}</p>` +
    `<p class="gt-back-line">${noWidow(typeset(game.specialCards.back.line))}</p>` +
    `<div class="gt-lockup" role="img" aria-label="Sogeti, part of Capgemini"></div>`;
  return frame({
    w: CARD.widthMm,
    h: CARD.heightMm,
    bleed: b,
    corners: o.corners,
    classes: ["gt-card--back", o.className],
    attrs: `data-card="back" data-kind="back" ${o.attrs || ""}`.trim(),
    art,
    inner,
  });
}

// ---------------------------------------------------------------- jumbo faces

const JFIELD = { challenge: 37, table: 33, tableBack: 40 }; // jumbo header depth at the left edge (mm)

function writeLines(lines, fills = []) {
  return lines
    .map((line, i) => {
      const parts = line.text.split("___");
      const blanks = parts.length - 1;
      const fill = fills[i];
      const vals = Array.isArray(fill) ? fill : fill == null || fill === "" ? [] : [fill];
      const rows = [];
      for (let k = 0; k < blanks; k++) {
        const lead = parts[k].trim();
        const tail = k === blanks - 1 ? parts[k + 1].trim() : "";
        const v = vals[k];
        // A filled blank takes a punctuation-only tail ("___.") inline, so a wrapped answer does not leave
        // a lone full stop at the far end of the row, and an answer that already ends with it is not doubled.
        const inlineTail = Boolean(v) && /^[.,;:!?]+$/.test(tail);
        const text = v ? typeset(v) + (inlineTail && !String(v).trim().endsWith(tail) ? typeset(tail) : "") : "";
        const blank = `<span class="gt-blank${tail && tail.length > 14 ? " gt-blank--short" : ""}">${text}</span>`;
        const tight = /^['\u2019.,;:!?]/.test(tail) ? " gt-wt--tight" : "";
        rows.push(
          `<div class="gt-wrow">${lead ? `<span class="gt-wt">${typeset(lead)}</span>` : ""}${blank}` +
            `${tail && !inlineTail ? `<span class="gt-wt${tight}">${typeset(tail)}</span>` : ""}</div>`,
        );
      }
      if (!blanks) rows.push(`<div class="gt-wrow"><span class="gt-wt">${typeset(line.text)}</span></div>`);
      // A pre-filled line drops its hint: the client's words replace the prompt.
      const hint = line.hint && !vals.length ? `<p class="gt-hint">${typeset(line.hint)}</p>` : "";
      return `<li class="gt-wline${vals.length ? " gt-wline--filled" : ""}">${rows.join("")}${hint}</li>`;
    })
    .join("");
}

function jumboFrame(game, o, { kind, side, color, eyebrow, title, guide, body, depth }) {
  const b = o.bleed;
  const inner =
    `<div class="gt-jhead gt-fit" data-part="head" style="height:${mm(depth - JUMBO.safeMm - 3)}">${eyebrow ? `<p class="gt-jeyebrow">${typeset(eyebrow)}</p>` : ""}` +
    `<h2 class="gt-jtitle">${typeset(title)}</h2>${guide ? `<p class="gt-jguide">${noWidow(typeset(guide))}</p>` : ""}</div>` +
    `<div class="gt-jbody gt-fit" data-part="body" style="top:${mm(depth + 5)}">${body}</div>`;
  return frame({
    w: JUMBO.widthMm,
    h: JUMBO.heightMm,
    bleed: b,
    corners: o.corners,
    classes: ["gt-card--jumbo", `gt-jumbo-${kind}`, `gt-jumbo--${side}`, o.className],
    attrs: `data-card="${kind}-${side}" data-kind="${kind}" ${o.attrs || ""}`.trim(),
    art: topField(JUMBO.widthMm, b, depth, color, 0.62),
    inner,
  });
}

const jfoot = (game, right) =>
  `<p class="gt-jfoot"><b>${typeset(game.game.name)}</b><span>${right ? typeset(right) : ""}</span></p>`;

/**
 * Jumbo card face (127 x 178 mm). kind 'challenge' | 'table' ('rules' alias); side 'front' | 'back'.
 * Challenge front = "Our challenge" write-on lines; back = "Our use case". Table front = How to play;
 * back = lens key with the specific test. opts.challenge pre-fills the Challenge card for client editions.
 */
export function jumboFaceHtml(kind, side, game, opts = {}) {
  const o = { bleed: 0, corners: "square", className: "", attrs: "", challenge: null, clientName: "", ...opts };
  const k = kind === "rules" ? "table" : kind;
  if (!["front", "back"].includes(side)) throw new Error(`jumboFaceHtml: side must be "front" or "back", got "${side}"`);
  const sc = game.specialCards;
  if (k === "challenge") {
    const spec = side === "front" ? sc.challenge : sc.challenge.back;
    const fills = (o.challenge && o.challenge[side]) || [];
    return jumboFrame(game, o, {
      kind: k,
      side,
      color: C.capBlue,
      depth: JFIELD.challenge + (o.clientName ? 5 : 0),
      eyebrow: o.clientName,
      title: spec.title,
      guide: spec.guidance,
      body: `<ol class="gt-wlines">${writeLines(spec.lines, fills)}</ol>` + jfoot(game, ""),
    });
  }
  if (k === "table") {
    if (side === "front") {
      const steps = game.rules.card
        .map((t, i) => `<li class="gt-step"><span class="gt-step-n">${i + 1}</span><p class="gt-step-t">${noWidow(typeset(t))}</p></li>`)
        .join("");
      return jumboFrame(game, o, {
        kind: k,
        side,
        color: C.darkBlue,
        depth: JFIELD.table,
        title: sc.rules.title,
        guide: "",
        body: `<p class="gt-setup">${noWidow(typeset(game.rules.setup))}</p><ol class="gt-steps">${steps}</ol>` + jfoot(game, game.game.tagline),
      });
    }
    const rows = game.lenses
      .map(
        (l) =>
          `<li class="gt-jkey-row">${tile(l, 12.5, 7.8)}<div><p class="gt-jkey-name">${typeset(l.name)}</p>` +
          `<p class="gt-jkey-q">${typeset(l.question)}</p></div></li>`,
      )
      .join("");
    return jumboFrame(game, o, {
      kind: k,
      side,
      color: C.darkBlue,
      depth: JFIELD.tableBack,
      title: sc.lensKey.title,
      guide: "",
      body:
        `<ul class="gt-jkey">${rows}</ul>` +
        `<p class="gt-jkey-intro">${noWidow(typeset(sc.lensKey.intro))}</p>` +
        `<p class="gt-jkey-footer">${typeset(sc.lensKey.footer)}</p>` +
        jfoot(game, game.game.tagline),
    });
  }
  throw new Error(`jumboFaceHtml: unknown jumbo kind "${kind}" (use "challenge" or "table")`);
}

// ---------------------------------------------------------------- overflow probe (runs in the browser)

/**
 * Browser-side check. Pass the function itself to Playwright: `await page.evaluate(measureOverflow)`.
 * Returns one entry per `.gt-fit` box whose content is larger than the box (0.5 px tolerance).
 */
export function measureOverflow(root) {
  const scope = root || document;
  const out = [];
  scope.querySelectorAll(".gt-fit").forEach((el) => {
    const card = el.closest("[data-card]");
    const oy = el.scrollHeight - el.clientHeight;
    const ox = el.scrollWidth - el.clientWidth;
    let over = oy > 0.5 || ox > 0.5;
    // Also catch children that spill past the box bottom without changing scrollHeight (absolute layouts).
    const box = el.getBoundingClientRect();
    el.querySelectorAll("*").forEach((c) => {
      const r = c.getBoundingClientRect();
      if (r.height && (r.bottom > box.bottom + 0.5 || r.right > box.right + 0.5)) over = true;
    });
    if (over) out.push({ card: card ? card.getAttribute("data-card") : null, part: el.getAttribute("data-part") || el.className, overflowX: ox, overflowY: oy });
  });
  return out;
}
