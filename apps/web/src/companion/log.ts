// Log, the in-room scribe's view: the card picker, the compose form, links, and the latest notes at the
// table, plus the suggestions inbox. Only tables this person can write are offered.

import {
  ACTION,
  ACTIONS,
  LABELS,
  LENS,
  LENS_TYPES,
  OUTCOMES,
  SESSION,
  TAGS,
  TYPES,
  ZONES,
  cardOf,
  isActionId,
  isEntryTypeId,
  isLensId,
  sessionCodes,
  str,
  typeset,
  type ActionId,
  type EntryTypeId,
  type Lens,
} from "@gt/content";
import { LIMITS, type Entry, type Table } from "@gt/model";
import { signInAgainHref } from "../app/auth.ts";
import {
  ALT,
  IC,
  bdi,
  byId,
  cardBackHtml,
  cardHtml,
  darkTile,
  esc,
  fieldValue,
  fmtTime,
  keepFocus,
  keyHint,
  lensTile,
  plain,
  plural,
  setFieldValue,
  zoneName,
  zoneTile,
} from "./dom.ts";
import {
  addEntry,
  entryCode,
  linkCandidates,
  linkLabel,
  metaBits,
  shortText,
  typeLabel,
  typeName,
  zoneOf,
} from "./entries.ts";
import { undoToast, updateUndoButtons } from "./feedback.ts";
import { inboxHtml } from "./inbox.ts";
import { isGuest } from "./people.ts";
import type { LogForm } from "./prefs.ts";
import {
  RENDER,
  canWriteTableId,
  ctx,
  entryById,
  persistPrefs,
  tableById,
  ui,
  writableTables,
  writeLock,
  ws,
  type LogState,
} from "./state.ts";

export const DRAFT_FIELDS = ["f-text", "f-who", "f-ask", "f-how"] as const;

export function blankLogState(): LogState {
  return {
    table: null,
    lens: null,
    card: null,
    action: null,
    type: "answer",
    outcome: "answered",
    tag: null,
    conf: false,
    link: "",
    zoneLens: null,
    query: "",
    active: 0,
    error: "",
  };
}

/** The Log state a device remembers, from its preferences. */
export function logStateFrom(form: LogForm | null, table: string | null): LogState {
  const s = blankLogState();
  if (form) {
    Object.assign(s, {
      lens: form.lens,
      card: form.card && cardOf(form.card) ? form.card : null,
      action: form.action,
      type: form.type,
      outcome: form.outcome,
      tag: form.tag,
      conf: form.conf,
      link: form.link,
      zoneLens: form.zoneLens,
    });
  }
  s.table = table ?? form?.table ?? null;
  return s;
}

export function rememberLog(): void {
  const c = ctx();
  const l = c.log;
  c.prefs.log = {
    table: l.table,
    lens: l.lens,
    card: l.card,
    action: l.action,
    type: l.type,
    outcome: l.outcome,
    tag: l.tag,
    conf: l.conf,
    link: l.link,
    zoneLens: l.zoneLens,
  };
  persistPrefs();
}

export function logReset(full: boolean): void {
  const l = ctx().log;
  Object.assign(l, {
    card: null,
    action: null,
    type: "answer",
    outcome: "answered",
    tag: null,
    conf: false,
    link: "",
    zoneLens: null,
    error: "",
    query: "",
  });
  if (full) {
    l.lens = null;
    l.table = null;
    DRAFT_FIELDS.forEach((id) => setFieldValue(id, ""));
  }
  setFieldValue("card-q", "");
}

const sessionLenses = (): Lens[] => SESSION[ws().session]!.lenses.map((id) => LENS[id]!);

/** The table the Log writes to: the remembered one if this person can still write it, else the first. */
export function logTable(): Table | null {
  const c = ctx();
  const tables = writableTables();
  if (!tables.length) return null;
  if (!tables.some((t) => t.id === c.log.table)) {
    const remembered = c.prefs.logTable;
    c.log.table = remembered && tables.some((t) => t.id === remembered) ? remembered : tables[0]!.id;
  }
  return tableById(c.log.table);
}

// ---------------------------------------------------------------- the card combobox

export interface ComboOption {
  kind: "card" | "action" | "type";
  key: string;
  inDeck: boolean;
}

export function comboSuggestions(q: string): ComboOption[] {
  const w = ws();
  const codes = sessionCodes(w.session);
  const query = str(q).toLowerCase();
  const out: ComboOption[] = [];
  if (!query) return out;
  const exact = cardOf(query);
  if (exact) out.push({ kind: "card", key: exact.code, inDeck: codes.includes(exact.code) });
  codes.forEach((code) => {
    const c = cardOf(code);
    if (!c || (exact && code === exact.code)) return;
    const hay = `${code} ${c.card.title} ${c.lens.name}`.toLowerCase();
    if (code.toLowerCase().startsWith(query) || hay.includes(query))
      out.push({ kind: "card", key: code, inDeck: true });
  });
  ACTIONS.forEach((a) => {
    if (`${a.name} ${a.id}`.toLowerCase().includes(query)) out.push({ kind: "action", key: a.id, inDeck: true });
  });
  if ("ground truth".includes(query) && query.length > 1) out.push({ kind: "type", key: "ground-truth", inDeck: true });
  return out.slice(0, 12);
}

function optionHtml(s: ComboOption, i: number): string {
  const sel = i === ctx().log.active;
  if (s.kind === "card") {
    const c = cardOf(s.key)!;
    return `<li class="opt" role="option" id="opt-${i}" aria-selected="${sel}" data-pick="card" data-key="${esc(s.key)}">${lensTile(c.lens, 26)}<span class="oc">${esc(s.key)}</span><span class="ot">${esc(typeset(c.card.title))}</span>${s.inDeck ? "" : `<span class="on">Not in this deck</span>`}</li>`;
  }
  if (s.kind === "action") {
    const a = ACTION[s.key]!;
    return `<li class="opt" role="option" id="opt-${i}" aria-selected="${sel}" data-pick="action" data-key="${esc(s.key)}">${darkTile(a.glyph, 26)}<span class="ot"><b>${esc(a.name)}</b></span><span class="on">Action</span></li>`;
  }
  return `<li class="opt" role="option" id="opt-${i}" aria-selected="${sel}" data-pick="type" data-key="${esc(s.key)}">${darkTile(ZONES.groundTruths.glyph, 26)}<span class="ot"><b>${esc(typeName(s.key))}</b></span><span class="on">No card</span></li>`;
}

export function renderCombo(): void {
  const list = byId("card-list");
  const input = byId<HTMLInputElement>("card-q");
  if (!list || !input) return;
  const l = ctx().log;
  const sug = comboSuggestions(l.query);
  if (l.active >= sug.length) l.active = 0;
  list.innerHTML = sug.map(optionHtml).join("");
  const open = sug.length > 0 && document.activeElement === input;
  list.hidden = !open;
  input.setAttribute("aria-expanded", String(open));
  if (open) input.setAttribute("aria-activedescendant", `opt-${l.active}`);
  else input.removeAttribute("aria-activedescendant");
}

export function pickFromCombo(i: number): void {
  const l = ctx().log;
  const sug = comboSuggestions(l.query)[i];
  if (!sug) {
    l.error = l.query
      ? `No card matches “${l.query}”. Type a code such as ${sessionCodes(ws().session)[3] ?? "W4"}.`
      : "";
    syncCompose();
    return;
  }
  l.query = "";
  setFieldValue("card-q", "");
  if (sug.kind === "card") selectCard(sug.key);
  else if (sug.kind === "action" && isActionId(sug.key)) selectAction(sug.key);
  else if (isEntryTypeId(sug.key)) selectType(sug.key);
  byId("f-text")?.focus();
}

export function selectCard(code: string): void {
  const c = cardOf(code);
  if (!c) return;
  const l = ctx().log;
  l.card = c.code;
  l.lens = isLensId(c.lens.id) ? c.lens.id : l.lens;
  if (l.action && l.action !== "build-on-it") l.action = null;
  if (!l.action) l.type = "answer";
  l.error = "";
  renderLogDynamic();
}

export function selectAction(id: ActionId): void {
  const a = ACTION[id];
  if (!a) return;
  const l = ctx().log;
  l.action = id;
  l.card = null;
  l.type = isEntryTypeId(a.logsAs) ? a.logsAs : "answer";
  l.link = defaultLink(l.type);
  l.zoneLens = null;
  l.error = "";
  renderLogDynamic();
}

export function selectType(type: EntryTypeId): void {
  const l = ctx().log;
  l.type = type;
  if (type === "cause" || type === "their-side") l.link = l.link || defaultLink(type);
  if (type === "find-out" || type === "ground-truth" || type === "parked") l.outcome = "answered";
  l.error = "";
  renderLogDynamic();
}

/**
 * The note an action most likely responds to, for Log and Spotlight alike. Their side: the last answer. Ask
 * why: the newest pain (a Friction answer), else a tagged number, else any number. Never a confidential note
 * by default: Spotlight runs on a shared screen.
 */
export function defaultLinkFor(type: string, tableId: string | null): string {
  const c = linkCandidates(tableId, ws().session).filter((e) => !e.confidential);
  if (type === "their-side") return c[0] ? c[0].id : "";
  if (type === "cause") {
    const pain =
      c.find((e) => e.lens === "friction" && e.type === "answer") ||
      c.find((e) => e.tag) ||
      c.find((e) => /\d/.test(e.text.replace(/\b[A-Z]+\/?\d+[A-Z]*\b/g, "")));
    return (pain || c.find((e) => e.type === "answer") || c[0] || { id: "" }).id;
  }
  return "";
}
const defaultLink = (type: string): string => defaultLinkFor(type, ctx().log.table);

// ---------------------------------------------------------------- the view

/** Why this person can't log here: the session ended, the workshop is archived, or no table is theirs to log. */
export type LogLock = "ended" | "archived" | "not-scribe";

/**
 * The heading and reason of the Log's locked panel, chosen by why it is locked. A guest joined with a code and has
 * no sign-in to come back to: they join again with a new code.
 */
export function logLockCopy(lock: LogLock, guest: boolean): { heading: string; reason: string } {
  switch (lock) {
    case "ended":
      return {
        heading: "Your session has ended",
        reason: guest
          ? "Notes can’t be logged from this device. Ask the facilitator for a new code to join again."
          : "Notes can’t be logged until you sign in again.",
      };
    case "archived":
      return {
        heading: "This workshop is archived",
        reason: "It can be read but not changed. Open the Board to read what the tables logged.",
      };
    case "not-scribe":
      return {
        heading: "Logging is for the table’s scribe",
        reason: "Facilitators and table scribes log notes here. Open the Board to follow what the tables have logged.",
      };
  }
}

/**
 * What was typed but not logged when the Log locked, field by field, for each open companion: the locked panel shows
 * it, and the fields get it back if the Log opens again (the workshop reactivated, the session back).
 */
const HELD = new WeakMap<object, { values: string[]; text: string }>();

/**
 * The typed fields as one text to copy: the answer, then each other field shown and filled in, after its label.
 * Read while the form is still on screen.
 */
function typedText(values: readonly string[]): string {
  const lines: string[] = [];
  DRAFT_FIELDS.forEach((id, i) => {
    const v = values[i]?.trim() ?? "";
    if (!v) return;
    if (i === 0) {
      lines.push(values[i] ?? "");
      return;
    }
    if (byId(id)?.closest<HTMLElement>(".field")?.hidden) return;
    const label = document.querySelector(`label[for="${id}"]`)?.firstChild?.textContent?.trim() ?? "";
    lines.push(label ? `${label}: ${v}` : v);
  });
  return lines.join("\n");
}

/** What was typed but not logged when the Log locked: kept on screen so the person can copy it. */
function unloggedHtml(text: string): string {
  if (!text.trim()) return "";
  return `<div class="field"><label class="label" for="log-unlogged">What you were typing</label><textarea class="input" id="log-unlogged" rows="${Math.min(6, Math.max(3, text.split("\n").length))}" readonly aria-describedby="log-unlogged-hint">${esc(text)}</textarea><p class="hint" id="log-unlogged-hint">It wasn’t logged. Copy it to keep it.</p></div>`;
}

export function renderLog(): void {
  const host = byId("view-log");
  if (!host) return;
  const t = logTable();
  const principal = ctx().store.principal;
  const lock: LogLock = writeLock() ?? "not-scribe";
  // The frame of the view only changes between logging and the locked panel. Once built it stays, and a
  // re-render (another device's note, say) fills in the parts around the fields: the field being typed in keeps
  // its text, selection, any text being composed, and the on-screen keyboard.
  const shape = t ? "compose" : lock;
  if (host.dataset.shape === shape && (!t || byId("compose-form"))) {
    if (!t) return;
    setFieldValue("card-q", ctx().log.query);
    renderLogDynamic();
    updateUndoButtons();
    return;
  }
  host.dataset.shape = shape;
  // Rebuilding the view must not wipe what the scribe is typing: from the form, or what the locked panel held.
  const c = ctx();
  const held = HELD.get(c);
  const draft = byId("compose-form") || !held ? DRAFT_FIELDS.map((id) => fieldValue(id)) : held.values;
  if (!t) {
    const text = byId("compose-form") || !held ? typedText(draft) : held.text;
    if (text.trim()) HELD.set(c, { values: draft, text });
    else HELD.delete(c);
    const guest = isGuest(principal);
    const copy = logLockCopy(lock, guest);
    const signIn =
      lock === "ended" && !guest
        ? `<a class="btn btn-primary" href="${esc(signInAgainHref())}" data-fk="log-sign-in">Sign in again</a>`
        : "";
    host.innerHTML = `
    <h1 class="sr-only" id="log-h" tabindex="-1">Log answers</h1>
    <section class="panel compose-locked" aria-labelledby="log-locked-h">
      <h2 id="log-locked-h" tabindex="-1" data-why>${esc(copy.heading)}</h2>
      <p class="reason">${IC.lock}<span>${esc(copy.reason)}</span></p>
      ${unloggedHtml(text)}
      <div class="row">${signIn}<button type="button" class="btn btn-secondary" data-act="view" data-view="board" data-fk="log-open-board">Open the Board</button></div>
    </section>`;
    return;
  }
  host.innerHTML = `
    <h1 class="sr-only" id="log-h" tabindex="-1">Log answers</h1>
    <div class="log-grid">
      <section class="panel picker" aria-label="Pick a card">
        <div class="picker-cols">
          <div class="stack">
            <div class="pick-block" id="log-tables"></div>
            <div class="pick-block combo">
              <label class="label" for="card-q">Card</label>
              <input class="input" id="card-q" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="card-list" autocomplete="off" spellcheck="false" maxlength="60" placeholder="Type a code like F4, a title, or an action" data-fk="card-q">
              <ul class="combo-list" id="card-list" role="listbox" aria-label="Matching cards" tabindex="-1" hidden></ul>
            </div>
          </div>
          <div class="stack" id="log-pick"></div>
        </div>
      </section>
      <section class="panel compose-panel" aria-label="Log an entry">
        <form class="compose" id="compose-form" novalidate>
        <div class="compose-card" id="compose-card"></div>
        <div class="compose-form">
          <div class="compose-title" id="compose-title"></div>
          <fieldset class="field"><legend class="label" id="type-l">Entry type</legend><div class="seg" role="radiogroup" aria-labelledby="type-l" id="f-type"></div></fieldset>
          <div class="field" id="f-link-wrap" hidden><label class="label" for="f-link" id="f-link-label">Responds to</label><select class="input" id="f-link" data-fk="f-link"></select></div>
          <fieldset class="field" id="f-zone-wrap" hidden><legend class="label" id="f-zone-label">Lens chosen</legend><div class="seg" role="radiogroup" aria-labelledby="f-zone-label" id="f-zone"></div></fieldset>
          <div class="field"><label class="label" for="f-text" id="f-text-label">Answer, in the speaker’s words</label><textarea class="input" id="f-text" rows="3" data-fk="f-text" maxlength="${LIMITS.text}" aria-describedby="f-text-hint"></textarea><p class="hint" id="f-text-hint"></p></div>
          <div class="grid-2">
            <div class="field"><label class="label" for="f-who" id="f-who-label">Who answered <span class="lbl-note">(optional)</span></label><input class="input" id="f-who" list="players-dl" autocomplete="off" maxlength="${LIMITS.name}" data-fk="f-who"></div>
            <div class="field" id="f-ask-wrap" hidden><label class="label" for="f-ask">Who would know</label><input class="input" id="f-ask" autocomplete="off" maxlength="${LIMITS.name}" data-fk="f-ask" placeholder="A name or a role"></div>
            <div class="field" id="f-how-wrap" hidden><label class="label" for="f-how">How the table knows</label><input class="input" id="f-how" autocomplete="off" maxlength="${LIMITS.text}" data-fk="f-how" placeholder="Who does the work, which report, which system"></div>
          </div>
        </div>
        <div class="compose-foot">
          <fieldset class="field" id="f-outcome-wrap"><legend class="label" id="outcome-l">Outcome</legend><div class="seg" role="radiogroup" aria-labelledby="outcome-l" id="f-outcome"></div></fieldset>
          <div class="foot-row">
            <fieldset class="field"><legend class="label" id="tag-l">Number</legend><div class="seg" role="radiogroup" aria-labelledby="tag-l" id="f-tag"></div></fieldset>
            <label class="check"><input type="checkbox" id="f-conf" data-fk="f-conf"> Confidential</label>
            <div class="save-row">
              <p class="error" id="f-error" role="alert"></p>
              <button type="submit" class="btn btn-primary" id="f-save" data-fk="f-save" aria-keyshortcuts="Enter">Save ${keyHint("Enter")}</button>
            </div>
          </div>
        </div>
        </form>
      </section>
      <div class="log-side">
        <section class="panel recent" aria-labelledby="recent-h">
          <div class="panel-head" style="margin:0"><h2 id="recent-h" class="user-text">${bdi(t.name)}: latest</h2><button type="button" class="btn btn-secondary" data-act="undo" data-fk="undo-log">${IC.undo}Undo last</button></div>
          <ol class="recent-list" id="recent-list" data-scroll-key="recent"></ol>
        </section>
        <div id="log-inbox"></div>
      </div>
    </div>`;
  HELD.delete(c);
  DRAFT_FIELDS.forEach((id, i) => setFieldValue(id, draft[i] ?? ""));
  setFieldValue("card-q", ctx().log.query);
  renderLogDynamic();
  updateUndoButtons();
}
RENDER.log = renderLog;

export function renderLogDynamic(): void {
  if (ctx().view !== "log" || !byId("log-pick")) return;
  const run = (): void => {
    renderLogTables();
    renderPicker();
    renderComposeCard();
    syncCompose();
    renderRecent();
    renderInbox();
    renderCombo();
  };
  keepFocus(run);
  rememberLog();
}

function renderLogTables(): void {
  const t = logTable();
  const box = byId("log-tables");
  if (!t || !box) return;
  const tables = writableTables();
  box.innerHTML =
    tables.length > 1
      ? `<span class="label" id="lt-l">Table</span><div class="seg seg--names" role="radiogroup" aria-labelledby="lt-l">${tables.map((x) => `<button type="button" role="radio" aria-checked="${x.id === t.id}" tabindex="${x.id === t.id ? 0 : -1}" data-act="log-table" data-id="${esc(x.id)}" data-fk="lt-${esc(x.id)}">${bdi(x.name)}</button>`).join("")}</div>`
      : `<span class="label">Table</span><p class="log-table-name">${bdi(t.name)}</p>`;
  const h = byId("recent-h");
  if (h) h.innerHTML = `${bdi(t.name)}: latest`;
}

function renderPicker(): void {
  const w = ws();
  const l = ctx().log;
  const lenses = sessionLenses();
  if (!l.lens || !lenses.some((x) => x.id === l.lens)) {
    const first = lenses[0]!.id;
    l.lens = isLensId(first) ? first : null;
  }
  const lens = LENS[l.lens ?? ""] ?? lenses[0]!;
  const counts = new Map<string, number>();
  w.entries
    .filter((e) => e.table === l.table && e.session === w.session && e.card && e.outcome === "answered")
    .forEach((e) => counts.set(e.card!, (counts.get(e.card!) ?? 0) + 1));
  const box = byId("log-pick");
  if (!box) return;
  box.innerHTML = `
    <div class="pick-block"><span class="label" id="lens-l">${esc(LABELS.lensPicker || "Choose a lens")}</span>
      <div class="lens-grid" role="radiogroup" aria-labelledby="lens-l">${lenses.map((x) => `<button type="button" class="lens-btn" role="radio" aria-checked="${x.id === lens.id}" tabindex="${x.id === lens.id ? 0 : -1}" data-act="pick-lens" data-id="${x.id}" data-fk="pl-${x.id}">${lensTile(x, 38)}<span>${esc(x.name)}</span><span class="code">${esc(x.code)}</span></button>`).join("")}</div>
    </div>
    <div class="pick-block"><span class="label" id="num-l">${esc(lens.name)} cards</span>
      <div class="num-grid" role="group" aria-labelledby="num-l">${lens.cards
        .map((cd) => {
          const code = lens.code + cd.n;
          const n = counts.get(code) ?? 0;
          return `<button type="button" class="num-btn" aria-pressed="${l.card === code}" data-act="pick-card" data-id="${code}" data-fk="pc-${code}" aria-label="${code} ${esc(cd.title)}${n ? `, ${plural(n, "answer")} logged` : ""}" title="${code} ${esc(typeset(cd.title))}">${cd.n}${n ? `<span class="cnt" aria-hidden="true">${n}</span>` : ""}</button>`;
        })
        .join("")}</div>
    </div>
    <div class="pick-block"><span class="label" id="act-l">Action cards</span>
      <div class="act-grid" role="group" aria-labelledby="act-l">${ACTIONS.map((a) => `<button type="button" class="act-btn" aria-pressed="${l.action === a.id}" data-act="pick-action" data-id="${a.id}" data-fk="pa-${a.id}" title="${esc(typeset(a.effect))}">${darkTile(a.glyph, 34)}<span>${esc(a.name)}</span></button>`).join("")}</div>
    </div>`;
}

export function renderComposeCard(): void {
  const box = byId("compose-card");
  if (!box) return;
  const l = ctx().log;
  const w = ws();
  let key: string | null = null;
  let cap: string;
  if (l.card) {
    key = l.card;
    const c = cardOf(key)!;
    cap =
      l.action === "build-on-it"
        ? `Played with <b>${esc(ACTION["build-on-it"]!.name)}</b>`
        : sessionCodes(w.session).includes(c.code)
          ? ""
          : `Not in the ${esc(SESSION[w.session]!.name)} deck`;
  } else if (l.action) {
    key = l.action;
    cap =
      l.action === "build-on-it"
        ? `Now pick the numbered card played with it.`
        : `<b>${esc(ACTION[l.action]!.effect)}</b>`;
  } else {
    cap = l.type === "ground-truth" ? "Ground truths are logged without a card." : "Pick a card, or type its code.";
  }
  const vw = window.innerWidth || 1440;
  const z = vw < 1360 && vw >= 700 ? 0.8 : 1;
  box.style.width = vw >= 700 ? `${Math.round(242 * z)}px` : "";
  box.innerHTML = (key ? cardHtml(key, z) : cardBackHtml(z)) + (cap ? `<p class="compose-cap">${cap}</p>` : "");
}

export function textLabels(): [string, string] {
  const l = ctx().log;
  const o = l.outcome;
  const t = l.type;
  if (t === "find-out" || o === "find-out") return ["Question for Find out", "The question the table couldn’t answer."];
  if (t === "ground-truth") return ["What the table now knows", "One thing the table now knows, said in one sentence."];
  if (t === "cause") return ["Cause", "The cause behind the pain or number, one the team could change."];
  if (t === "their-side")
    return ["Their side", "A real group the last answer affects, and one thing they see or do because of it."];
  if (t === "new-angle") return ["New angle", "The part of the challenge the table has said least about."];
  if (t === "parked") return ["Parking lot", "A fix or idea that belongs later."];
  if (o === "name-it") return ["Answer (optional)", "The answer that was sent back, if you want to keep it."];
  return ["Answer, in the speaker’s words", `Tag any number ${TAGS.map((x) => x.label.toLowerCase()).join(" or ")}.`];
}

export function syncCompose(): void {
  const form = byId("compose-form");
  if (!form) return;
  const w = ws();
  const l = ctx().log;
  const t = l.type;
  // title line
  let title: string;
  if (l.card) {
    const c = cardOf(l.card)!;
    title = `<span class="code">${esc(c.code)}</span><span class="ttl">${esc(typeset(c.card.title))}</span><span class="ln">${esc(c.lens.name)}${sessionCodes(w.session).includes(c.code) ? "" : " · not in this session’s deck"}</span>`;
  } else if (l.action) {
    title = `<span class="code">${esc(ACTION[l.action]!.name)}</span><span class="ln">Action card</span>`;
  } else {
    title = `<span class="ttl">No card selected</span>`;
  }
  if (l.card || l.action)
    title += `<button type="button" class="btn btn-ghost" data-act="clear-card" data-fk="clear-card" aria-keyshortcuts="Escape" style="margin-left:auto;padding:0 10px">Clear ${keyHint("Esc")}</button>`;
  const set = (id: string, html: string): void => {
    const el = byId(id);
    if (el) el.innerHTML = html;
  };
  const hide = (id: string, hidden: boolean): void => {
    const el = byId(id);
    if (el) el.hidden = hidden;
  };
  set("compose-title", title);
  set(
    "f-type",
    TYPES.map(
      (x) =>
        `<button type="button" role="radio" aria-checked="${x.id === t}" tabindex="${x.id === t ? 0 : -1}" data-act="type" data-id="${esc(x.id)}" data-fk="ty-${esc(x.id)}">${esc(x.label)}</button>`,
    ).join(""),
  );
  // link
  const needsLink = t === "cause" || t === "their-side" || (t === "answer" && l.action === "build-on-it");
  hide("f-link-wrap", !needsLink);
  if (needsLink) {
    const cands = linkCandidates(l.table, w.session).slice(0, 40);
    const label = byId("f-link-label");
    if (label)
      label.textContent =
        t === "answer"
          ? "Builds on"
          : t === "cause"
            ? "Explains (the pain or number read out)"
            : "Responds to (the last answer)";
    const none = t === "answer" ? "Not linked" : "A note not in the log";
    set(
      "f-link",
      `<option value="">${none}</option>` +
        cands
          .map(
            (e) =>
              `<option value="${esc(e.id)}" ${e.id === l.link ? "selected" : ""}>${esc(plain(linkLabel(e)))}</option>`,
          )
          .join(""),
    );
    if (!cands.some((e) => e.id === l.link)) l.link = "";
  }
  // lens zone (new angle, or a cause/their side with nothing to hang it under)
  const linked = entryById(l.link);
  const needsZone =
    t === "new-angle" || ((t === "cause" || t === "their-side") && !linked && !l.card) || (t === "answer" && !l.card);
  hide("f-zone-wrap", !needsZone);
  if (needsZone) {
    const zl = byId("f-zone-label");
    if (zl) zl.textContent = t === "new-angle" ? "Lens chosen" : "Lens zone";
    const lenses = sessionLenses();
    set(
      "f-zone",
      lenses
        .map(
          (x) =>
            `<button type="button" role="radio" aria-checked="${x.id === l.zoneLens}" tabindex="${x.id === l.zoneLens || (!l.zoneLens && x === lenses[0]) ? 0 : -1}" data-act="zone" data-id="${x.id}" data-fk="zn-${x.id}">${lensTile(x, 22)}${esc(x.name)}</button>`,
        )
        .join(""),
    );
  }
  // text labels
  const [label, hint] = textLabels();
  const tl = byId("f-text-label");
  if (tl) tl.textContent = label;
  const th = byId("f-text-hint");
  if (th) th.textContent = hint;
  const isFind = t === "find-out" || l.outcome === "find-out";
  hide("f-ask-wrap", !isFind);
  hide("f-how-wrap", t !== "ground-truth");
  set(
    "f-who-label",
    `${t === "cause" && l.action === "ask-why" ? "Who named the cause" : t === "ground-truth" ? "Who said it" : "Who answered"} <span class="lbl-note">(optional)</span>`,
  );
  // outcome
  hide("f-outcome-wrap", t === "find-out");
  set(
    "f-outcome",
    OUTCOMES.map(
      (o, i) =>
        `<button type="button" role="radio" aria-checked="${o.id === l.outcome}" tabindex="${o.id === l.outcome ? 0 : -1}" data-act="outcome" data-id="${o.id}" data-fk="oc-${o.id}" aria-keyshortcuts="Alt+${i + 1}">${esc(o.label)} ${keyHint(`${ALT}+${i + 1}`)}</button>`,
    ).join(""),
  );
  // number tag
  const tagOpts = [{ id: "", label: "None" }, ...TAGS];
  set(
    "f-tag",
    tagOpts
      .map(
        (o) =>
          `<button type="button" role="radio" aria-checked="${(l.tag || "") === o.id}" tabindex="${(l.tag || "") === o.id ? 0 : -1}" data-act="tag" data-id="${o.id}" data-fk="tg-${o.id || "none"}" ${o.id ? `title="${ALT}+${o.label[0]}"` : ""}>${esc(o.label)}</button>`,
      )
      .join(""),
  );
  const conf = byId<HTMLInputElement>("f-conf");
  if (conf) conf.checked = l.conf;
  const err = byId("f-error");
  if (err && err.textContent !== l.error) err.textContent = l.error;
  rememberLog();
}

function renderRecent(): void {
  const list = byId("recent-list");
  if (!list) return;
  const w = ws();
  const l = ctx().log;
  const items = w.entries
    .filter((e) => e.table === l.table && e.session === w.session)
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 40);
  list.innerHTML = items.length
    ? items.map((e) => recentItemHtml(e)).join("")
    : `<li class="empty">Nothing logged at this table in ${esc(SESSION[w.session]!.name)} yet. Pick a card, type the answer, and press <b>Enter</b>.</li>`;
}

function recentItemHtml(e: Entry): string {
  const meta = metaBits(e);
  const code = entryCode(e);
  const typeText = typeLabel(e) || typeName(e.type);
  // An action note's code is the action name; don't repeat it as the type.
  const kind = typeText === code ? "" : typeText;
  return `<li class="ri"><button type="button" class="ri-main" data-act="edit" data-id="${esc(e.id)}" data-fk="ri-${esc(e.id)}" aria-label="Edit ${esc([code, kind].filter(Boolean).join(" "))}: ${esc(plain(shortText(e.text, 80)))}">
    <span class="ri-top">${zoneTile(zoneOf(e), 20)}<b>${esc(code || kind)}</b>${code && kind ? `<span>${esc(kind)}</span>` : ""}<span class="tm">${esc(fmtTime(e.at))}</span></span>
    <span class="ri-text" dir="auto">${e.text ? esc(plain(e.text)) : `<span class="muted">No text</span>`}</span>
    ${meta.length ? `<span class="ri-meta">${meta.join(" · ")}</span>` : ""}
  </button><button type="button" class="icon-btn" data-act="star" data-id="${esc(e.id)}" aria-pressed="${e.starred}" aria-label="${e.starred ? "Remove star" : "Star as a best answer"}" data-fk="rs-${esc(e.id)}">${e.starred ? IC.starOn : IC.star}</button></li>`;
}

export function renderInbox(): void {
  const box = byId("log-inbox");
  const l = ctx().log;
  if (box) box.innerHTML = l.table ? inboxHtml(l.table) : "";
}

// ---------------------------------------------------------------- saving

export function saveLog(): Entry | undefined {
  const l = ctx().log;
  const t = l.type;
  if (!canWriteTableId(l.table)) return undefined;
  const text = str(fieldValue("f-text"));
  const who = str(fieldValue("f-who"));
  const askWho = str(fieldValue("f-ask"));
  const how = str(fieldValue("f-how"));
  const outcome = t === "find-out" ? "answered" : l.outcome;
  const fail = (msg: string, focus?: string): undefined => {
    l.error = msg;
    syncCompose();
    if (focus) byId(focus)?.focus();
    return undefined;
  };
  if (!text && outcome !== "name-it") return fail(`Type the ${textLabels()[0].toLowerCase()} first.`, "f-text");
  if (t === "answer" && l.action === "build-on-it" && !l.card)
    return fail("Pick the numbered card played with Build on it.", "card-q");
  const linked = entryById(l.link);
  let lens: string | null;
  if (t === "answer") lens = l.card ? cardOf(l.card)!.lens.id : l.zoneLens;
  else if (t === "cause" || t === "their-side")
    lens = linked && LENS[zoneOf(linked)] ? zoneOf(linked) : l.card ? cardOf(l.card)!.lens.id : l.zoneLens;
  else if (t === "new-angle") lens = l.zoneLens;
  else lens = l.card ? cardOf(l.card)!.lens.id : null;
  if (LENS_TYPES.has(t) && !lens)
    return fail(t === "new-angle" ? "Choose the lens the player chose." : "Choose the lens zone for this note.");
  const isFind = t === "find-out" || outcome === "find-out";
  const e = addEntry({
    table: l.table!,
    card: l.card,
    action: l.action,
    lens: isLensId(lens) ? lens : null,
    type: isFind ? "find-out" : t,
    fromType: isFind && t !== "find-out" ? t : null,
    outcome: isFind ? "answered" : outcome,
    text,
    who,
    tag: l.tag,
    confidential: l.conf,
    link: linked ? linked.id : null,
    askWho: isFind ? askWho : "",
    how: t === "ground-truth" ? how : "",
    source: "log",
  });
  const where = zoneName(zoneOf(e));
  const label = `${entryCode(e) ? entryCode(e) + " " : ""}${outcome === "name-it" ? "sent back with Name it" : `saved to ${where}`}`;
  undoToast(label.charAt(0).toUpperCase() + label.slice(1));
  // reset for the next turn
  DRAFT_FIELDS.forEach((id) => setFieldValue(id, ""));
  logReset(false);
  ctx().log.query = "";
  setFieldValue("card-q", "");
  renderLogDynamic();
  byId("card-q")?.focus();
  return e;
}

/** Choose the table the Log writes to. */
export function chooseLogTable(id: string): void {
  const c = ctx();
  if (!canWriteTableId(id)) return;
  c.log.table = id;
  c.prefs.logTable = id;
  persistPrefs();
  ui.renderHeader();
  renderLogDynamic();
}

/** Toggle an action card in the Log picker. */
export function toggleAction(id: string): void {
  const l = ctx().log;
  if (!isActionId(id)) return;
  if (l.action === id) {
    l.action = null;
    l.type = l.card ? "answer" : l.type;
    renderLogDynamic();
    return;
  }
  selectAction(id);
  if (id === "build-on-it") byId("card-q")?.focus();
  else byId("f-text")?.focus();
}
