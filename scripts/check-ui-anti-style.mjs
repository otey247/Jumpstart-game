#!/usr/bin/env node
// check-ui-anti-style.mjs  —  Sogeti design system anti-style gate
//
// Dependency-free static check that fails CI on banned UI anti-style patterns
// for Sogeti-branded frontends. It is the deterministic counterpart to the
// `references/anti-style.md` catalog: the same tells the catalog describes are
// flagged here so they cannot reach the build.
//
// It complements (does not duplicate) `_adherence.oxlintrc.json`, which governs
// TOKEN discipline (raw hex, raw px, non-Ubuntu fonts, component props). This
// script governs VISUAL PATTERNS (pastel fills, accent rails, decorative chips,
// callout boxes, alpha fills, gradient backgrounds) that no token rule can see.
//
// Usage:
//   node scripts/check-ui-anti-style.mjs                 # scans ./src
//   node scripts/check-ui-anti-style.mjs ui_kits slides  # scans the given roots
//   node scripts/check-ui-anti-style.mjs --strict out    # warnings fail too
//
// Suppress one file (a docs page quoting a banned pattern, a generated scaffold,
// a legacy file) by putting any of these markers near the top:
//   ui-anti-style:allow      @ds-adherence-ignore      sogeti-design:allow
// Suppress one finding (a scrim that seats text on a photograph, Light Blue text
// that does sit on Dark Blue) with a comment on the same line or the line above:
//   sogeti-design:allow-line <reason>
// Prefer fixing over suppressing. Exits 1 if any violation is found, 0 otherwise.
// Warnings are contrast questions the gate cannot settle statically; they are
// listed but do not fail the run unless --strict is passed.
//
// `evals/fixtures/` directories are skipped: they hold deliberately off-brand
// inputs for the skill's evals. A marker inside a fixture would travel into the
// model's rewrite and exempt the very output the eval is meant to gate.

import fs from "node:fs";
import path from "node:path";

const ARGS = process.argv.slice(2);
const FLAGS = ARGS.filter((arg) => arg.startsWith("--"));
const ROOTS = ARGS.filter((arg) => !arg.startsWith("--"));
const UNKNOWN_FLAGS = FLAGS.filter((flag) => flag !== "--strict");
if (UNKNOWN_FLAGS.length) {
  console.error(`Unknown option: ${UNKNOWN_FLAGS.join(", ")}\nUsage: check-ui-anti-style.mjs [--strict] [root ...]`);
  process.exit(2);
}
const STRICT = FLAGS.includes("--strict");
const SCAN = ROOTS.length ? ROOTS : ["src"];
const EXTENSIONS = new Set([
  ".tsx", ".jsx", ".ts", ".js", ".mjs", ".cjs",
  ".html", ".htm", ".css", ".scss",
  ".vue", ".svelte", ".astro", ".mdx",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "out", "coverage"]);

// Whole-file suppression markers. Shares `@ds-adherence-ignore` with the design
// system's existing token-adherence convention so both static gates use one idiom.
// The lookahead keeps the line-level marker below from exempting a whole file.
const FILE_ALLOW = /(?:ui-anti-style:allow|sogeti-design:allow)(?![\w-])|@ds-adherence-ignore/;
const LINE_ALLOW = /(?:ui-anti-style|sogeti-design):allow-line\b/;

// Semantic color families. The Sogeti palette carries meaning through brand
// tokens (var(--sg-*)); a Tailwind semantic-family utility used as a surface
// fill is an off-brand "generic SaaS" tell. Neutral families and the brand's
// own var() tokens are allowed and are not listed here.
const FAMILIES =
  "red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";

const DETECTORS = [
  { name: "tinted semantic background", re: new RegExp(`\\bbg-(?:${FAMILIES})-(?:50|100)\\b`) },
  { name: "alpha-fill tinted surface", re: new RegExp(`\\b(?:bg|border|ring)-(?:${FAMILIES})-\\d{2,3}/(?:5|10|15|20|25)\\b`) },
  { name: "colored accent rail", re: new RegExp(`\\bborder-(?:l|r|t|b)-(?:${FAMILIES})-\\d{2,3}\\b`) },
  { name: "gradient background", re: /\bbg-(?:(?:gradient|linear)-to-(?:t|tr|r|br|b|bl|l|tl)|radial|conic)\b/ },
];

// Callout / admonition / status-card class names — but only as an actual class
// (a CSS selector `.callout {` or a class/className attribute value), not as a
// bare word in prose or a code comment. Matching the word anywhere produced
// false positives on comments like "on-brand warning callout".
const CALLOUT_WORDS =
  "callout|admonition|note-box|notebox|status-card|approval-card|workflow-tile|accent-border|accent-rail|side-rail|badge-pill|semantic-chip";
const CALLOUT_SELECTOR = new RegExp(`\\.(?:${CALLOUT_WORDS})\\b`, "i");
const CALLOUT_CLASSATTR = new RegExp(`class(?:Name)?\\s*=\\s*["'\`][^"'\`]*\\b(?:${CALLOUT_WORDS})\\b`, "i");

// Tailwind two-class accent rail: a directional width >= 2 plus a semantic border color.
const RAIL_WIDTH = /\bborder-(?:l|r|t|b)-(?:[2-9]|\d{2,})\b/;
const BORDER_COLOR = new RegExp(`\\bborder-(?:${FAMILIES})-\\d{2,3}\\b`);

// Decorative pill / status chip (Tailwind): rounded-full co-occurring with a
// tinted fill or an uppercase micro-label. `rounded-full` alone (avatars,
// toggles, icon buttons, dots) is fine, as is the Sogeti <Tag>/<Badge> component.
const ROUNDED_FULL = /\brounded-full\b/;
const UPPERCASE = /\buppercase\b/;
const TEXT_XS = /\btext-xs\b/;
const TINTED_BG = new RegExp(`\\bbg-(?:${FAMILIES})-(?:50|100)\\b`);

// Raw-CSS accent rail: a directional border of 3px or more in a real color. The
// Sogeti brand explicitly forbids the colored side-stripe on cards ("No colored
// left-border accents — off-brand"); a thick directional border in a hex / rgb /
// hsl / var() color is that stripe. Excluded: 1px/2px borders (ordinary dividers
// and active-state emphasis) and `transparent` / `inherit` / `currentColor` /
// `none` (layout spacers, e.g. a transparent rail reserved for a hover state).
// Detected in raw CSS and JSX inline styles
// (border-left: 4px solid #22c55e  /  borderLeft: "3px solid var(--status-warning)").
const CSS_RAIL = /\bborder-?(?:left|right|top|bottom)\s*:\s*["']?\s*(?:[3-9]|\d{2,})(?:\.\d+)?px\s+solid\s+(?!transparent\b|inherit\b|currentcolor\b|none\b)(?:#|rgb|hsl|var\()/i;

// ---------------------------------------------------------------------------
// Declaration-level detectors. The patterns below cannot be judged from one
// line: a rail drawn as a positioned block is four declarations that only mean
// "rail" together, and a hand-written rule spreads them over several lines. So
// each declaration block (a CSS rule body, a JS style object, an inline `style`
// attribute) is parsed into property/value pairs and judged as a unit.
// ---------------------------------------------------------------------------

// Rail drawn as a block: a positioned element 3-16px thick that spans the full
// height or width of its container in a brand or status color. Same tell as the
// border stripe, built without a border. Neutral fills are left alone (a grey
// progress track or divider is not an accent).
const RAIL_MIN = 3;
const RAIL_MAX = 16;
const POSITIONED = /^(?:absolute|fixed|sticky)$/;
const FULL_SPAN = /^(?:100%|100[sdl]?v[hw])$/;
const LENGTH = /^(-?\d*\.?\d+)(px|rem|em)?$/;
const ZERO = /^0(?:px|%|rem|em)?$/;
const COLOR_VALUE = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\bvar\(/i;
const NEUTRAL_TOKEN = /var\(--(?:sg-grey|sg-white|border-(?:subtle|strong)|surface-|color-bg(?:-subtle)?\s*[,)])/i;
const NEUTRAL_WORD = /^(?:#fff(?:fff)?|#000(?:000)?|white|black|transparent|none|inherit|initial|unset|currentcolor)$/i;

// Light Blue as a text color. It reads on Dark Blue only (2.3:1 on white, 3.1:1
// on Capgemini Blue), and the surface under a piece of text is usually set on
// an ancestor the gate cannot see, so this is a warning to check by eye. It is
// skipped when the same block sets a Dark Blue background.
const LIGHT_BLUE = /var\(--(?:sg-light-blue|sg-vibrant(?:-legacy)?|sg-blue-400|status-info)\s*[,)]|#1DB8F2\b|#12ABDB\b/i;
const DARK_SURFACE = /var\(--(?:sg-dark-blue|sg-dark-[789]00|sg-blue-900|color-bg-invert)\s*[,)]|#121A38\b|#090D1C\b|#002B55\b/i;
const LIGHT_BLUE_UTILITY = /\btext-\[(?:#1DB8F2|#12ABDB|var\(--sg-(?:light-blue|vibrant)\))\]/i;

const GRADIENT = /\b(?:repeating-)?(?:linear|radial|conic)-gradient\(/i;
const NEXT_KEY = /^\s*["'`]?[A-Za-z][\w-]*["'`]?\s*:/;
const DECLARATION = /^\s*["'`]?([A-Za-z][\w-]*)["'`]?\s*:\s*([\s\S]*?)\s*$/;

const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).toLowerCase();
const cleanValue = (value) =>
  value.replace(/!important\s*$/i, "").trim().replace(/^(["'`])([\s\S]*)\1$/, "$2").trim();

// Split a block into declarations. `;` always separates; `,` separates only
// when a new `key:` follows, which is how a JS style object is written without
// breaking apart CSS values such as `url(a), linear-gradient(b, c)`.
function splitDeclarations(body) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  const push = (end) => {
    const raw = body.slice(start, end);
    const match = DECLARATION.exec(raw);
    if (match) out.push({ key: kebab(match[1]), value: cleanValue(match[2]), offset: start + raw.search(/\S/) });
    start = end + 1;
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\n") quote = null;
    if (quote) {
      if (ch === quote && body[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ";" || (ch === "," && NEXT_KEY.test(body.slice(i + 1, i + 80))))) push(i);
  }
  push(body.length);
  return out;
}

// Every declaration block in a file as { start, body }, where `body` keeps the
// file's offsets: comments and nested blocks are blanked rather than removed.
function declarationBlocks(text) {
  const chars = [...text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))];
  const blocks = [];
  const stack = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "{") stack.push(i);
    else if (chars[i] === "}" && stack.length) {
      const open = stack.pop();
      blocks.push({ start: open + 1, body: chars.slice(open + 1, i).join("") });
      for (let j = open; j <= i; j++) if (chars[j] !== "\n") chars[j] = " ";
    }
  }
  for (const match of text.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const body = match[1] ?? match[2];
    blocks.push({ start: match.index + match[0].length - body.length - 1, body });
  }
  return blocks;
}

function lengthPx(decl) {
  const match = decl && LENGTH.exec(decl.value);
  if (!match) return null;
  return parseFloat(match[1]) * (match[2] === "rem" || match[2] === "em" ? 16 : 1);
}

function isNeutral(value) {
  if (NEUTRAL_WORD.test(value) || NEUTRAL_TOKEN.test(value)) return true;
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (!hex) return false;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16));
  return Math.max(r, g, b) - Math.min(r, g, b) <= 12;
}

function blockRail(decls) {
  const position = decls.get("position");
  const fill = decls.get("background-color") || decls.get("background");
  if (!position || !POSITIONED.test(position.value)) return null;
  if (!fill || !COLOR_VALUE.test(fill.value) || isNeutral(fill.value)) return null;

  const inset = decls.get("inset")?.value.split(/\s+/) ?? [];
  const edge = (name, index) => decls.get(name)?.value ?? inset[index] ?? inset[index % 2] ?? inset[0];
  const pinned = (a, b) => ZERO.test(edge(...a) ?? "") && ZERO.test(edge(...b) ?? "");
  const thin = (decl) => {
    const size = lengthPx(decl);
    return size !== null && size >= RAIL_MIN && size <= RAIL_MAX;
  };
  const width = decls.get("width");
  const height = decls.get("height");
  const fullHeight = (height && FULL_SPAN.test(height.value)) || pinned(["top", 0], ["bottom", 2]);
  const fullWidth = (width && FULL_SPAN.test(width.value)) || pinned(["left", 3], ["right", 1]);
  if (thin(width) && fullHeight) return width;
  if (thin(height) && fullWidth) return height;
  return null;
}

// The alpha of the first translucent color in a value, or null when every
// color is opaque. Fully transparent (alpha 0) is not a fill and returns null.
function translucentAlpha(value) {
  for (const match of value.matchAll(/\b(?:rgba?|hsla?)\(/gi)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (end < value.length && depth) {
      if (value[end] === "(") depth++;
      else if (value[end] === ")") depth--;
      end++;
    }
    const inner = value.slice(match.index + match[0].length, end - 1);
    let alpha = null;
    if (inner.includes("/")) alpha = inner.slice(inner.lastIndexOf("/") + 1);
    else {
      const parts = inner.split(/,(?![^(]*\))/);
      if (parts.length === 4 || (parts.length === 2 && /var\(/.test(parts[0]))) alpha = parts[parts.length - 1];
    }
    if (alpha === null) continue;
    const number = parseFloat(alpha) / (alpha.trim().endsWith("%") ? 100 : 1);
    if (number > 0 && number < 1) return number;
  }
  const hex = /#(?:[0-9a-f]{6}([0-9a-f]{2})|[0-9a-f]{3}([0-9a-f]))\b/i.exec(value);
  if (hex) {
    const number = parseInt(hex[1] ?? hex[2] + hex[2], 16) / 255;
    if (number > 0 && number < 1) return number;
  }
  if (/\bcolor-mix\([\s\S]*?\btransparent\b/i.test(value)) return 0.5;
  return null;
}

// ---------------------------------------------------------------------------
// Focus ring kept on a selected control. The focus ring is drawn with an outline
// and a box-shadow (`:focus-visible { box-shadow: 0 0 0 2px <ink> }`), because
// Light Blue alone is under 3:1 on light surfaces. A rule that gives a selected,
// pressed, or current control its own box-shadow outranks `:focus-visible`, so
// the keyboard focus loses the dark ring exactly where focus and selection move
// together (a radio group, a tab). Every such rule needs a `:focus-visible`
// companion that sets both shadows.
// ---------------------------------------------------------------------------
const STYLESHEET = new Set([".css", ".scss"]);
const STATE = /\[aria-(?:checked|pressed|selected|expanded)\s*=\s*["']?true["']?\s*\]|\[aria-current(?:\s*=[^\]]*)?\]|:checked\b/;
const FOCUS = /:focus-visible\b/g;
const FUNCTIONAL = /:(?:has|not|is|where)\(/;

// Every style rule in a stylesheet as { selectors, body, offset }. Comments are
// blanked so offsets hold; a rule nested in an at-rule is read like any other.
function styleRules(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const rules = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const prelude = match[1];
    const start = match.index + (prelude.length - prelude.trimStart().length);
    if (prelude.trimStart().startsWith("@")) continue;
    rules.push({ selectors: splitSelectors(prelude), body: match[2], offset: start });
  }
  return rules;
}

function splitSelectors(prelude) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= prelude.length; i++) {
    const ch = prelude[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (i === prelude.length || (ch === "," && depth === 0)) {
      const selector = prelude.slice(from, i).replace(/\s+/g, " ").trim();
      if (selector) out.push(selector);
      from = i + 1;
    }
  }
  return out;
}

// The box-shadow a rule sets, or null when it sets none (or `none`).
function shadowOf(body) {
  const decl = splitDeclarations(body).filter((d) => d.key === "box-shadow").pop();
  return decl && !/^(?:none|unset|initial|inherit)$/i.test(decl.value) ? decl : null;
}

// The last compound of a selector: the element the rule styles.
function subjectOf(selector) {
  let depth = 0;
  for (let i = selector.length - 1; i >= 0; i--) {
    const ch = selector[i];
    if (ch === ")" || ch === "]") depth++;
    else if (ch === "(" || ch === "[") depth--;
    else if (depth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) return selector.slice(i + 1);
  }
  return selector;
}

// A selector without its functional pseudo-classes: `.a:has(input:checked)` -> `.a`.
function withoutFunctional(selector) {
  let out = "";
  for (let i = 0; i < selector.length; i++) {
    const rest = selector.slice(i);
    const open = /^:(?:has|not|is|where)\(/.exec(rest);
    if (!open) {
      out += selector[i];
      continue;
    }
    let depth = 1;
    let end = i + open[0].length;
    while (end < selector.length && depth) {
      if (selector[end] === "(") depth++;
      else if (selector[end] === ")") depth--;
      end++;
    }
    i = end - 1;
  }
  return out;
}

function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) return [];
      if (entry.name === "fixtures" && path.basename(dir) === "evals") return [];
      return walk(full);
    }
    return EXTENSIONS.has(path.extname(entry.name)) ? [full] : [];
  });
}

const files = SCAN.flatMap(walk);
const findings = [];
const warnings = [];

// Selectors that set a box-shadow on a focused element, across every stylesheet
// scanned: a state rule in one file can have its focus companion in another.
const focusShadows = new Set();
for (const file of files) {
  if (!STYLESHEET.has(path.extname(file))) continue;
  const text = fs.readFileSync(file, "utf8");
  if (FILE_ALLOW.test(text)) continue;
  for (const rule of styleRules(text)) {
    if (!shadowOf(rule.body)) continue;
    for (const selector of rule.selectors) if (selector.includes(":focus-visible")) focusShadows.add(selector);
  }
}
const focusCompanion = (selector) => {
  for (const focused of focusShadows) {
    if (focused.replace(FOCUS, "") === selector) return true;
    // A container that draws the ring for a control inside it (`:has(input:focus-visible)`).
    if (FUNCTIONAL.test(selector) && focused.startsWith(selector) && /:has\([^)]*:focus-visible/.test(focused)) return true;
  }
  return false;
};
// Whether a container draws the focus ring for a control inside it at all.
const ringOnContainer = (selector) => {
  const base = withoutFunctional(selector);
  for (const focused of focusShadows) {
    if (/:has\([^)]*:focus-visible/.test(focused) && withoutFunctional(focused) === base) return true;
  }
  return false;
};

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  if (FILE_ALLOW.test(text)) continue;
  const lines = text.split(/\r?\n/);

  const seen = new Set();
  const report = (list, line, name) => {
    const allowed = LINE_ALLOW.test(lines[line - 1] ?? "") || LINE_ALLOW.test(lines[line - 2] ?? "");
    if (allowed || seen.has(`${line}:${name}`)) return;
    seen.add(`${line}:${name}`);
    list.push({ file, line, name, text: (lines[line - 1] ?? "").trim() });
  };

  lines.forEach((line, i) => {
    for (const d of DETECTORS) {
      if (d.re.test(line)) report(findings, i + 1, d.name);
    }
    if (CALLOUT_SELECTOR.test(line) || CALLOUT_CLASSATTR.test(line)) {
      report(findings, i + 1, "callout / admonition class");
    }
    if (RAIL_WIDTH.test(line) && BORDER_COLOR.test(line)) {
      report(findings, i + 1, "colored accent rail");
    }
    if (CSS_RAIL.test(line)) {
      report(findings, i + 1, "colored accent rail (raw CSS)");
    }
    if (ROUNDED_FULL.test(line) && (TINTED_BG.test(line) || (UPPERCASE.test(line) && TEXT_XS.test(line)))) {
      report(findings, i + 1, "decorative pill / status chip");
    }
    if (LIGHT_BLUE_UTILITY.test(line)) {
      report(warnings, i + 1, "Light Blue text: confirm it sits on Dark Blue");
    }
  });

  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
  const lineAt = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };

  if (STYLESHEET.has(path.extname(file))) {
    for (const rule of styleRules(text)) {
      if (!shadowOf(rule.body)) continue;
      for (const selector of rule.selectors) {
        if (selector.includes(":focus")) continue;
        const subject = subjectOf(selector);
        if (!STATE.test(subject)) continue;
        // The state sits on the control itself, or on a container that draws the ring for the control inside it.
        const onControl = STATE.test(withoutFunctional(subject));
        if ((onControl || ringOnContainer(selector)) && !focusCompanion(selector)) {
          report(findings, lineAt(rule.offset), "selected-state box-shadow with no :focus-visible rule (it replaces the focus ring)");
        }
      }
    }
  }

  for (const block of declarationBlocks(text)) {
    const list = splitDeclarations(block.body);
    if (!list.length) continue;
    const decls = new Map(list.map((decl) => [decl.key, decl]));
    const at = (decl) => lineAt(block.start + decl.offset);

    const rail = blockRail(decls);
    if (rail) report(findings, at(rail), "colored accent rail (positioned block)");

    for (const decl of list) {
      if (decl.key === "background" || decl.key === "background-color" || decl.key === "background-image") {
        if (GRADIENT.test(decl.value)) report(findings, at(decl), "gradient background");
        else if (translucentAlpha(decl.value) !== null) report(findings, at(decl), "alpha-fill surface (raw CSS)");
      }
    }

    const color = decls.get("color");
    const surface = decls.get("background-color") || decls.get("background");
    if (color && LIGHT_BLUE.test(color.value) && !(surface && DARK_SURFACE.test(surface.value))) {
      report(warnings, at(color), "Light Blue text: confirm it sits on Dark Blue");
    }
  }
}

const byPosition = (a, b) => a.file.localeCompare(b.file) || a.line - b.line;

// Warnings use a different line shape from violations (`warn` prefix, round
// brackets) so tools that parse the `file:line  [name]` violation lines never
// read a warning as a failure.
if (warnings.length) {
  console.error(`Sogeti UI anti-style warnings to check by eye (${warnings.length}):\n`);
  for (const w of warnings.sort(byPosition)) {
    console.error(`  warn  ${w.file}:${w.line}  (${w.name})`);
    console.error(`    ${w.text.slice(0, 140)}`);
  }
  console.error(
    "\nLight Blue carries text only on Dark Blue: 2.3:1 on white, 2.1:1 on Cool Grey, 3.1:1 on Capgemini Blue.\n" +
    "Use Dark Blue or Capgemini Blue on light surfaces. Where the text does sit on Dark Blue, say so with\n" +
    "`sogeti-design:allow-line on Dark Blue` in a comment on that line or the line above.\n"
  );
}

if (findings.length) {
  console.error(`Sogeti UI anti-style violations found (${findings.length}):\n`);
  for (const f of findings.sort(byPosition)) {
    console.error(`  ${f.file}:${f.line}  [${f.name}]`);
    console.error(`    ${f.text.slice(0, 140)}`);
  }
  console.error(
    "\nReplace with Sogeti neutral surfaces (var(--surface-card) / var(--border-subtle) / var(--shadow-sm)),\n" +
    "solid brand-blue actions, the <Badge>/<Tag> components for status and labels, and meaning carried by\n" +
    "layout, typography, and iconography. See references/anti-style.md for the catalog and replacements.\n" +
    "A selected-state rule that sets box-shadow needs a twin with :focus-visible that sets its own shadow and\n" +
    "the focus ring's together, e.g. `box-shadow: inset 0 0 0 2px var(--ink), 0 0 0 2px var(--ink)`."
  );
  process.exit(1);
}

if (warnings.length && STRICT) {
  console.error(`Failing on ${warnings.length} warning(s) because --strict was passed.`);
  process.exit(1);
}

console.log(
  `No Sogeti UI anti-style violations found (${files.length} files scanned` +
  `${warnings.length ? `, ${warnings.length} warning(s) to check by eye` : ""}).`
);
