// Spotlight, the remote and hybrid variant: per table. This device chooses which table it shows (a device
// preference). Facilitators and the table's scribes run it and write only on transitions (draw, pause,
// adjust, phase start, return, reinsert, resolve, and a timer transition that is due). Whoever acts writes
// their own action; a timer transition that comes due on its own is written by one device only, the one the
// store says drives this table's Spotlight (drivesSpotlight), asked again on every tick so another device
// takes over when the driver leaves. The timer display ticks locally from spotlightView(sp, serverNow());
// everyone else follows live and never writes.

import {
  ACTION,
  CHALLENGE,
  LENS,
  OUTCOMES,
  SESSION,
  SPOT_SECONDS,
  SPOT_TARGET,
  TAGS,
  actionIdOf,
  cardOf,
  isActionKey,
  isLensId,
  spGames,
  spLenses,
  str,
  typeset,
  type Lens,
  type OutcomeId,
  type WriteOnLine,
} from "@gt/content";
import {
  LIMITS,
  isTimedPhase,
  newSpotlight,
  own,
  randomSeed,
  spotlightAdjust,
  spotlightAdvance,
  spotlightDraw,
  spotlightHasNextGame,
  spotlightPlayerIndex,
  spotlightReinsert,
  spotlightReturnCard,
  spotlightStartPhase,
  spotlightTick,
  spotlightTogglePause,
  spotlightView,
  type Entry,
  type Spotlight,
  type Table,
} from "@gt/model";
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
  isolated,
  keepFocus,
  keyHint,
  lensTile,
  plain,
  sentenceHtml,
  setHtml,
  zoneName,
} from "./dom.ts";
import { addEntry, answersIn, entryCode, linkCandidates, linkLabel, zoneOf } from "./entries.ts";
import { announce, toast, topUndo, undoToast } from "./feedback.ts";
import { confirmDialog } from "./dialogs.ts";
import { defaultLinkFor } from "./log.ts";
import {
  RENDER,
  SP_UI_BLANK,
  canWriteTableId,
  commit,
  ctx,
  entryById,
  lockText,
  persistPrefs,
  tableById,
  ui,
  writableTables,
  ws,
} from "./state.ts";

const mod = (n: number, m: number): number => ((n % m) + m) % m;
const pad2 = (n: number): string => String(n).padStart(2, "0");
export const fmtClock = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
};

// ---------------------------------------------------------------- state

/** The table this device shows in Spotlight. */
export function spTableId(): string {
  const c = ctx();
  const w = ws();
  const pref = tableById(c.prefs.spTable) ?? tableById(c.log.table) ?? writableTables()[0] ?? w.tables[0]!;
  return pref.id;
}

const setOwn = (rec: Record<string, Spotlight | null>, key: string, value: Spotlight | null): void => {
  Object.defineProperty(rec, key, { value, writable: true, enumerable: true, configurable: true });
};

/** The stored Spotlight of the table shown, if it belongs to the current session. */
function storedSp(tid = spTableId()): Spotlight | null {
  const sp = own(ws().spotlights, tid) ?? null;
  return sp && sp.session === ws().session ? sp : null;
}

/**
 * The Spotlight shown: the stored one, or an undrawn deck kept on this device until the first transition is
 * written (a table without one yet, or one shuffled for another session).
 */
export function spState(): Spotlight {
  const c = ctx();
  const w = ws();
  const tid = spTableId();
  const stored = storedSp(tid);
  if (stored) {
    c.decks.delete(tid);
    return stored;
  }
  const prev = own(w.spotlights, tid) ?? null;
  let v = c.decks.get(tid);
  if (!v || v.session !== w.session || v.table !== tid) {
    v = newSpotlight({
      session: w.session,
      table: tid,
      seed: randomSeed(),
      readSeconds: prev?.readSeconds ?? SPOT_SECONDS.read,
      answerSeconds: prev?.answerSeconds ?? SPOT_SECONDS.answer,
    });
    c.decks.set(tid, v);
  }
  return v;
}

export const canRunSpotlight = (): boolean => canWriteTableId(spTableId());

/** Write a transition: the Spotlight goes into the workshop and is committed. */
function setSp(next: Spotlight, { commitNow = true } = {}): void {
  const tid = spTableId();
  if (!canWriteTableId(tid)) return;
  setOwn(ws().spotlights, tid, { ...next, table: tid });
  ctx().decks.delete(tid);
  if (commitNow) commit();
}

const spTable = (): Table => tableById(spTableId()) ?? ws().tables[0]!;
const spPlayers = (): string[] => spTable().players;
function spPlayerAt(turn: number): string {
  const p = spPlayers();
  return p.length ? (p[mod(turn, p.length)] ?? "") : "";
}
function spNow(sp = spState()): string {
  return spPlayerAt(sp.current ? sp.current.turn : sp.turn);
}
function spNextTurn(sp = spState()): number {
  return (sp.current ? sp.current.turn : sp.turn) + sp.dir;
}
const serverNow = (): number => ctx().store.serverNow();
const cardKey = (sp: Spotlight): string => (sp.current ? `${sp.current.key}@${sp.current.at}` : "none");
const sessionLenses = (): Lens[] => SESSION[ws().session]!.lenses.map((id) => LENS[id]!);
const defaultSpLink = (type: string): string => defaultLinkFor(type, spTableId());

function spGameName(sp: Spotlight): string {
  const g = spGames(ws().session);
  return g ? (g[Math.min(sp.game || 0, g.length - 1)]?.name ?? "") : "";
}
function nextGameName(sp: Spotlight): string {
  const g = spGames(ws().session);
  return g?.[(sp.game || 0) + 1]?.name ?? "";
}

/** The capture form belongs to the card on the stage: a new card (drawn here or elsewhere) starts it fresh. */
function syncDraft(sp: Spotlight): void {
  const c = ctx();
  const key = cardKey(sp);
  if (c.spCard === key) return;
  c.spCard = key;
  c.sp = { ...SP_UI_BLANK };
  const aid = sp.current && isActionKey(sp.current.key) ? actionIdOf(sp.current.key) : null;
  if (aid === "their-side") c.sp.link = defaultSpLink("their-side");
  if (aid === "ask-why") c.sp.link = defaultSpLink("cause");
}

// ---------------------------------------------------------------- timer

const PHASE_LABEL: Record<string, string> = {
  idle: "Ready",
  read: "Read",
  answer: "Answer",
  time: "Time",
  action: "Action card · no timer",
};

/** Announce phase changes and the ten-second warning, once per phase, on every device showing the table. */
function announcePhase(sp: Spotlight, view: ReturnType<typeof spotlightView>): void {
  const seen = ctx().spSeen;
  const key = `${spTableId()}|${cardKey(sp)}|${view.phase}`;
  if (seen.key !== key) {
    const first = seen.key === "";
    seen.key = key;
    if (!first && sp.current) {
      if (view.phase === "read") {
        const who = spNow(sp);
        announce(`${who ? who + ". " : ""}Read the card: ${sp.readSeconds} seconds.`, "sr-timer");
      } else if (view.phase === "answer") announce(`Answer: ${Math.round(view.total / 1000)} seconds.`, "sr-timer");
      else if (view.phase === "time") announce("Time.", "sr-timer");
    }
  }
  if (view.phase === "answer" && view.running && view.remaining <= 10000 && view.total > 15000 && seen.warned !== key) {
    seen.warned = key;
    announce("10 seconds.", "sr-timer");
  }
}

/** Mark the current phase as already announced (a local action says it its own way). */
function markSeen(warned = false): void {
  const sp = spState();
  const view = spotlightView(sp, serverNow());
  const key = `${spTableId()}|${cardKey(sp)}|${view.phase}`;
  ctx().spSeen.key = key;
  if (warned) ctx().spSeen.warned = key;
}

export function updateTimerUi(): void {
  const clock = byId("sp-clock");
  if (!clock) return;
  const sp = spState();
  const view = spotlightView(sp, serverNow());
  announcePhase(sp, view);
  const label = PHASE_LABEL[view.phase] ?? "Ready";
  const timed = isTimedPhase(view.phase);
  const phase = byId("sp-phase");
  if (phase) phase.textContent = view.running || !timed ? label : `${label} · paused`;
  clock.textContent = fmtClock(view.remaining);
  clock.classList.toggle("is-time", view.phase === "time");
  clock.closest(".sp-clock-wrap")?.classList.toggle("is-action", view.phase === "action");
  const pct = view.phase === "idle" ? 100 : Math.max(0, Math.min(100, view.fraction * 100));
  const bar = document.querySelector<HTMLElement>(".sp-bar span");
  if (bar) bar.style.width = `${pct}%`;
  const run = canRunSpotlight();
  const sk = byId<HTMLButtonElement>("sp-skip");
  if (sk) sk.disabled = !run || view.phase !== "read";
  const pb = byId<HTMLButtonElement>("sp-pause");
  if (pb) {
    pb.disabled = !run || !timed;
    pb.innerHTML = `${view.running || !timed ? `${IC.pause}Pause` : `${IC.play}Resume`} ${keyHint("P")}`;
  }
}

/** A timer transition that has come due on the table shown, which this device may write. */
function dueTransition(now: number): Spotlight | null {
  const stored = storedSp();
  return stored && canRunSpotlight() ? spotlightTick(stored, now) : null;
}

function spTick(): void {
  const c = ctx();
  if (c.view !== "spotlight") {
    stopTicker();
    return;
  }
  const now = serverNow();
  const due = dueTransition(now);
  // One device writes it: the driver. The others keep ticking while it is due, to take over if the driver leaves.
  if (due && c.store.drivesSpotlight(spTableId())) setSp(due);
  updateTimerUi();
  const sp = spState();
  if (!spotlightView(sp, now).running && !dueTransition(now)) stopTicker();
}

export function ensureTicker(): void {
  const c = ctx();
  if (!c.ticker) c.ticker = setInterval(spTick, 200);
}

export function stopTicker(): void {
  const c = ctx();
  if (c.ticker) {
    clearInterval(c.ticker);
    c.ticker = null;
  }
}

// ---------------------------------------------------------------- transitions

function failCapture(msg: string): void {
  ctx().sp.error = msg;
  renderSpotlight();
  byId("sp-text")?.focus();
}

export function spDraw(): void {
  if (!canRunSpotlight()) return;
  const c = ctx();
  const sp = spState();
  const r = spotlightDraw(sp, { players: spPlayers().length, now: serverNow() });
  if (!r.ok) {
    if (r.reason === "card-in-play") return;
    c.sp.error =
      r.reason === "no-players"
        ? "Add the players first, in turn order."
        : r.reason === "game-done"
          ? `${spGameName(sp)} is done. Start ${nextGameName(sp)} to keep going.`
          : "The deck is empty. Shuffle a new deck to keep going.";
    renderSpotlight();
    if (r.reason === "no-players") byId("sp-players")?.focus();
    return;
  }
  setSp(r.spotlight);
  syncDraft(r.spotlight);
  renderSpotlight();
  const ta = byId("sp-text");
  if (ta) ta.focus({ preventScroll: true });
  else byId("sp-draw")?.focus({ preventScroll: true });
}

export function spPause(): void {
  if (!canRunSpotlight()) return;
  const sp = spState();
  const now = serverNow();
  const view = spotlightView(sp, now);
  if (!isTimedPhase(view.phase)) return;
  const next = spotlightTogglePause(sp, now);
  setSp(next);
  markSeen();
  announce(next.running ? "Timer resumed." : "Timer paused.", "sr-timer");
  if (next.running) ensureTicker();
  updateTimerUi();
}

export function spSkip(): void {
  if (!canRunSpotlight()) return;
  const sp = spState();
  const now = serverNow();
  if (spotlightView(sp, now).phase !== "read") return;
  setSp(spotlightStartPhase(sp, "answer", now));
  ensureTicker();
  renderSpotlight();
}

export function spAdjust(deltaSec: number): void {
  if (!canRunSpotlight()) return;
  const sp = spState();
  const now = serverNow();
  const s = spotlightTick(sp, now) ?? sp;
  const next = spotlightAdjust(sp, deltaSec, now);
  setSp(next);
  if (isTimedPhase(s.phase)) {
    markSeen();
    announce(`${fmtClock(next.remaining)} left.`, "sr-timer");
  } else if (s.phase === "time" && s.current && deltaSec > 0) {
    markSeen(true);
    announce(`${deltaSec} more seconds.`, "sr-timer");
    ensureTicker();
  } else {
    toast(`Answer timer set to ${next.answerSeconds} seconds`);
  }
  renderSpotlight();
}

export function spReturnCard(): void {
  if (!canRunSpotlight()) return;
  const sp = spState();
  if (!sp.current) return;
  setSp(spotlightReturnCard(sp));
  renderSpotlight();
  toast("Card returned to the deck");
}

export function spResolve(outcome: OutcomeId): void {
  if (!canRunSpotlight()) return;
  const c = ctx();
  const sp = spState();
  const cur = sp.current;
  if (!cur) return;
  const tid = spTableId();
  const ui0 = c.sp;
  const key = cur.key;
  const aid = isActionKey(key) ? actionIdOf(key) : null;
  const text = str(byId("sp-text") ? fieldValue("sp-text") : ui0.text);
  const askWho = str(byId("sp-ask") ? fieldValue("sp-ask") : ui0.askWho);
  const player = spPlayerAt(cur.turn);
  const nextPlayer = spPlayerAt(cur.turn + sp.dir);
  if (!text && outcome !== "name-it") return failCapture("Type the answer first, or mark it Name it.");
  const before = sp;
  const uiBefore = { ...ui0, text, askWho, error: "" };
  const isFind = outcome === "find-out";
  let fields: Partial<Entry> = {
    table: tid,
    outcome: isFind ? "answered" : outcome,
    text,
    source: "spotlight",
    askWho: isFind ? askWho : "",
    tag: ui0.tag,
    confidential: ui0.conf,
  };
  let next: Spotlight = sp;
  let steps = 1;
  const returnCard = outcome === "name-it";
  if (!aid) {
    const cr = cardOf(key)!;
    fields = {
      ...fields,
      card: cr.code,
      lens: isLensId(cr.lens.id) ? cr.lens.id : null,
      type: isFind ? "find-out" : "answer",
      fromType: isFind ? "answer" : null,
      who: player,
      action: sp.buildOn ? "build-on-it" : null,
      link: sp.buildOn ? ui0.link || null : null,
    };
  } else {
    const linked = entryById(ui0.link);
    const zl = linked && LENS[zoneOf(linked)] ? zoneOf(linked) : ui0.lens;
    const zoneLens = isLensId(zl) ? zl : null;
    if (aid === "their-side") {
      if (!zoneLens && !isFind && outcome !== "name-it")
        return failCapture("Choose the note it responds to, or a lens zone.");
      fields = {
        ...fields,
        action: aid,
        type: isFind ? "find-out" : "their-side",
        fromType: isFind ? "their-side" : null,
        lens: zoneLens,
        link: linked ? linked.id : null,
        who: player,
      };
      if (outcome !== "name-it") next = { ...next, dir: next.dir === 1 ? -1 : 1 };
    } else if (aid === "park-it") {
      fields = {
        ...fields,
        action: aid,
        type: isFind ? "find-out" : "parked",
        fromType: isFind ? "parked" : null,
        who: player,
      };
      if (outcome !== "name-it") steps = 2;
    } else if (aid === "ask-why") {
      if (!zoneLens && !isFind && outcome !== "name-it")
        return failCapture("Choose the pain or number read out, or a lens zone.");
      fields = {
        ...fields,
        action: aid,
        type: isFind ? "find-out" : "cause",
        fromType: isFind ? "cause" : null,
        lens: zoneLens,
        link: linked ? linked.id : null,
        who: nextPlayer,
      };
    } else if (aid === "switch-lens") {
      if (!ui0.lens && outcome !== "name-it") return failCapture("Choose the lens for the next draw.");
      fields = {
        ...fields,
        action: aid,
        type: isFind ? "find-out" : "new-angle",
        fromType: isFind ? "new-angle" : null,
        lens: ui0.lens,
        who: player,
      };
      if (outcome !== "name-it") next = { ...next, nextLens: ui0.lens };
    } else {
      return;
    }
  }
  // Build on it covers only the next card drawn, numbered or action.
  next = { ...next, buildOn: false };
  if (returnCard) next = spotlightReinsert(next, key);
  next = spotlightAdvance(next, spPlayers().length, steps);
  next = { ...next, current: null, phase: "idle", running: false };
  // One commit for the note and the Spotlight.
  setSp(next, { commitNow: false });
  const after = next;
  const e = addEntry(fields);
  // Undo removes the note and, if nothing was drawn since, puts the card back on the stage with the same
  // player, rotation, and draft.
  const u = topUndo();
  if (u) {
    const removeNote = u.fn;
    u.fn = () => {
      removeNote();
      const nowSp = own(ws().spotlights, tid) ?? null;
      if (
        nowSp &&
        !nowSp.current &&
        nowSp.drawn === after.drawn &&
        nowSp.pos === after.pos &&
        nowSp.game === after.game &&
        nowSp.session === after.session &&
        canWriteTableId(tid)
      ) {
        const restored: Spotlight = { ...before, phase: "idle", running: false, remaining: 0, total: 0 };
        setOwn(ws().spotlights, tid, restored);
        const cc = ctx();
        if (spTableId() === tid) {
          cc.sp = uiBefore;
          cc.spCard = cardKey(restored);
        }
      }
    };
  }
  c.sp = { ...SP_UI_BLANK };
  c.spCard = cardKey(after);
  renderSpotlight();
  const nextName = spNow(after);
  const what = outcome === "name-it" ? "Sent back with Name it" : `Saved to ${zoneName(zoneOf(e))}`;
  undoToast(`${what}${nextName ? `. Next: ${isolated(nextName)}` : ""}`);
  byId("sp-draw")?.focus({ preventScroll: true });
}

export async function spShuffle(): Promise<void> {
  if (!canRunSpotlight()) return;
  const sp = spState();
  if (sp.pos > 0) {
    const ok = await confirmDialog({
      title: "Shuffle a new deck?",
      body: "All cards go back into the deck and the turn order starts again. Logged answers stay.",
      confirm: "Shuffle",
    });
    if (!ok) return;
  }
  spNewDeck(sp, sp.game || 0);
  toast("New deck shuffled");
}

export async function spNextGame(): Promise<void> {
  if (!canRunSpotlight()) return;
  const sp = spState();
  const games = spGames(ws().session);
  const next = (sp.game || 0) + 1;
  if (!games || next >= games.length) return;
  if (sp.current) {
    const ok = await confirmDialog({
      title: `Start ${games[next]!.name}?`,
      body: "The card on the stage goes back with the rest of this game's deck. Logged answers stay.",
      confirm: "Start",
    });
    if (!ok) return;
  }
  spNewDeck(sp, next);
  toast(`${games[next]!.name} shuffled`);
}

/** Shuffle a fresh deck for a game, keeping the timer settings. */
function spNewDeck(sp: Spotlight, game: number): void {
  const fresh = newSpotlight({
    session: ws().session,
    table: spTableId(),
    seed: randomSeed(),
    game,
    readSeconds: sp.readSeconds,
    answerSeconds: sp.answerSeconds,
  });
  setSp(fresh);
  ctx().sp = { ...SP_UI_BLANK };
  ctx().spCard = cardKey(fresh);
  stopTicker();
  renderSpotlight();
}

export function spSetPlayers(value: string): void {
  const t = spTable();
  if (!canWriteTableId(t.id)) return;
  t.players = value.split(",").map(str).filter(Boolean);
  ctx().sp.error = "";
  commit();
  renderSpotlight();
  ui.renderHeader();
  byId("sp-draw")?.focus();
}

export function spEditPlayers(value: string): void {
  const t = spTable();
  if (!canWriteTableId(t.id)) return;
  t.players = value.split(",").map(str).filter(Boolean);
  commit();
}

export function spSetting(which: "read" | "answer", raw: string): void {
  if (!canRunSpotlight()) return;
  const v = Math.round(Number(raw));
  if (!Number.isFinite(v) || raw.trim() === "") return;
  const sp = spState();
  const next =
    which === "read"
      ? { ...sp, readSeconds: Math.max(0, Math.min(300, v)) }
      : { ...sp, answerSeconds: Math.max(5, Math.min(600, v)) };
  setSp(next);
  if (next.phase === "idle") updateTimerUi();
}

export function spChooseTable(id: string): void {
  const c = ctx();
  if (!tableById(id)) return;
  c.prefs.spTable = id;
  c.spSeen = { key: "", warned: "" };
  persistPrefs();
  stopTicker();
  keepFocus(renderSpotlight);
}

/** Move cards to the top of the undrawn deck (the companion's test hook). */
export function stackSpotlight(keys: string[]): string[] {
  const sp = spState();
  const order = sp.order.slice();
  const want = keys
    .map((k) => (isActionKey(k) && !k.includes("#") ? order.slice(sp.pos).find((x) => actionIdOf(x) === k) : k))
    .filter((k): k is string => !!k);
  want.forEach((k) => {
    const i = order.indexOf(k, sp.pos);
    if (i >= 0) order.splice(i, 1);
  });
  order.splice(sp.pos, 0, ...want);
  const next = { ...sp, order };
  if (storedSp()) setSp(next);
  else ctx().decks.set(spTableId(), next);
  return next.order.slice(sp.pos, sp.pos + want.length);
}

// ---------------------------------------------------------------- the view

function spTally(): Array<{ lens: Lens; n: number }> {
  const w = ws();
  const es = w.entries.filter((e) => e.session === w.session && e.table === spTableId());
  return sessionLenses().map((l) => ({ lens: l, n: answersIn(es, l.id) }));
}

function composedChallenge(
  lines: readonly WriteOnLine[],
  values: readonly string[][],
): Array<{ html: string; filled: boolean }> {
  return lines.map((line, i) => {
    const parts = line.text.split("___");
    let html = "";
    let filled = false;
    parts.forEach((p, k) => {
      html += esc(typeset(p));
      if (k < parts.length - 1) {
        const v = str(values[i]?.[k]);
        if (v) filled = true;
        html += v ? `<b>${bdi(typeset(v))}</b>` : `<span class="blank">___</span>`;
      }
    });
    return { html, filled };
  });
}

function spStageZoom(): number {
  const vw = window.innerWidth || 1440;
  const vh = window.innerHeight || 900;
  const narrow = vw < 960;
  const availH = narrow ? vh * 0.52 : vh - (byId("topbar")?.offsetHeight || 60) - 110;
  const availW = narrow ? vw - 60 : Math.max(260, (vw - 56 - 28) * 0.42);
  return Number(Math.max(0.9, Math.min(availH / 336, availW / 240, 2.3)).toFixed(3));
}

const reasonHtml = (text: string): string => `<p class="reason">${IC.lock}<span>${esc(text)}</span></p>`;

export function renderSpotlight(): void {
  const c = ctx();
  const host = byId("view-spotlight");
  if (c.view !== "spotlight" || !host) return;
  c.store.showSpotlight(spTableId());
  const w = ws();
  const sp = spState();
  syncDraft(sp);
  const spUi = c.sp;
  const s = SESSION[w.session]!;
  const players = spPlayers();
  const table = spTable();
  const run = canRunSpotlight();
  const cur = sp.current;
  const aid = cur && isActionKey(cur.key) ? actionIdOf(cur.key) : null;
  const zoom = spStageZoom();
  const left = sp.order.length - sp.pos;
  const nowName = spNow(sp);
  const nextName = players.length ? spPlayerAt(spNextTurn(sp)) : "";
  // Who draws after this card once its move is made: Their side reverses play, Park it skips one.
  const afterName = !players.length
    ? ""
    : aid === "their-side"
      ? spPlayerAt(cur!.turn - sp.dir)
      : aid === "park-it"
        ? spPlayerAt(cur!.turn + 2 * sp.dir)
        : nextName;
  const tally = spTally();
  const allMet = tally.every((t) => t.n >= SPOT_TARGET);
  const chal = composedChallenge(CHALLENGE.lines, w.challenge.front);
  const anyChal = chal.some((x) => x.filled);
  const nowIdx = spotlightPlayerIndex(sp, players.length);
  const off = run ? "" : " disabled";

  let capture = "";
  if (!players.length) {
    capture = run
      ? `<section class="panel stack" aria-labelledby="spp-h"><h2 id="spp-h">Who is playing?</h2><p class="muted">Spotlight names each player in turn. Add the players at ${bdi(table.name)}, in turn order.</p>
      <div class="field"><label class="label" for="sp-players">Players in turn order <span class="lbl-note">(comma separated)</span></label><input class="input" id="sp-players" data-fk="sp-players" maxlength="4000" placeholder="For example: Priya, Sam, Jordan, Alex" autocomplete="off"></div>
      <div><button type="button" class="btn btn-primary" data-act="sp-set-players" data-fk="sp-set-players">Save players</button></div></section>`
      : `<section class="panel stack" aria-labelledby="spp-h"><h2 id="spp-h">Who is playing?</h2><p class="muted">The players at ${bdi(table.name)} haven’t been added yet.</p></section>`;
  } else if (cur && run) {
    const outBtns = (): string =>
      `<div class="sp-outcomes">${OUTCOMES.map((o, i) => `<button type="button" class="btn ${i === 0 ? "btn-primary" : "btn-secondary"}" data-act="sp-outcome" data-id="${o.id}" data-fk="spo-${o.id}" aria-keyshortcuts="${i === 0 ? "Enter" : `Alt+${i + 1}`}">${esc(o.label)} ${keyHint(i === 0 ? "Enter" : `${ALT}+${i + 1}`)}</button>`).join("")}</div>`;
    const askField = `<div class="field"><label class="label" for="sp-ask">Who would know <span class="lbl-note">(for Find out)</span></label><input class="input" id="sp-ask" data-fk="sp-ask" value="${esc(spUi.askWho)}" autocomplete="off" maxlength="${LIMITS.name}" placeholder="A name or a role"></div>`;
    const textField = (label: string, hint: string): string =>
      `<div class="field"><label class="label" for="sp-text">${sentenceHtml(label)}</label><textarea class="input" id="sp-text" rows="3" data-fk="sp-text" maxlength="${LIMITS.text}" aria-describedby="sp-text-hint">${esc(spUi.text)}</textarea><p class="hint" id="sp-text-hint">${esc(hint)}</p></div>`;
    const linkSelect = (label: string): string => {
      const cands = linkCandidates(spTableId(), w.session).slice(0, 40);
      return `<div class="field"><label class="label" for="sp-link">${esc(label)}</label><select class="input" id="sp-link" data-fk="sp-link"><option value="">A note not in the log${aid === "ask-why" && anyChal ? " (or the Challenge card’s Today line)" : ""}</option>${cands.map((e) => `<option value="${esc(e.id)}" ${e.id === spUi.link ? "selected" : ""}>${esc(e.confidential ? `${entryCode(e) || zoneName(zoneOf(e))}: confidential note` : plain(linkLabel(e)))}</option>`).join("")}</select></div>`;
    };
    // Number tag and Confidential, as in Log: a shared screen still needs both before the note is saved.
    const metaRow = `<div class="sp-meta">${askField}
      <fieldset class="field"><legend class="label" id="sptag-l">Number</legend><div class="seg" role="radiogroup" aria-labelledby="sptag-l">${[{ id: "", label: "None" }, ...TAGS].map((o) => `<button type="button" role="radio" aria-checked="${(spUi.tag || "") === o.id}" tabindex="${(spUi.tag || "") === o.id ? 0 : -1}" data-act="sp-tag" data-id="${o.id}" data-fk="sptg-${o.id || "none"}" ${o.id ? `title="${ALT}+${o.label[0]}"` : ""}>${esc(o.label)}</button>`).join("")}</div></fieldset>
      <label class="check"><input type="checkbox" id="sp-conf" data-fk="sp-conf" ${spUi.conf ? "checked" : ""}> Confidential</label></div>`;
    const lensPick = (label: string, lenses: Lens[] = sessionLenses()): string =>
      `<fieldset class="field"><legend class="label" id="spl-l">${esc(label)}</legend><div class="seg" role="radiogroup" aria-labelledby="spl-l">${lenses.map((l) => `<button type="button" role="radio" aria-checked="${spUi.lens === l.id}" tabindex="${spUi.lens === l.id || (!spUi.lens && l === lenses[0]) ? 0 : -1}" data-act="sp-lens" data-id="${l.id}" data-fk="spl-${l.id}">${lensTile(l, 22)}${esc(l.name)}</button>`).join("")}</div></fieldset>`;
    if (!aid) {
      const cr = cardOf(cur.key)!;
      capture = `<section class="panel stack" aria-labelledby="spc-h"><h2 id="spc-h">${bdi(nowName)}’s answer to ${esc(cr.code)}${sp.buildOn ? ` · ${esc(ACTION["build-on-it"]!.name)}` : ""}</h2>
        ${sp.buildOn ? linkSelect("Builds on") : ""}
        ${textField("Answer, in the speaker’s words", "One sentence someone could check tomorrow. Say whether a number is measured or a guess.")}
        ${metaRow}${outBtns()}<p class="error">${esc(spUi.error)}</p></section>`;
    } else {
      const a = ACTION[aid]!;
      const effects: Record<string, string> = {
        "their-side": `Play now runs the other way. ${bdi(nowName)} makes the move.`,
        "park-it": `${bdi(nextName)} is skipped. ${bdi(nowName)} makes the move.`,
        "ask-why": `${bdi(nowName)} reads out a pain or number from the log. ${bdi(nextName)} names a cause behind it, then draws as normal.`,
        "build-on-it": `${bdi(nowName)} draws again and answers by building on someone else’s answer.`,
        "switch-lens": `${bdi(nowName)} chooses the lens of the next draw.`,
      };
      let body: string;
      if (aid === "their-side")
        body =
          linkSelect("Responds to (the last answer)") +
          (spUi.link ? "" : lensPick("Lens zone")) +
          textField("Their side", a.move) +
          metaRow +
          outBtns();
      else if (aid === "park-it") body = textField("Parking lot", a.move) + metaRow + outBtns();
      else if (aid === "ask-why")
        body =
          linkSelect("Pain or number read out") +
          (spUi.link ? "" : lensPick("Lens zone")) +
          textField(`Cause, named by ${isolated(nextName)}`, a.move) +
          metaRow +
          outBtns();
      else if (aid === "switch-lens")
        body =
          lensPick(
            "Lens for the next draw",
            spLenses(w.session, sp.game).map((id) => LENS[id]!),
          ) +
          textField("New angle", a.move) +
          metaRow +
          outBtns();
      else
        body = `<div class="sp-draw-row"><button type="button" class="btn btn-accent" id="sp-draw" data-act="sp-draw" data-fk="sp-draw" aria-keyshortcuts="Space">Draw again ${keyHint("Space")}</button></div>`;
      capture = `<section class="panel stack" aria-labelledby="spc-h"><div class="sp-effect">${darkTile(a.glyph, 48)}<div><h3 id="spc-h">${esc(a.name)}: ${esc(a.effect)}</h3><p class="muted">${effects[aid] ?? ""}</p></div></div>${body}<p class="error">${esc(spUi.error)}</p></section>`;
    }
  }
  const drawDisabled = !!cur && aid !== "build-on-it";
  const games = spGames(w.session);
  const hasNext = spotlightHasNextGame(sp);
  const follow = run
    ? ""
    : reasonHtml(lockText() ?? "A facilitator or this table’s scribe runs its Spotlight. You follow it live here.");
  const stageNotice =
    run && !cur && players.length && !left
      ? hasNext
        ? `${spGameName(sp)} is done. Start the next game to keep going.`
        : "The deck is empty. Shuffle a new deck in Spotlight settings to keep going."
      : "";
  setHtml(
    host,
    `
    <h1 class="sr-only" id="spot-h" tabindex="-1">Spotlight</h1>
    <div class="sp-grid">
      <div class="sp-stage" id="sp-stage">
        ${cur ? cardHtml(cur.key, zoom) : cardBackHtml(zoom)}
        <p class="sp-deckline"><b>${left}</b> of ${sp.order.length} cards left · ${games ? esc(spGameName(sp)) : `${esc(s.name)} deck`}</p>
      </div>
      <div class="sp-side">
        ${follow}
        <div class="sp-top">
          <section class="panel sp-turn" aria-labelledby="turn-h">
            <h2 class="eyebrow" id="turn-h">${cur ? "Now answering" : "Next to draw"}</h2>
            <p class="sp-player">${players.length ? (cur && aid === "ask-why" ? `${bdi(nowName)}, then ${bdi(nextName)}` : bdi(nowName)) : "Add players"}</p>
            ${
              players.length
                ? `<p class="sp-next">${cur && aid === "ask-why" ? `<b>${bdi(nextName)}</b> explains, then draws` : `Then <b>${bdi(afterName)}</b>`}${(aid === "their-side" ? -sp.dir : sp.dir) < 0 ? " · play is reversed" : ""}</p>
            <ol class="sp-order" aria-label="Turn order">${players.map((p, i) => `<li${i === nowIdx ? ' class="is-now" aria-current="true"' : ""}>${bdi(p)}</li>`).join("")}</ol>`
                : ""
            }
          </section>
          <section class="panel sp-clock-wrap" aria-labelledby="sp-phase">
            <h2 class="sp-phase" id="sp-phase">Ready</h2>
            <p class="sp-clock" id="sp-clock" role="timer" aria-live="off">0:00</p>
            <p class="sp-noclock">The same player draws again. The timer starts with the next card.</p>
            <div class="sp-bar" aria-hidden="true"><span></span></div>
            ${
              run
                ? `<div class="sp-ctrl">
              <button type="button" class="btn btn-secondary" id="sp-pause" data-act="sp-pause" data-fk="sp-pause" aria-keyshortcuts="P Alt+P">${IC.pause}Pause ${keyHint("P")}</button>
              <button type="button" class="btn btn-secondary" id="sp-skip" data-act="sp-skip" data-fk="sp-skip" ${spotlightView(sp, serverNow()).phase === "read" ? "" : "disabled"} aria-keyshortcuts="S Alt+S">${IC.skip}Answer now ${keyHint("S")}</button>
              <span class="sp-adj"><button type="button" class="btn btn-secondary" data-act="sp-minus" aria-label="Take off 5 seconds" title="Take off 5 seconds (-)" data-fk="sp-minus">−5</button><button type="button" class="btn btn-secondary" data-act="sp-plus" aria-label="Add 5 seconds" title="Add 5 seconds (+)" data-fk="sp-plus">+5</button></span>
            </div>`
                : ""
            }
          </section>
        </div>
        ${
          stageNotice
            ? `<p class="error">${esc(stageNotice)}</p>${hasNext ? `<div class="row"><button type="button" class="btn btn-accent" data-act="sp-next-game" data-fk="sp-next-game-empty">Start ${esc(nextGameName(sp))}</button></div>` : ""}`
            : ""
        }
        ${run && !cur && players.length ? `<div class="sp-draw-row"><button type="button" class="btn btn-accent" id="sp-draw" data-act="sp-draw" data-fk="sp-draw" aria-keyshortcuts="Space" ${drawDisabled || !left ? "disabled" : ""}>${sp.drawn ? "Draw" : "Draw the first card"} ${keyHint("Space")}</button>${cur ? "" : `<p class="muted">${esc(s.bar)}</p>`}</div>${spUi.error ? `<p class="error">${esc(spUi.error)}</p>` : ""}` : ""}
        ${capture}
        <div class="sp-top">
          <section class="panel" aria-labelledby="tally-h">
            <div class="panel-head panel-head--wrap"><h2 id="tally-h">Answers by lens</h2><span class="muted user-text">${bdi(table.name)}</span></div>
            <ul class="tally">${tally.map((t) => `<li>${lensTile(t.lens, 30)}<span class="nm">${esc(t.lens.name)}</span><span class="n">${t.n >= SPOT_TARGET ? `<span class="met" aria-hidden="true">${IC.check}</span>` : ""}${t.n}<span class="of"> / ${SPOT_TARGET}</span></span></li>`).join("")}</ul>
            <p class="${allMet ? "tally-done" : "muted"}" style="margin-top:12px;font-size:14px">${allMet ? "Every lens has three answers." : "The room aims for at least three answers in every lens."}</p>
          </section>
          <section class="panel" aria-labelledby="sch-h">
            <div class="panel-head"><h2 id="sch-h">${esc(CHALLENGE.title)}</h2></div>
            ${
              anyChal
                ? `<div class="chal-text">${chal
                    .filter((x) => x.filled)
                    .map((x) => `<p>${x.html}</p>`)
                    .join("")}</div>`
                : `<p class="muted">Write the Challenge card in Setup so remote players can see it here.</p>`
            }
          </section>
        </div>
        <details class="panel" id="sp-settings" ${c.spSettingsOpen ? "open" : ""}>
          <summary class="h2 sp-set-sum" data-fk="sp-set-sum">Spotlight settings</summary>
          <div class="stack" style="margin-top:16px">
            ${w.tables.length > 1 ? `<div class="field"><span class="label" id="spt-l">Table</span><div class="seg seg--names" role="radiogroup" aria-labelledby="spt-l">${w.tables.map((t) => `<button type="button" role="radio" aria-checked="${t.id === table.id}" tabindex="${t.id === table.id ? 0 : -1}" data-act="sp-table" data-id="${esc(t.id)}" data-fk="spt-${esc(t.id)}">${bdi(t.name)}</button>`).join("")}</div></div>` : ""}
            <div class="grid-2">
              <div class="field"><label class="label" for="sp-read">Read time (seconds)</label><input class="input" id="sp-read" type="number" min="0" max="300" step="5" value="${esc(sp.readSeconds)}" data-bind="sp-read"${off}></div>
              <div class="field"><label class="label" for="sp-ans">Answer time (seconds)</label><input class="input" id="sp-ans" type="number" min="5" max="600" step="5" value="${esc(sp.answerSeconds)}" data-bind="sp-ans"${off}></div>
            </div>
            ${players.length ? `<div class="field"><label class="label" for="sp-players-edit">Players in turn order</label><input class="input" id="sp-players-edit" data-bind="sp-players" value="${esc(players.join(", "))}" autocomplete="off" maxlength="4000"${off}></div>` : ""}
            ${run ? `<div class="row"><button type="button" class="btn btn-secondary" data-act="sp-shuffle" data-fk="sp-shuffle">${IC.shuffle}Shuffle a new deck</button>${hasNext ? `<button type="button" class="btn btn-secondary" data-act="sp-next-game" data-fk="sp-next-game">Start ${esc(nextGameName(sp))}</button>` : ""}${cur ? `<button type="button" class="btn btn-ghost" data-act="sp-return" data-fk="sp-return">${IC.back}Return this card to the deck</button>` : ""}</div>` : ""}
          </div>
        </details>
      </div>
    </div>`,
  );
  sayOnce("stage", stageNotice);
  sayOnce("error", spUi.error);
  updateTimerUi();
  const now = serverNow();
  if (spotlightView(sp, now).running || dueTransition(now)) ensureTicker();
}
RENDER.spotlight = renderSpotlight;

/** Read a Spotlight message out when it appears or changes. A re-render for someone else's change keeps quiet. */
function sayOnce(slot: "stage" | "error", text: string): void {
  const seen = ctx().spNotice;
  if (seen[slot] === text) return;
  seen[slot] = text;
  if (text) announce(text, "sr-timer");
}
