// Dialogs: the note editor drawer, confirm and choice dialogs, and help, as in the companion.

import {
  FIND_GROUPS,
  LENSES,
  LENS_TYPES,
  OUTCOMES,
  SESSIONS,
  SPOT,
  TAGS,
  TYPES,
  ZONES,
  cardOf,
  isEntryTypeId,
  isFindGroupId,
  isLensId,
  isOutcomeId,
  isSessionId,
  isTagId,
  str,
  typeset,
} from "@gt/content";
import {
  ALT,
  IC,
  MOD,
  byFocusKey,
  byId,
  cardHtml,
  esc,
  fieldValue,
  focusSpot,
  plain,
  refocusDropped,
  sentenceHtml,
  setFieldValue,
} from "./dom.ts";
import { deleteEntry, entryCode, linkCandidates, linkLabel, typeName } from "./entries.ts";
import { toast } from "./notify.ts";
import { canWriteEntry, commit, ctx, entryById, lockText, ui, writableTables } from "./state.ts";

// ---------------------------------------------------------------- note editor

export function openEditor(id: string): void {
  const e = entryById(id);
  if (!e || !canWriteEntry(e)) return;
  const c = ctx();
  c.editingId = id;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  c.drawerReturnFk = active?.dataset.fk ?? null;
  const d = byId<HTMLDialogElement>("drawer");
  if (!d) return;
  const lensOpts = LENSES.map(
    (l) => `<option value="${l.id}" ${e.lens === l.id ? "selected" : ""}>${esc(l.name)}</option>`,
  ).join("");
  const cands = linkCandidates(null, null)
    .filter((x) => x.id !== e.id)
    .slice(0, 60);
  // Keep the note's current parent selectable, however old it is, so saving never drops the link.
  const curLink = entryById(e.link);
  if (curLink && !cands.some((x) => x.id === curLink.id)) cands.unshift(curLink);
  // Notes move only between tables this person can write.
  const tables = writableTables();
  d.innerHTML = `<form class="drawer-inner" id="edit-form" method="dialog" novalidate>
    <div class="drawer-head"><h2 id="drawer-title">Edit ${esc(entryCode(e) || typeName(e.type).toLowerCase())} note</h2><button type="button" class="icon-btn" data-act="close-drawer" aria-label="Close">${IC.close}</button></div>
    <div class="drawer-body">
      <div class="grid-2">
        <div class="field"><label class="label" for="ed-type">Entry type</label><select class="input" id="ed-type">${TYPES.map((t) => `<option value="${esc(t.id)}" ${e.type === t.id ? "selected" : ""}>${esc(t.label)}</option>`).join("")}</select></div>
        <div class="field"><label class="label" for="ed-outcome">Outcome</label><select class="input" id="ed-outcome">${OUTCOMES.filter(
          (x) => x.id !== "find-out",
        )
          .map((x) => `<option value="${esc(x.id)}" ${e.outcome === x.id ? "selected" : ""}>${esc(x.label)}</option>`)
          .join("")}</select></div>
        <div class="field"><label class="label" for="ed-card">Card code <span class="lbl-note">(optional)</span></label><input class="input" id="ed-card" value="${esc(e.card || "")}" autocomplete="off" spellcheck="false" maxlength="8" placeholder="For example, F4"></div>
        <div class="field"><label class="label" for="ed-lens">Lens zone</label><select class="input" id="ed-lens"><option value="">None</option>${lensOpts}</select></div>
      </div>
      <div class="field"><label class="label" for="ed-text">Text</label><textarea class="input" id="ed-text" rows="4" maxlength="4000">${esc(e.text)}</textarea></div>
      <div class="grid-2">
        <div class="field"><label class="label" for="ed-who">Who</label><input class="input" id="ed-who" value="${esc(e.who)}" list="players-dl" autocomplete="off" maxlength="120"></div>
        <div class="field"><label class="label" for="ed-table">Table</label><select class="input" id="ed-table">${tables.map((t) => `<option value="${esc(t.id)}" ${e.table === t.id ? "selected" : ""}>${esc(plain(t.name))}</option>`).join("")}</select></div>
        <div class="field"><label class="label" for="ed-tag">Number</label><select class="input" id="ed-tag"><option value="">None</option>${TAGS.map((t) => `<option value="${esc(t.id)}" ${e.tag === t.id ? "selected" : ""}>${esc(t.label)}</option>`).join("")}</select></div>
        <div class="field"><label class="label" for="ed-session">Session</label><select class="input" id="ed-session">${SESSIONS.map((s) => `<option value="${s.id}" ${e.session === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
      </div>
      <div class="field"><label class="label" for="ed-link">Responds to</label><select class="input" id="ed-link"><option value="">Not linked</option>${cands.map((x) => `<option value="${esc(x.id)}" ${e.link === x.id ? "selected" : ""}>${esc(plain(linkLabel(x)))}</option>`).join("")}</select></div>
      <fieldset class="stack" style="gap:12px" id="ed-find" ${e.type === "find-out" ? "" : "hidden"}><legend class="label" style="margin-bottom:8px">${esc(ZONES.findOut.name)} details</legend>
        <div class="grid-2">
          <div class="field"><label class="label" for="ed-ask">Who would know</label><input class="input" id="ed-ask" value="${esc(e.askWho)}" autocomplete="off" maxlength="120"></div>
          <div class="field"><label class="label" for="ed-owner">Owner in the room</label><input class="input" id="ed-owner" value="${esc(e.owner)}" autocomplete="off" maxlength="120"></div>
          <div class="field"><label class="label" for="ed-group">Group</label><select class="input" id="ed-group"><option value="">Not sorted</option>${FIND_GROUPS.map((g) => `<option value="${g.id}" ${e.group === g.id ? "selected" : ""}>${esc(g.label)}</option>`).join("")}</select></div>
          <div class="field"><label class="label" for="ed-due">Due</label><input class="input" id="ed-due" value="${esc(e.due)}" autocomplete="off" maxlength="120"></div>
          <div class="field"><label class="label" for="ed-check">How we’ll check</label><input class="input" id="ed-check" value="${esc(e.type === "find-out" ? e.how : "")}" autocomplete="off" maxlength="4000"></div>
          <div class="field"><label class="label" for="ed-result">Result</label><input class="input" id="ed-result" value="${esc(e.result)}" autocomplete="off" maxlength="4000"></div>
        </div>
      </fieldset>
      <div class="field" id="ed-how-wrap" ${e.type === "ground-truth" ? "" : "hidden"}><label class="label" for="ed-how">How the table knows</label><input class="input" id="ed-how" value="${esc(e.type === "ground-truth" ? e.how : "")}" autocomplete="off" maxlength="4000"></div>
      <div class="row" style="gap:20px">
        <label class="check"><input type="checkbox" id="ed-star" ${e.starred ? "checked" : ""}> Starred</label>
        <label class="check"><input type="checkbox" id="ed-conf" ${e.confidential ? "checked" : ""}> Confidential</label>
      </div>
      <p class="error" id="ed-error" role="alert"></p>
    </div>
    <div class="drawer-foot">
      <button type="button" class="btn btn-ghost" data-act="delete-entry" data-id="${esc(e.id)}">${IC.trash}Delete</button>
      <span class="spacer"></span>
      <button type="button" class="btn btn-secondary" data-act="close-drawer">Cancel</button>
      <button type="submit" class="btn btn-primary">Save changes</button>
    </div>
  </form>`;
  const syncEd = (): void => {
    const t = fieldValue("ed-type");
    const find = byId("ed-find");
    const how = byId("ed-how-wrap");
    if (find) find.hidden = t !== "find-out";
    if (how) how.hidden = t !== "ground-truth";
  };
  byId("ed-type")?.addEventListener("change", syncEd);
  // A corrected card code moves an answer to that card's lens; the scribe can still change the lens by hand.
  byId("ed-card")?.addEventListener("input", () => {
    const nc = cardOf(fieldValue("ed-card"));
    if (nc && fieldValue("ed-type") === "answer") setFieldValue("ed-lens", nc.lens.id);
  });
  if (!d.open) d.showModal();
  byId("ed-text")?.focus();
}

function edError(msg: string, focusId: string): void {
  const err = byId("ed-error");
  if (err) err.textContent = msg;
  byId(focusId)?.focus();
}

export function saveEditor(): void {
  const c = ctx();
  const e = entryById(c.editingId);
  if (!e) {
    closeDrawer();
    toast("That note is no longer in the workshop");
    return;
  }
  // The session ended or the workshop was archived while the editor was open: what was typed stays on screen.
  if (!canWriteEntry(e)) {
    lockEditor();
    return;
  }
  const card = str(fieldValue("ed-card"));
  const cr = card ? cardOf(card) : null;
  if (card && !cr) {
    edError(`${card} isn’t a card code. Codes run from W1 to O10.`, "ed-card");
    return;
  }
  const typeRaw = fieldValue("ed-type");
  const type = isEntryTypeId(typeRaw) ? typeRaw : e.type;
  const lensPicked = fieldValue("ed-lens");
  const cardMoved = !!cr && type === "answer" && cr.code !== e.card && lensPicked === (e.lens || "");
  const lensRaw = (cardMoved ? cr.lens.id : lensPicked) || (cr && LENS_TYPES.has(type) ? cr.lens.id : "");
  const lens = isLensId(lensRaw) ? lensRaw : null;
  if (LENS_TYPES.has(type) && !lens) {
    edError("Choose a lens zone for this note.", "ed-lens");
    return;
  }
  const tableId = fieldValue("ed-table");
  const table = writableTables().some((t) => t.id === tableId) ? tableId : e.table;
  const outcome = fieldValue("ed-outcome");
  const tag = fieldValue("ed-tag");
  const session = fieldValue("ed-session");
  const link = fieldValue("ed-link");
  const group = fieldValue("ed-group");
  Object.assign(e, {
    type,
    outcome: isOutcomeId(outcome) ? outcome : e.outcome,
    card: cr ? cr.code : null,
    lens,
    text: str(fieldValue("ed-text")),
    who: str(fieldValue("ed-who")),
    table,
    tag: isTagId(tag) ? tag : null,
    session: isSessionId(session) ? session : e.session,
    link: link && entryById(link) ? link : null,
    askWho: str(fieldValue("ed-ask")),
    owner: str(fieldValue("ed-owner")),
    group: isFindGroupId(group) ? group : "",
    due: str(fieldValue("ed-due")),
    how:
      type === "find-out" ? str(fieldValue("ed-check")) : type === "ground-truth" ? str(fieldValue("ed-how")) : e.how,
    result: type === "find-out" ? str(fieldValue("ed-result")) : e.result,
    starred: (byId<HTMLInputElement>("ed-star")?.checked ?? e.starred) === true,
    confidential: (byId<HTMLInputElement>("ed-conf")?.checked ?? e.confidential) === true,
  });
  commit();
  closeDrawer();
  ui.rerender();
  toast("Note updated");
}

/** Lock the open editor when its note can no longer be changed here (after a re-render or a status change). */
export function checkEditor(): void {
  const e = entryById(ctx().editingId);
  if (e && !canWriteEntry(e)) lockEditor();
}

/**
 * The open editor can't save any more (the session ended, or the workshop was archived): say why, and take away
 * Save and Delete. What was typed stays, so it can be copied.
 */
function lockEditor(): void {
  const d = byId<HTMLDialogElement>("drawer");
  if (!d?.open || !byId("edit-form")) return;
  const spot = focusSpot(d);
  const reason = lockText() ?? "This note can’t be changed from here any more.";
  const err = byId("ed-error");
  if (err && err.textContent !== reason) err.textContent = reason;
  for (const b of d.querySelectorAll<HTMLButtonElement>('button[type="submit"], [data-act="delete-entry"]')) {
    b.disabled = true;
  }
  // Save or Delete had focus: it goes to the reason, inside the dialog.
  refocusDropped(spot, d, err);
}

export function closeDrawer(): void {
  const d = byId<HTMLDialogElement>("drawer");
  if (d?.open) d.close();
}

export function restoreDrawerFocus(): void {
  const c = ctx();
  const fk = c.drawerReturnFk;
  c.drawerReturnFk = null;
  c.editingId = null;
  const el = fk ? byFocusKey(fk) : null;
  el?.focus({ preventScroll: true });
}

export function deleteFromDrawer(id: string): void {
  const c = ctx();
  c.drawerReturnFk = null;
  byId<HTMLDialogElement>("drawer")?.close();
  deleteEntry(id);
}

// ---------------------------------------------------------------- confirm and choice

export interface Choice {
  id: string;
  label: string;
  tone?: "primary" | "secondary" | "dark";
}

export function choiceDialog(o: {
  title: string;
  body: string;
  choices: Choice[];
  cancel?: string;
}): Promise<string | null> {
  const m = byId<HTMLDialogElement>("modal");
  if (!m) return Promise.resolve(null);
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  m.innerHTML = `<div class="modal-inner"><h2 id="modal-title">${sentenceHtml(o.title)}</h2><p>${sentenceHtml(o.body)}</p><div class="modal-actions"><button type="button" class="btn btn-ghost" data-choice="">${esc(o.cancel ?? "Cancel")}</button>${o.choices.map((c) => `<button type="button" class="btn btn-${c.tone || "secondary"}" data-choice="${esc(c.id)}">${esc(c.label)}</button>`).join("")}</div></div>`;
  return new Promise((resolve) => {
    const done = (v: string | null): void => {
      m.removeEventListener("click", onClick);
      m.removeEventListener("cancel", onCancel);
      if (m.open) m.close();
      if (opener && document.contains(opener)) opener.focus();
      resolve(v);
    };
    const onClick = (ev: MouseEvent): void => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-choice]") : null;
      if (b) done(b.dataset.choice || null);
    };
    const onCancel = (ev: Event): void => {
      ev.preventDefault();
      done(null);
    };
    m.addEventListener("click", onClick);
    m.addEventListener("cancel", onCancel);
    m.showModal();
    const destructive = o.choices.some((c) => c.tone === "dark");
    const first = destructive
      ? m.querySelector<HTMLElement>("[data-choice='']")
      : m.querySelector<HTMLElement>(".modal-actions [data-choice]:not([data-choice=''])");
    first?.focus();
  });
}

export function confirmDialog(o: { title: string; body: string; confirm: string; cancel?: string }): Promise<boolean> {
  return choiceDialog({
    title: o.title,
    body: o.body,
    choices: [{ id: "ok", label: o.confirm, tone: "dark" }],
    ...(o.cancel ? { cancel: o.cancel } : {}),
  }).then((c) => c === "ok");
}

// ---------------------------------------------------------------- help

export function openHelp(): void {
  const h = byId<HTMLDialogElement>("help");
  if (!h) return;
  const k = (a: string[]): string => a.map((x) => `<kbd>${esc(x)}</kbd>`).join(" ");
  const rows: Array<[string, Array<[string, string]>]> = [
    [
      "Anywhere",
      [
        [
          "Go to Setup, Log, Spotlight, Board, or Harvest",
          `${k(["G"])} then ${k(["S"])} ${k(["L"])} ${k(["P"])} ${k(["B"])} ${k(["H"])}`,
        ],
        ["Undo the last entry or deletion", k([`${MOD}+Z`])],
        ["Help", k(["?"])],
      ],
    ],
    [
      "Log",
      [
        ["Find a card: type its code or title", `${k(["W4"])} or ${k(["/"])}`],
        ["Save the entry", k(["Enter"])],
        ["New line in the answer", k(["Shift+Enter"])],
        [OUTCOMES.map((o) => o.label).join(", "), k([`${ALT}+1`, `${ALT}+2`, `${ALT}+3`])],
        [TAGS.map((t) => t.label).join(" or "), k([`${ALT}+M`, `${ALT}+G`])],
        ["Confidential", k([`${ALT}+C`])],
        ["Clear the card", k(["Esc"])],
      ],
    ],
    [
      "Spotlight",
      [
        ["Draw", k(["Space"])],
        ["Pause or resume the timer", `${k(["P"])} or, while typing, ${k([`${ALT}+P`])}`],
        ["Skip to the answer timer", `${k(["S"])} or, while typing, ${k([`${ALT}+S`])}`],
        ["Add or take off 5 seconds", k(["+", "−"])],
        [`${OUTCOMES[0]?.label ?? ""} (in the answer box)`, k(["Enter"])],
        [
          OUTCOMES.slice(1)
            .map((o) => o.label)
            .join(", "),
          k([`${ALT}+2`, `${ALT}+3`]),
        ],
        [TAGS.map((t) => t.label).join(" or "), k([`${ALT}+M`, `${ALT}+G`])],
        ["Confidential", k([`${ALT}+C`])],
      ],
    ],
  ];
  const where =
    ctx().store.mode === "hosted"
      ? "Every change reaches the people working on this workshop. Download a backup at each break and at the end of each day."
      : "This workshop stays on this device. Download a backup at each break and at the end of each day.";
  h.innerHTML = `<div class="modal-inner" style="max-height:calc(100dvh - 48px);overflow:auto">
    <div class="row" style="justify-content:space-between"><h2 id="help-title">Help and shortcuts</h2><button type="button" class="icon-btn" data-act="close-help" aria-label="Close">${IC.close}</button></div>
    <div class="help-grid">
      <table class="keys"><tbody>${rows.map(([g, rs]) => `<tr><th colspan="2" scope="colgroup">${esc(g)}</th></tr>${rs.map(([a, b]) => `<tr><td>${esc(a)}</td><td>${b}</td></tr>`).join("")}`).join("")}</tbody></table>
      <div class="stack">
        <h3 class="h2">${esc(SPOT.name || "Spotlight")}</h3>
        <ul class="stack" style="gap:8px;list-style:disc;padding-left:20px">${(SPOT.changes || []).map((c) => `<li>${esc(typeset(c))}</li>`).join("")}</ul>
        <p class="muted">${esc(where)}</p>
      </div>
    </div>
    <h3 class="h2">The Table card</h3>
    <div class="help-cards">${cardHtml("table-front", 0.62, true)}${cardHtml("table-back", 0.62, true)}</div>
  </div>`;
  if (!h.open) h.showModal();
  h.querySelector<HTMLElement>("[data-act='close-help']")?.focus();
}

export function closeHelp(): void {
  const h = byId<HTMLDialogElement>("help");
  if (h?.open) h.close();
}

/** Whether any dialog is open. */
export const anyDialogOpen = (): boolean =>
  !!(
    byId<HTMLDialogElement>("drawer")?.open ||
    byId<HTMLDialogElement>("modal")?.open ||
    byId<HTMLDialogElement>("help")?.open
  );
