#!/usr/bin/env node
// Ground Truth — companion app renderer (TRACK C).
//
// Fills generator/templates/companion.html with:
//   - the embedded Ubuntu fonts (fontFaceCss {mode:'embed'})
//   - the shared card stylesheet (cardCss, lockup embedded)
//   - the game content the app needs (validated by loadGame)
//   - every card face pre-rendered by the ONE shared renderer (cardFaceHtml, cardBackHtml,
//     jumboFaceHtml), so cards in the app are the same markup and CSS as the print files
//   - the shared glyph set (glyphSvg) and the browser overflow probe (measureOverflow)
//   - an optional client preset (client name, date, Challenge card fills) for client editions
// and writes one self-contained file: app/ground-truth-companion.html (no network requests).
//
// API
//   buildCompanionHtml(game, { clientName?, date?, challenge?: { front?: Fill[], back?: Fill[] } }?) -> string
//       Fill per template line (same shape as jumboFaceHtml): null = blank, string = first blank,
//       string[] = each blank in order.
//   renderApp(opts?) -> { outFile, bytes, written: [outFile] }
//       opts: { gamePath?, game?, outFile?, appDir?, clientName?, client?, date?, challenge?, log? }.
//       Also accepts build.mjs's renderer context as is (game, appDir, clientName, challenge, log).
//       A client edition (any client name or Challenge fill) is never written over app/: without
//       outFile or appDir it goes to client-editions/<client-slug>/app/.
//   readChallengeFile(path) -> { clientName?, date?, challenge: { front, back } }
//       Accepts { front, back }, { challenge: { front, back } }, and optional client/clientName/date keys.
//       Each side is either a per-line array or, as in build.mjs --challenge-template, an object
//       keyed by the printed line ("Today, ___": "...").
//
// CLI
//   node generator/render-app.mjs [--out path.html] [--client "Name" --challenge-file path.json] [--date YYYY-MM-DD]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadGame, GAME_DIR, DEFAULT_GAME_PATH, numberDescriptor, actionDescriptor, lensKeyDescriptor } from "./lib/data.mjs";
import { fontFaceCss, cardCss, cardFaceHtml, cardBackHtml, jumboFaceHtml, glyphSvg, GLYPH_IDS, measureOverflow, CHALLENGE_FIT_STEPS, challengeFitCss } from "./lib/brand.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = path.join(HERE, "templates", "companion.html");
export const DEFAULT_APP_PATH = path.join(GAME_DIR, "app", "ground-truth-companion.html");

// Keys the app reads. editorial and designNotes are authoring notes and stay out of the app.
const APP_KEYS = ["game", "lenses", "actions", "specialCards", "rules", "sessionDecks", "harvest", "mat", "companion"];

/** JSON that is safe inside <script type="application/json">. */
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
}

/** Every card face the app shows, keyed the way the app looks them up. */
export function renderCardMap(game) {
  const opts = { corners: "round" };
  const cards = {};
  for (const lens of game.lenses) {
    for (const c of lens.cards) cards[`${lens.code}${c.n}`] = cardFaceHtml(numberDescriptor(game, lens.id, c.n), game, opts);
  }
  for (const a of game.actions) cards[a.id] = cardFaceHtml(actionDescriptor(a.id, 1), game, opts);
  cards["lens-key"] = cardFaceHtml(lensKeyDescriptor(1), game, opts);
  cards.back = cardBackHtml(game, opts);
  // Challenge card: blank write-on lines; the app fills the blanks in the browser exactly as
  // jumboFaceHtml does for client editions. The "-named" variants reserve the client-name eyebrow.
  for (const side of ["front", "back"]) {
    cards[`challenge-${side}`] = jumboFaceHtml("challenge", side, game, opts);
    cards[`challenge-${side}-named`] = jumboFaceHtml("challenge", side, game, { ...opts, clientName: "Client" });
    cards[`table-${side}`] = jumboFaceHtml("table", side, game, opts);
  }
  return cards;
}

export function renderGlyphMap() {
  return Object.fromEntries(GLYPH_IDS.map((id) => [id, glyphSvg(id, { size: "100%", strokeWidth: 2.6 })]));
}

function normalizePreset({ clientName, client, date, challenge } = {}) {
  const name = String(clientName ?? client ?? "").trim();
  const front = challenge && Array.isArray(challenge.front) ? challenge.front : null;
  const back = challenge && Array.isArray(challenge.back) ? challenge.back : null;
  if (!name && !front && !back) return null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`render-app: date must be YYYY-MM-DD, got "${date}"`);
  const preset = { clientName: name, date: date || "", challenge: { front: front || [], back: back || [] } };
  preset.id = "preset_" + crypto.createHash("sha256").update(JSON.stringify(preset)).digest("hex").slice(0, 16);
  return preset;
}

/** Read a client challenge file for a client edition. */
export function readChallengeFile(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`render-app: cannot read challenge file ${file}: ${e.message}`);
  }
  const ch = data.challenge && typeof data.challenge === "object" ? data.challenge : data;
  return { clientName: data.clientName ?? data.client, date: data.date, challenge: { front: ch.front, back: ch.back } };
}

const lineKey = (t) => String(t).replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();

/** Challenge fills keyed by the printed line ("Today, ___": "...") become per-line arrays. */
function fillsFor(lines, side) {
  if (!side || Array.isArray(side)) return side;
  if (typeof side !== "object") return null;
  const byKey = new Map(Object.entries(side).map(([k, v]) => [lineKey(k), v]));
  return lines.map((l) => (byKey.has(lineKey(l.text)) ? byKey.get(lineKey(l.text)) : null));
}

/** The finished single-file app as a string. */
export function buildCompanionHtml(game, presetOpts = {}) {
  const template = fs.readFileSync(TEMPLATE_PATH, "utf8");
  const data = Object.fromEntries(APP_KEYS.map((k) => [k, game[k]]));
  const ch = game.specialCards.challenge;
  const challenge = presetOpts.challenge
    ? { front: fillsFor(ch.lines, presetOpts.challenge.front), back: fillsFor(ch.back.lines, presetOpts.challenge.back) }
    : undefined;
  const preset = normalizePreset({ ...presetOpts, challenge });
  const fills = {
    "/*@@GT_FONT_CSS@@*/": fontFaceCss({ mode: "embed" }),
    "/*@@GT_CARD_CSS@@*/": `${cardCss({ assets: { mode: "embed" } })}\n${challengeFitCss}`,
    "/*@@GT_FIT_STEPS@@*/0": String(CHALLENGE_FIT_STEPS),
    "@@GT_DATA@@": scriptJson(data),
    "@@GT_CARDS@@": scriptJson(renderCardMap(game)),
    "@@GT_GLYPHS@@": scriptJson(renderGlyphMap()),
    "@@GT_PRESET@@": scriptJson(preset),
    "/*@@GT_MEASURE@@*/null": `(${measureOverflow.toString()})`,
    "@@GT_VERSION@@": String(game.game.version),
  };
  let html = template;
  for (const [token, value] of Object.entries(fills)) {
    const count = html.split(token).length - 1;
    if (count !== 1) throw new Error(`render-app: template placeholder ${token} found ${count} times (expected 1)`);
    html = html.replace(token, () => value);
  }
  const left = html.match(/@@GT_[A-Z_]+@@/);
  if (left) throw new Error(`render-app: unfilled placeholder ${left[0]}`);
  if (/\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(html) || /url\(\s*["']?(?:https?:)?\/\//i.test(html)) {
    throw new Error("render-app: the app must not reference network resources");
  }
  return html;
}

const APP_FILE = path.basename(DEFAULT_APP_PATH);
const slugify = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "client";

/** Build and write the app. Returns the path written and its size. */
export function renderApp(opts = {}) {
  const { gamePath = DEFAULT_GAME_PATH, game, appDir, date, challenge, log } = opts;
  const clientName = opts.clientName ?? (opts.client && typeof opts.client === "object" ? opts.client.name : opts.client) ?? undefined;
  const preset = { clientName, date, challenge };
  const isEdition = !!normalizePreset(preset);
  let outFile = opts.outFile || (appDir ? path.join(appDir, APP_FILE) : null);
  if (!outFile) outFile = isEdition ? path.join(GAME_DIR, "client-editions", slugify(clientName), "app", APP_FILE) : DEFAULT_APP_PATH;
  if (isEdition && path.resolve(outFile) === path.resolve(DEFAULT_APP_PATH)) {
    throw new Error("render-app: a client edition holds client content and must not overwrite app/ground-truth-companion.html; write it to client-editions/");
  }
  const g = game || loadGame(gamePath);
  const html = buildCompanionHtml(g, preset);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html);
  const bytes = Buffer.byteLength(html);
  if (typeof log === "function") log(`app: ${path.relative(process.cwd(), outFile) || outFile} (${(bytes / 1024).toFixed(0)} KB)`);
  return { outFile, bytes, written: [outFile] };
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`render-app: ${a} needs a value`);
      return v;
    };
    if (a === "--out") out.outFile = path.resolve(next());
    else if (a === "--client") out.clientName = next();
    else if (a === "--challenge-file") out.challengeFile = path.resolve(next());
    else if (a === "--date") out.date = next();
    else if (a === "--game") out.gamePath = path.resolve(next());
    else if (a === "-h" || a === "--help") out.help = true;
    else throw new Error(`render-app: unknown option ${a}`);
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log("Usage: node generator/render-app.mjs [--out file.html] [--client \"Name\" --challenge-file challenge.json] [--date YYYY-MM-DD] [--game cards.json]");
      process.exit(0);
    }
    let preset = { clientName: args.clientName, date: args.date };
    if (args.challengeFile) {
      const f = readChallengeFile(args.challengeFile);
      preset = { clientName: args.clientName ?? f.clientName, date: args.date ?? f.date, challenge: f.challenge };
    }
    const { outFile, bytes } = renderApp({ gamePath: args.gamePath, outFile: args.outFile, ...preset });
    console.log(`Companion app: ${path.relative(process.cwd(), outFile) || outFile} (${(bytes / 1024).toFixed(0)} KB)`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
