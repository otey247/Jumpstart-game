// Ground Truth — content loader and deck model (FOUNDATION).
//
// API summary (all functions are pure except loadGame, which reads files and runs python3):
//
//   GAME_DIR, DEFAULT_GAME_PATH, DEFAULT_SCHEMA_PATH          absolute paths (strings)
//   loadGame(path?, { schemaPath?, validate = true }?) -> game
//       Reads the JSON, validates it against ground-truth-cards.schema.json with a
//       `python3 -c` jsonschema subprocess, then runs cross-reference checks (anchor codes,
//       session lens ids, action counts, harvest mapping). Throws a GameValidationError
//       whose message lists every problem as "<json path>: <message>".
//   validateGame(game, { schemaPath? }) -> string[]          problems (empty when valid)
//   lensById(game, id) -> lens            lensByCode(game, 'W') -> lens
//   actionById(game, id) -> action        sessionById(game, id) -> sessionDeck
//   cardCode(lensOrCode, n) -> 'W1'       parseCardCode('O10') -> { code:'O', n:10 } | null
//   cardByCode(game, 'F4') -> { lens, card } | null
//   allCardCodes(game) -> ['W1', ..., 'O10']   (JSON lens order, n ascending)
//   numberDescriptor(game, lensId, n) / actionDescriptor(actionId, copy?) / lensKeyDescriptor(copy?)
//   challengeDescriptor() / tableDescriptor()                 jumbo descriptors
//   GameValidationError (.problems: string[])
//   sessionDeck(game, sessionId | 'full', { includeSpecial = false }?) -> CardDescriptor[]
//       Play cards for one session: numbered cards of the session's lenses (lens order,
//       1..10) then action cards per session.actionCounts (falls back to action.count;
//       none when includeActions is false). includeSpecial appends lensKey, challenge, table.
//   printManifest(game, { decks = 1 }?) -> PrintManifest      (see typedef below)
//   describeCard(game, descriptor) -> 'W4 Workflow 4: The unofficial step'   (for logs/lists)
//
// CardDescriptor (plain JSON, safe to serialize into the app):
//   { kind:'number', key:'W4', code:'W4', lensId:'workflow', n:4 }
//   { kind:'action', key:'switch-lens#1', actionId:'switch-lens', copy:1 }
//   { kind:'lensKey', key:'lens-key#1', copy:1 }
//   { kind:'challenge', key:'challenge', jumbo:true }     (jumbo, two sides: front/back)
//   { kind:'table',     key:'table',     jumbo:true }     (jumbo Table card: How to play / lens key)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GAME_DIR = path.resolve(HERE, "..", "..");
export const DEFAULT_GAME_PATH = path.join(GAME_DIR, "ground-truth-cards.json");
export const DEFAULT_SCHEMA_PATH = path.join(GAME_DIR, "ground-truth-cards.schema.json");

export class GameValidationError extends Error {
  constructor(file, problems) {
    super(`Ground Truth content is invalid (${file}):\n  - ${problems.join("\n  - ")}`);
    this.name = "GameValidationError";
    this.problems = problems;
  }
}

const PY_VALIDATE = `
import json, sys
try:
    import jsonschema
except ImportError:
    print(json.dumps({"fatal": "python3 module 'jsonschema' is not installed (pip install jsonschema)"})); sys.exit(0)
schema = json.load(open(sys.argv[1], encoding="utf-8"))
data = json.load(sys.stdin)
v = jsonschema.Draft202012Validator(schema)
out = []
for e in sorted(v.iter_errors(data), key=lambda e: [str(p) for p in e.absolute_path]):
    p = "$" + "".join("[%d]" % x if isinstance(x, int) else "." + str(x) for x in e.absolute_path)
    msg = e.message if len(e.message) < 160 else e.message[:157] + "..."
    out.append(p + ": " + msg)
print(json.dumps({"errors": out}))
`;

function schemaProblems(game, schemaPath) {
  const r = spawnSync("python3", ["-c", PY_VALIDATE, schemaPath], {
    input: JSON.stringify(game),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) {
    return [`could not run python3 for schema validation (${r.error.message}); install Python 3 and the jsonschema package (pip install jsonschema)`];
  }
  if (r.status !== 0) {
    return [`schema validation subprocess failed: ${(r.stderr || "").trim().split("\n").pop()}`];
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return [`schema validation produced unreadable output: ${r.stdout.slice(0, 200)}`];
  }
  if (parsed.fatal) return [parsed.fatal];
  return parsed.errors;
}

function crossRefProblems(game) {
  const out = [];
  const lensIds = new Set(game.lenses.map((l) => l.id));
  const actionIds = new Set(game.actions.map((a) => a.id));
  const codes = new Set();
  game.lenses.forEach((lens, i) => {
    if (codes.has(lens.code)) out.push(`$.lenses[${i}].code: duplicate lens code ${lens.code}`);
    codes.add(lens.code);
    const ns = lens.cards.map((c) => c.n).sort((a, b) => a - b).join(",");
    if (ns !== "1,2,3,4,5,6,7,8,9,10") out.push(`$.lenses[${i}].cards: numbers must be exactly 1..10 (got ${ns})`);
  });
  if (lensIds.size !== game.lenses.length) out.push("$.lenses: duplicate lens id");
  if (actionIds.size !== game.actions.length) out.push("$.actions: duplicate action id");
  const valid = new Set(allCardCodes(game));
  const entryTypes = new Set(game.companion.entryTypes.map((e) => e.id));
  game.actions.forEach((a, i) => {
    if (!entryTypes.has(a.logsAs)) out.push(`$.actions[${i}].logsAs: unknown entry type ${a.logsAs}`);
  });
  game.sessionDecks.forEach((s, i) => {
    s.lenses.forEach((id) => lensIds.has(id) || out.push(`$.sessionDecks[${i}].lenses: unknown lens ${id}`));
    Object.keys(s.actionCounts || {}).forEach(
      (id) => actionIds.has(id) || out.push(`$.sessionDecks[${i}].actionCounts: unknown action ${id}`),
    );
    s.anchors.forEach((c) => {
      if (!valid.has(c)) out.push(`$.sessionDecks[${i}].anchors: unknown card code ${c}`);
      else if (!s.lenses.includes(lensByCode(game, c[0]).id))
        out.push(`$.sessionDecks[${i}].anchors: ${c} is not in this session's lenses`);
    });
    (s.games || []).forEach((g, j) =>
      g.lenses.forEach((id) => s.lenses.includes(id) || out.push(`$.sessionDecks[${i}].games[${j}]: lens ${id} not in session`)),
    );
    if (s.callTimeAtMinute >= s.roundMinutes) out.push(`$.sessionDecks[${i}].callTimeAtMinute: must be before roundMinutes`);
  });
  const mapped = new Set(game.harvest.mapping.map((m) => m.lens));
  lensIds.forEach((id) => mapped.has(id) || out.push(`$.harvest.mapping: no entry for lens ${id}`));
  const pr = game.game.printRun.pokerCards;
  const actionTotal = game.actions.reduce((s, a) => s + a.count, 0);
  if (pr.actions !== actionTotal) out.push(`$.game.printRun.pokerCards.actions: ${pr.actions} but actions[].count sums to ${actionTotal}`);
  if (pr.lensKey !== game.specialCards.lensKey.pokerCopies)
    out.push(`$.game.printRun.pokerCards.lensKey: ${pr.lensKey} but specialCards.lensKey.pokerCopies is ${game.specialCards.lensKey.pokerCopies}`);
  if (pr.total !== pr.numbered + pr.actions + pr.lensKey) out.push("$.game.printRun.pokerCards.total: does not equal numbered + actions + lensKey");
  if (pr.sheetsOf9 !== Math.ceil(pr.total / 9)) out.push(`$.game.printRun.pokerCards.sheetsOf9: expected ${Math.ceil(pr.total / 9)}`);
  return out;
}

/** Validate an already-parsed game object. Returns a list of problems (empty = valid). */
export function validateGame(game, { schemaPath = DEFAULT_SCHEMA_PATH } = {}) {
  const problems = schemaProblems(game, schemaPath);
  if (problems.length) return problems; // cross-refs assume the shape is right
  return crossRefProblems(game);
}

/** Read, validate, and return the game content. Throws GameValidationError on any problem. */
export function loadGame(file = DEFAULT_GAME_PATH, { schemaPath = DEFAULT_SCHEMA_PATH, validate = true } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new GameValidationError(file, [`cannot read file: ${e.message}`]);
  }
  let game;
  try {
    game = JSON.parse(raw);
  } catch (e) {
    throw new GameValidationError(file, [`not valid JSON: ${e.message}`]);
  }
  if (validate) {
    const problems = validateGame(game, { schemaPath });
    if (problems.length) throw new GameValidationError(file, problems);
  }
  return game;
}

// ---------------------------------------------------------------- lookups

function need(value, what) {
  if (value === undefined || value === null) throw new Error(`Ground Truth: unknown ${what}`);
  return value;
}
export const lensById = (game, id) => need(game.lenses.find((l) => l.id === id), `lens id "${id}"`);
export const lensByCode = (game, code) => need(game.lenses.find((l) => l.code === code), `lens code "${code}"`);
export const actionById = (game, id) => need(game.actions.find((a) => a.id === id), `action id "${id}"`);
export const sessionById = (game, id) => need(game.sessionDecks.find((s) => s.id === id), `session deck "${id}"`);

// ---------------------------------------------------------------- card codes

/** cardCode('W', 4) or cardCode(lensObject, 4) -> 'W4' */
export function cardCode(lensOrCode, n) {
  const code = typeof lensOrCode === "string" ? lensOrCode : lensOrCode.code;
  return `${code}${n}`;
}
/** 'O10' -> { code:'O', n:10 }; anything else -> null */
export function parseCardCode(s) {
  const m = /^([WFDPVO])(10|[1-9])$/.exec(String(s).trim().toUpperCase());
  return m ? { code: m[1], n: Number(m[2]) } : null;
}
export function cardByCode(game, s) {
  const p = parseCardCode(s);
  if (!p) return null;
  const lens = game.lenses.find((l) => l.code === p.code);
  const card = lens && lens.cards.find((c) => c.n === p.n);
  return card ? { lens, card } : null;
}
export function allCardCodes(game) {
  return game.lenses.flatMap((l) => [...l.cards].sort((a, b) => a.n - b.n).map((c) => cardCode(l, c.n)));
}

// ---------------------------------------------------------------- descriptors

export function numberDescriptor(game, lensId, n) {
  const lens = lensById(game, lensId);
  need(lens.cards.find((c) => c.n === n), `card ${lens.code}${n}`);
  const code = cardCode(lens, n);
  return { kind: "number", key: code, code, lensId: lens.id, n };
}
export const actionDescriptor = (actionId, copy = 1) => ({ kind: "action", key: `${actionId}#${copy}`, actionId, copy });
export const lensKeyDescriptor = (copy = 1) => ({ kind: "lensKey", key: `lens-key#${copy}`, copy });
export const challengeDescriptor = () => ({ kind: "challenge", key: "challenge", jumbo: true });
export const tableDescriptor = () => ({ kind: "table", key: "table", jumbo: true });

function numberedFor(game, lensIds) {
  return lensIds.flatMap((id) => {
    const lens = lensById(game, id);
    return [...lens.cards].sort((a, b) => a.n - b.n).map((c) => numberDescriptor(game, id, c.n));
  });
}
function actionsFor(game, counts) {
  return game.actions.flatMap((a) => {
    const count = counts ? counts[a.id] ?? 0 : a.count;
    return Array.from({ length: count }, (_, i) => actionDescriptor(a.id, i + 1));
  });
}

/**
 * Ordered play cards for a session deck ('current-state' | 'use-cases' | 'deep-dive' | 'full').
 * Numbered cards first (session lens order, 1..10), then actions per actionCounts.
 */
export function sessionDeck(game, sessionId = "full", { includeSpecial = false } = {}) {
  const s = sessionById(game, sessionId);
  const cards = numberedFor(game, s.lenses);
  if (s.includeActions) cards.push(...actionsFor(game, s.actionCounts || null));
  if (includeSpecial) cards.push(lensKeyDescriptor(1), challengeDescriptor(), tableDescriptor());
  return cards;
}

/**
 * @typedef {Object} PrintManifest
 * @property {Object} poker
 * @property {CardDescriptor[]} poker.cards   flat print order, one entry per physical card (72 per deck)
 * @property {CardDescriptor[][]} poker.sheets  chunks of 9 (3 x 3), last sheet padded if ever needed
 * @property {{descriptor:CardDescriptor, qty:number}[]} poker.items  unique faces with quantities
 * @property {{numbered:number, actions:number, lensKey:number, padding:number, total:number, sheetsOf9:number}} poker.counts
 * @property {{kind:'challenge'|'table', descriptor:CardDescriptor, sides:['front','back'], qty:number,
 *             sizeMm:{width:number,height:number}, label:string}[]} jumbo
 * @property {{widthMm:number,heightMm:number}} cardSizeMm
 * @property {number} decks
 */
export function printManifest(game, { decks = 1 } = {}) {
  const numbered = numberedFor(game, game.lenses.map((l) => l.id));
  const actions = actionsFor(game, null);
  const keys = Array.from({ length: game.specialCards.lensKey.pokerCopies }, (_, i) => lensKeyDescriptor(i + 1));
  const one = [...numbered, ...actions, ...keys];
  const expected = game.game.printRun.pokerCards.total;
  if (one.length !== expected) {
    throw new Error(`printManifest: built ${one.length} poker cards per deck but game.printRun.pokerCards.total is ${expected}`);
  }
  // Pad to whole 3x3 sheets with extra lens key cards (none needed for the 72-card deck).
  const padding = (9 - (one.length % 9)) % 9;
  for (let i = 0; i < padding; i++) one.push({ ...lensKeyDescriptor(keys.length + i + 1), padding: true });
  const cards = [];
  for (let d = 1; d <= decks; d++) cards.push(...one.map((c) => (decks > 1 ? { ...c, deck: d } : c)));
  const sheets = [];
  for (let i = 0; i < cards.length; i += 9) sheets.push(cards.slice(i, i + 9));
  const qty = new Map();
  for (const c of one) {
    const k = c.kind === "action" ? `action:${c.actionId}` : c.kind === "lensKey" ? "lensKey" : c.key;
    const desc = c.kind === "action" ? actionDescriptor(c.actionId, 1) : c.kind === "lensKey" ? lensKeyDescriptor(1) : c;
    const prev = qty.get(k);
    qty.set(k, { descriptor: desc, qty: (prev ? prev.qty : 0) + decks });
  }
  const size = game.game.printRun.jumboSizeMm;
  return {
    decks,
    cardSizeMm: { ...game.game.cardSize },
    poker: {
      cards,
      sheets,
      items: [...qty.values()],
      counts: {
        numbered: numbered.length * decks,
        actions: actions.length * decks,
        lensKey: keys.length * decks,
        padding: padding * decks,
        total: cards.length,
        sheetsOf9: sheets.length,
      },
    },
    jumbo: [
      { kind: "challenge", descriptor: challengeDescriptor(), sides: ["front", "back"], qty: decks, sizeMm: { ...size },
        label: `${game.specialCards.challenge.title} / ${game.specialCards.challenge.back.title}` },
      { kind: "table", descriptor: tableDescriptor(), sides: ["front", "back"], qty: decks, sizeMm: { ...size },
        label: `${game.specialCards.rules.title} / ${game.specialCards.lensKey.title}` },
    ],
  };
}

/** Short human-readable label for a descriptor (lists, logs, test output). */
export function describeCard(game, d) {
  switch (d.kind) {
    case "number": {
      const lens = lensById(game, d.lensId);
      const card = lens.cards.find((c) => c.n === d.n);
      return `${d.code} ${lens.name} ${d.n}: ${card.title}`;
    }
    case "action":
      return `Action: ${actionById(game, d.actionId).name}`;
    case "lensKey":
      return `Lens key: ${game.specialCards.lensKey.title}`;
    case "challenge":
      return `Challenge card: ${game.specialCards.challenge.title} / ${game.specialCards.challenge.back.title}`;
    case "table":
    case "rules":
      return `Table card: ${game.specialCards.rules.title} / ${game.specialCards.lensKey.title}`;
    default:
      return `Unknown card kind ${d.kind}`;
  }
}
