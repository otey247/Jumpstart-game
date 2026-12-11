// Setup: the client, the session deck, the Challenge card (and the use case in a deep dive), the tables, and
// the workshops list. Meta fields are for facilitators; the tables registry changes through the store's
// registry operations (facilitators); players and the use case are for facilitators and that table's scribes.

import { CHALLENGE, LENS, SESSION, SESSIONS, deckSize, isSessionId, str, typeset, type WriteOnLine } from "@gt/content";
import { CARDS, CHALLENGE_FIT_STEPS, measureOverflow } from "@gt/content/cards";
import { LIMITS, isoDate, newId, nowIso, todayIso, type OfflineWorkshop } from "@gt/model";
import { StoreError, type StoreMode } from "../store/types.ts";
import { $, $$, IC, byId, esc, lensTile, plural, setHtml } from "./dom.ts";
import { announce, carryToast, toast } from "./feedback.ts";
import { confirmDialog } from "./dialogs.ts";
import { logReset } from "./log.ts";
import { switcherItems, workshopTitle, wsSummaryParts } from "./shell.ts";
import {
  RENDER,
  canEditMeta,
  canWriteTableId,
  commit,
  ctx,
  isFacilitator,
  persistPrefs,
  tableById,
  ui,
  ws,
} from "./state.ts";

// ---------------------------------------------------------------- the Challenge card

function challengeLinesHtml(
  lines: readonly WriteOnLine[],
  values: readonly string[][],
  bind: string,
  extra: string,
  disabled: boolean,
): string {
  return lines
    .map((line, i) => {
      const parts = line.text.split("___");
      const row: string[] = [];
      parts.forEach((p, k) => {
        if (p.trim()) row.push(`<span class="t">${esc(typeset(p.trim()))}</span>`);
        if (k < parts.length - 1) {
          const label = `${line.text.replace(/___/g, "blank")}${parts.length > 2 ? `, blank ${k + 1} of ${parts.length - 1}` : ""}${line.hint ? ` (${line.hint})` : ""}`;
          row.push(
            `<input class="input" type="text" data-bind="${bind}" ${extra} data-line="${i}" data-blank="${k}" id="${bind}-${i}-${k}" aria-label="${esc(label)}" value="${esc(values[i]?.[k] ?? "")}" autocomplete="off" maxlength="${LIMITS.blank}"${disabled ? " disabled" : ""}>`,
          );
        }
      });
      return `<div class="cl"><div class="cl-row">${row.join("")}</div>${line.hint ? `<p class="hint">${esc(typeset(line.hint))}</p>` : ""}</div>`;
    })
    .join("");
}

function challengeCardHtml(side: "front" | "back", values: readonly string[][], client: string, fitStep = 0): string {
  const key = `challenge-${side}${client ? "-named" : ""}`;
  const box = document.createElement("div");
  box.innerHTML = Object.prototype.hasOwnProperty.call(CARDS, key) ? CARDS[key]! : "";
  if (client) {
    const eb = box.querySelector(".gt-jeyebrow");
    if (eb) eb.textContent = client;
  }
  if (fitStep) box.querySelector(".gt-card")?.classList.add(`gt-fill-${fitStep}`);
  box.querySelectorAll(".gt-wline").forEach((li, i) => {
    const vals = values[i] ?? [];
    let any = false;
    li.querySelectorAll(".gt-blank").forEach((b, k) => {
      const v = str(vals[k]);
      b.textContent = typeset(v);
      if (v) any = true;
    });
    if (any) {
      li.classList.add("gt-wline--filled");
      li.querySelector(".gt-hint")?.remove();
    }
  });
  return box.innerHTML;
}

/**
 * Draw the printed preview of a Challenge card and the note under it. The note is read out (`say`) only when the
 * person's own typing changes it: a re-render for someone else's change keeps quiet.
 */
export function renderChallengePreview(side: "front" | "back", say = false): void {
  const w = ws();
  const host = byId(`preview-${side}`);
  if (!host) return;
  let values = w.challenge.front;
  if (side === "back") {
    const t = tableById(ctx().useCaseTable) ?? w.tables[0];
    if (!t) return;
    values = t.useCase;
  }
  const width = Math.max(220, host.clientWidth || 300);
  const zoom = Number((width / 480).toFixed(3));
  // Same text-size steps the print build uses for a client edition: take the largest size at which nothing overflows.
  let step = 0;
  let over: unknown[] = [];
  for (; step <= CHALLENGE_FIT_STEPS; step++) {
    host.innerHTML = `<div class="cardzoom" style="zoom:${zoom}">${challengeCardHtml(side, values, w.client, step)}</div>`;
    over = measureOverflow(host);
    if (!over.length || step === CHALLENGE_FIT_STEPS) break;
  }
  const note = byId(`preview-${side}-note`);
  if (!note) return;
  note.classList.toggle("is-over", over.length > 0);
  let msg = "This is how the printed card reads.";
  if (over.length) {
    const tpl = side === "back" ? CHALLENGE.back.lines : CHALLENGE.lines;
    const longest = tpl
      .map((l, i) => ({
        label:
          l.text
            .split("___")[0]!
            .replace(/[\s,:]+$/, "")
            .trim() ||
          l.hint ||
          "",
        len: (values[i] ?? []).join(" ").length,
      }))
      .filter((l) => l.len)
      .sort((a, b) => b.len - a.len)
      .slice(0, 2)
      .map((l) => `“${l.label}”`);
    msg = `Too long to print, even in smaller type.${longest.length ? ` Shorten ${longest.join(" or ")},` : " Shorten the wording,"} or print the card blank and write it by hand.`;
  } else if (step) msg = "This is how the printed card reads. The wording prints in slightly smaller type so it fits.";
  if (note.textContent === msg) return;
  note.textContent = msg;
  if (say) announce(msg);
}

// ---------------------------------------------------------------- the view

const PENDING_TEXT: Record<string, string> = {
  adding: "Adding the table…",
  renaming: "Saving the name…",
  moving: "Moving the table…",
  removing: "Removing the table…",
};

/** What the Tables panel says about tables: on a hosted workshop every device shares them. */
const TABLES_NOTE: Record<StoreMode, string> = {
  local: "One scribe usually logs one table. Add every table you log on this device.",
  hosted: "One scribe usually logs one table. Add a table for each group in the room.",
};

const reasonHtml = (text: string): string => `<p class="reason">${IC.lock}<span>${esc(text)}</span></p>`;

function metaReason(what: string): string {
  if (canEditMeta()) return "";
  return reasonHtml(
    ctx().store.grant.archived
      ? "This workshop is archived. It can be read but not changed."
      : `Only facilitators can change ${what}.`,
  );
}

function tablesReason(): string {
  const g = ctx().store.grant;
  if (g.archived) return reasonHtml("This workshop is archived. It can be read but not changed.");
  if (isFacilitator()) return "";
  if (g.role === "scribe")
    return reasonHtml(
      "Only facilitators can add, rename, reorder, or remove tables. You can change the players at your table.",
    );
  return reasonHtml("Only facilitators can add, rename, reorder, or remove tables.");
}

export function renderSetup(): void {
  const c = ctx();
  const w = ws();
  const s = SESSION[w.session]!;
  const caps = c.store.capabilities;
  const fac = isFacilitator();
  const meta = canEditMeta();
  if (!tableById(c.useCaseTable)) c.useCaseTable = w.tables[0]?.id ?? null;
  const ucTable = tableById(c.useCaseTable);
  const items = switcherItems();
  const decks = SESSIONS.map(
    (d) => `
    <button type="button" class="deck" role="radio" aria-checked="${d.id === w.session}" tabindex="${d.id === w.session ? 0 : -1}" data-act="session" data-id="${d.id}" data-fk="deck-${d.id}"${meta ? "" : " disabled"}>
      <span class="deck-name"><span>${esc(d.name)}</span><span class="deck-radio" aria-hidden="true"></span></span>
      <span class="deck-when">${esc(d.when)}</span>
      <span class="deck-lenses">${d.lenses.map((id) => `<span class="deck-lens">${lensTile(LENS[id]!, 22)}${esc(LENS[id]!.name)}</span>`).join("")}</span>
      <span class="deck-meta">${deckSize(d)} cards · ${d.games ? `${d.games.length} games of ${d.games[0]!.minutes} minutes` : `${d.roundMinutes}-minute round`}</span>
    </button>`,
  ).join("");
  const n = w.tables.length;
  const tables = w.tables
    .map((t, i) => {
      const pending = c.store.pendingTable(t.id);
      const players = canWriteTableId(t.id);
      const move = fac
        ? `<div class="trow-move"><button type="button" class="icon-btn" data-act="move-table" data-id="${esc(t.id)}" data-dir="-1" aria-label="Move ${esc(t.name)} up" data-fk="mu-${esc(t.id)}"${i === 0 || pending === "removing" ? " disabled" : ""}>${IC.up}</button><button type="button" class="icon-btn" data-act="move-table" data-id="${esc(t.id)}" data-dir="1" aria-label="Move ${esc(t.name)} down" data-fk="md-${esc(t.id)}"${i === n - 1 || pending === "removing" ? " disabled" : ""}>${IC.down}</button></div>`
        : "";
      const remove = fac
        ? `<button type="button" class="icon-btn" data-act="remove-table" data-id="${esc(t.id)}" aria-label="Remove ${esc(t.name)}" ${n < 2 || pending === "removing" ? "disabled" : ""} data-fk="rt-${esc(t.id)}">${IC.trash}</button>`
        : "";
      return `
    <div class="trow${fac ? " trow--move" : ""}" data-table="${esc(t.id)}">
      <div class="field"><label class="label" for="tn-${esc(t.id)}">Table name</label><input class="input" id="tn-${esc(t.id)}" data-bind="table-name" data-table="${esc(t.id)}" value="${esc(t.name)}" autocomplete="off" maxlength="${LIMITS.name}"${fac && pending !== "removing" ? "" : " disabled"}></div>
      <div class="field"><label class="label" for="tp-${esc(t.id)}">Players in turn order <span class="lbl-note">(optional, comma separated)</span></label><input class="input" id="tp-${esc(t.id)}" data-bind="table-players" data-table="${esc(t.id)}" value="${esc(t.players.join(", "))}" autocomplete="off" maxlength="4000" placeholder="Used by Spotlight to name the next player"${players ? "" : " disabled"}></div>
      ${move}${remove}
      ${pending ? `<p class="trow-status">${esc(PENDING_TEXT[pending] ?? "")}</p>` : ""}
    </div>`;
    })
    .join("");
  const host = byId("view-setup");
  if (!host) return;
  const canDup = caps.createWorkshops;
  const canImport = caps.createWorkshops || fac;
  setHtml(
    host,
    `
    <div class="vhead">
      <div><h1 id="setup-h">Set up the workshop</h1><p class="lead">The client, today’s session deck, the Challenge card, and the tables.</p></div>
      <div class="vhead-actions">
        ${canDup ? `<button type="button" class="btn btn-secondary" data-act="dup-ws" title="Copies the client, Challenge card, and tables, without notes">${IC.copy}Duplicate setup</button>` : ""}
        ${caps.deleteWorkshop ? `<button type="button" class="btn btn-ghost" data-act="del-ws">${IC.trash}Delete workshop</button>` : ""}
      </div>
    </div>
    <div class="setup-grid">
      <aside class="panel ws-list" aria-labelledby="wsl-h">
        <h2 id="wsl-h">Workshops</h2>
        <div class="ws-items">${items.map((x) => `<button type="button" class="ws-item" data-act="switch-ws" data-id="${esc(x.id)}" aria-current="${x.id === w.id}"><span class="t">${esc(workshopTitle(x.client))}</span><span class="s">${esc(wsSummaryParts({ ...x, notes: null }).join(" · "))}${x.notes === null ? "" : `<br>${esc(plural(x.notes, "note"))}`}</span></button>`).join("")}</div>
        ${
          caps.createWorkshops || canImport
            ? `<div class="stack ws-list-actions" style="gap:8px">
          ${caps.createWorkshops ? `<button type="button" class="btn btn-primary" data-act="new-ws">${IC.plus}New workshop</button>` : ""}
          ${canImport ? `<button type="button" class="btn btn-secondary" data-act="import">${IC.upload}Import a backup</button>` : ""}
        </div>`
            : ""
        }
      </aside>
      <div class="setup-main">
        <section class="panel" aria-labelledby="ws-h">
          <div class="panel-head"><h2 id="ws-h">Workshop</h2></div>
          ${metaReason("the client and date")}
          <div class="grid-2">
            <div class="field"><label class="label" for="f-client">Client name</label><input class="input" id="f-client" data-bind="client" value="${esc(w.client)}" autocomplete="off" maxlength="${LIMITS.name}" placeholder="For example, Contoso"${meta ? "" : " disabled"}></div>
            <div class="field"><label class="label" for="f-date">Workshop date</label><input class="input" id="f-date" type="date" data-bind="date" value="${esc(w.date)}"${meta ? "" : " disabled"}></div>
          </div>
        </section>
        <section class="panel" aria-labelledby="deck-h">
          <div class="panel-head"><div><h2 id="deck-h">Session deck</h2><p class="sub">Log, Spotlight, and Board follow the session you choose. Notes keep the session they were logged in.</p></div></div>
          ${metaReason("the session deck")}
          <div class="decks" role="radiogroup" aria-labelledby="deck-h">${decks}</div>
        </section>
        <section class="panel" aria-labelledby="chal-h">
          <div class="panel-head"><h2 id="chal-h">${esc(CHALLENGE.title)}</h2></div>
          ${metaReason("the Challenge card")}
          <div class="chal">
            <div><p class="guidance">${esc(typeset(CHALLENGE.guidance))}</p><div class="chal-lines">${challengeLinesHtml(CHALLENGE.lines, w.challenge.front, "front", "", !meta)}</div></div>
            <div class="chal-preview"><div class="preview-frame" id="preview-front"></div><p class="preview-note" id="preview-front-note"></p></div>
          </div>
        </section>
        ${
          w.session === "deep-dive" && ucTable
            ? `
        <section class="panel" aria-labelledby="uc-h">
          <div class="panel-head"><div><h2 id="uc-h">${esc(CHALLENGE.back.title)}</h2><p class="sub">${esc(typeset(s.challengeNote ?? ""))}</p></div></div>
          ${w.tables.length > 1 ? `<div class="seg" role="radiogroup" aria-label="Table" style="margin-bottom:18px">${w.tables.map((t) => `<button type="button" role="radio" aria-checked="${t.id === ucTable.id}" tabindex="${t.id === ucTable.id ? 0 : -1}" data-act="uc-table" data-id="${esc(t.id)}" data-fk="uc-${esc(t.id)}">${esc(t.name)}</button>`).join("")}</div>` : ""}
          ${canWriteTableId(ucTable.id) ? "" : reasonHtml("Only facilitators and this table’s scribes can change its use case.")}
          <div class="chal">
            <div><p class="guidance">${esc(typeset(CHALLENGE.back.guidance))}</p><div class="chal-lines">${challengeLinesHtml(CHALLENGE.back.lines, ucTable.useCase, "usecase", `data-table="${esc(ucTable.id)}"`, !canWriteTableId(ucTable.id))}</div></div>
            <div class="chal-preview"><div class="preview-frame" id="preview-back"></div><p class="preview-note" id="preview-back-note"></p></div>
          </div>
        </section>`
            : ""
        }
        <section class="panel" aria-labelledby="tables-h">
          <div class="panel-head"><div><h2 id="tables-h">Tables</h2><p class="sub">${esc(TABLES_NOTE[c.store.mode])}</p></div>${fac ? `<button type="button" class="btn btn-secondary" data-act="add-table">${IC.plus}Add table</button>` : ""}</div>
          ${tablesReason()}
          <div class="tables">${tables}</div>
        </section>
      </div>
    </div>`,
  );
  renderChallengePreview("front");
  if (w.session === "deep-dive") renderChallengePreview("back");
}
RENDER.setup = renderSetup;

// ---------------------------------------------------------------- editing

const splitPlayers = (v: string): string[] => v.split(",").map(str).filter(Boolean);

function registryError(err: unknown): void {
  toast(err instanceof StoreError ? err.message : "That change couldn't be saved. Try again.");
}

/** Typing in a Setup field. Returns false when the field is not a Setup field. */
export function onSetupInput(el: HTMLInputElement): boolean {
  const w = ws();
  const bind = el.dataset.bind;
  if (bind === "client") {
    if (!canEditMeta()) return true;
    w.client = el.value;
    commit();
    ui.renderHeader();
    const item = $$<HTMLElement>(".ws-item")
      .find((x) => x.dataset.id === w.id)
      ?.querySelector(".t");
    if (item) item.textContent = workshopTitle(w.client);
    renderChallengePreview("front", true);
    renderChallengePreview("back", true);
    return true;
  }
  if (bind === "date") {
    if (!canEditMeta()) return true;
    w.date = isoDate(el.value) || w.date;
    commit();
    ui.renderHeader();
    return true;
  }
  if (bind === "front") {
    if (!canEditMeta()) return true;
    const line = w.challenge.front[Number(el.dataset.line)];
    const blank = Number(el.dataset.blank);
    if (line && blank >= 0 && blank < line.length) line[blank] = el.value;
    commit();
    renderChallengePreview("front", true);
    return true;
  }
  if (bind === "usecase") {
    const t = tableById(el.dataset.table);
    if (!t || !canWriteTableId(t.id)) return true;
    const line = t.useCase[Number(el.dataset.line)];
    const blank = Number(el.dataset.blank);
    if (line && blank >= 0 && blank < line.length) line[blank] = el.value;
    commit();
    renderChallengePreview("back", true);
    return true;
  }
  if (bind === "table-name") {
    const id = el.dataset.table ?? "";
    if (!isFacilitator() || !tableById(id)) return true;
    ctx().store.renameTable(id, el.value).catch(registryError);
    return true;
  }
  if (bind === "table-players") {
    const t = tableById(el.dataset.table);
    if (!t || !canWriteTableId(t.id)) return true;
    t.players = splitPlayers(el.value);
    commit();
    return true;
  }
  return false;
}

/** A Setup field lost focus after a change. */
export function onSetupChange(el: HTMLInputElement): boolean {
  const bind = el.dataset.bind;
  if (bind !== "table-name" && bind !== "table-players") return false;
  ui.renderHeader();
  if (bind === "table-players") el.value = (tableById(el.dataset.table) ?? { players: [] }).players.join(", ");
  return true;
}

export function chooseSession(id: string): void {
  const w = ws();
  if (!canEditMeta() || !isSessionId(id) || w.session === id) return;
  w.session = id;
  logReset(false);
  ctx().log.lens = null;
  commit();
  ui.rerender();
  announce(`${SESSION[id]!.name} deck selected`);
}

export function chooseUseCaseTable(id: string): void {
  const c = ctx();
  if (!tableById(id)) return;
  c.useCaseTable = id;
  c.prefs.useCaseTable = id;
  persistPrefs();
  ui.rerender();
}

export function addTable(): void {
  const s = ctx().store;
  const p = s.addTable();
  // The new table shows at once while the request is on its way.
  ui.rerender();
  const ins = $$<HTMLInputElement>("[data-bind='table-name']");
  const last = ins[ins.length - 1];
  if (last) {
    last.focus();
    last.select();
  }
  p.catch(registryError);
}

export async function removeTable(id: string): Promise<void> {
  const w = ws();
  const t = tableById(id);
  if (!t || w.tables.length < 2 || !isFacilitator()) return;
  const n = w.entries.filter((e) => e.table === id).length;
  if (n) {
    const ok = await confirmDialog({
      title: `Remove ${t.name}?`,
      body: `${plural(n, "note")} logged at ${t.name} will be removed with it.`,
      confirm: "Remove table and notes",
    });
    if (!ok) return;
  }
  const p = ctx().store.removeTable(id);
  ui.rerender();
  p.catch(registryError);
}

export function moveTable(id: string, dir: number): void {
  if (!isFacilitator()) return;
  const order = ws().tables.map((t) => t.id);
  const i = order.indexOf(id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= order.length) return;
  [order[i], order[j]] = [order[j]!, order[i]!];
  const s = ctx().store;
  const moves: Array<Promise<void>> = [];
  order.forEach((tid, pos) => {
    const t = tableById(tid);
    if (t && t.position !== pos) moves.push(s.moveTable(tid, pos));
  });
  ui.rerender();
  const name = tableById(id)?.name ?? "";
  Promise.all(moves).then(() => announce(`${name} moved ${dir < 0 ? "up" : "down"}`), registryError);
  // Keep focus on the same control after the row moved.
  const again = $$<HTMLButtonElement>("[data-act='move-table']").find(
    (b) => b.dataset.id === id && b.dataset.dir === String(dir < 0 ? -1 : 1) && !b.disabled,
  );
  (again ?? $(`[data-fk="rt-${id}"]`))?.focus();
}

// ---------------------------------------------------------------- workshops

export function switchWorkshop(id: string): void {
  const c = ctx();
  if (id === c.store.workshopId) return;
  const target = (c.workshops ?? []).find((x) => x.id === id);
  if (!target) return;
  carryToast(`Opened ${workshopTitle(target.client)}`);
  c.host.navigate(c.host.href(id, c.view));
}

export async function newWorkshop(): Promise<void> {
  const c = ctx();
  if (!c.store.capabilities.createWorkshops) return;
  try {
    const created = await c.store.createWorkshop();
    carryToast("New workshop created", "f-client");
    c.host.navigate(c.host.href(created.id, "setup"));
  } catch (err) {
    toast(err instanceof StoreError ? err.message : "A new workshop couldn't be created. Try again.");
  }
}

export async function duplicateWorkshop(): Promise<void> {
  const c = ctx();
  if (!c.store.capabilities.createWorkshops) return;
  const w = ws();
  const now = nowIso();
  const copy: OfflineWorkshop = {
    id: newId("ws"),
    client: w.client ? `${w.client} (copy)` : "",
    date: w.date || todayIso(),
    session: w.session,
    challenge: { front: w.challenge.front.map((l) => [...l]) },
    tables: w.tables.map((t) => ({
      id: newId("t"),
      name: t.name,
      players: [...t.players],
      useCase: t.useCase.map((l) => [...l]),
    })),
    entries: [],
    spotlight: null,
    ui: {},
    createdAt: now,
    updatedAt: now,
  };
  try {
    const created = await c.store.importWorkshop(copy);
    carryToast("Setup duplicated without notes");
    c.host.navigate(c.host.href(created.id, c.view));
  } catch (err) {
    toast(err instanceof StoreError ? err.message : "The setup couldn't be duplicated. Try again.");
  }
}

export async function deleteWorkshop(): Promise<void> {
  const c = ctx();
  if (!c.store.capabilities.deleteWorkshop) return;
  const w = ws();
  const ok = await confirmDialog({
    title: `Delete ${w.client || "this workshop"}?`,
    body: `This removes the workshop and its ${plural(w.entries.length, "note")} for everyone working on it. Download a backup first if you might need them.`,
    confirm: "Delete workshop",
  });
  if (!ok) return;
  try {
    const { href } = await c.store.deleteWorkshop();
    if (href) {
      carryToast("Workshop deleted");
      c.host.navigate(href);
      return;
    }
    ui.rerender();
    toast("Workshop deleted");
  } catch (err) {
    toast(err instanceof StoreError ? err.message : "The workshop couldn't be deleted. Try again.");
  }
}
