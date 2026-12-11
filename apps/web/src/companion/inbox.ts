// The suggestions inbox in Log: questions and parking lot ideas participants send to a table. A scribe or
// facilitator logs one as a note in one step, or dismisses it. Both can be undone on this device.

import { ZONES } from "@gt/content";
import { esc, fmtTime, zoneName, zoneTile } from "./dom.ts";
import { addEntry, zoneOf } from "./entries.ts";
import { pushUndo, topUndo, undoToast } from "./feedback.ts";
import { canReadPrivate, canWriteTableId, ctx, ui } from "./state.ts";

export function inboxHtml(tableId: string): string {
  if (!canReadPrivate(tableId)) return "";
  const store = ctx().store;
  const list = store
    .suggestions(tableId)
    .filter((s) => s.status === "new")
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const writable = canWriteTableId(tableId);
  const items = list
    .map((s) => {
      const zone = s.kind === "parked" ? "parkingLot" : "findOut";
      const actions = writable
        ? `<div class="sg-actions"><button type="button" class="btn btn-secondary" data-act="sg-log" data-table="${esc(tableId)}" data-id="${esc(s.id)}" data-fk="sgl-${esc(s.id)}">Log it</button><button type="button" class="btn btn-ghost" data-act="sg-dismiss" data-table="${esc(tableId)}" data-id="${esc(s.id)}" data-fk="sgd-${esc(s.id)}">Dismiss</button></div>`
        : "";
      return `<li class="sg">
        <div class="sg-top">${zoneTile(zone, 20)}<b>${esc(ZONES[zone].name)}</b>${s.name ? `<span>${esc(s.name)}</span>` : ""}<span class="tm">${esc(fmtTime(s.at))}</span></div>
        <p class="sg-text">${esc(s.text)}</p>
        ${actions}
      </li>`;
    })
    .join("");
  return `<section class="panel inbox" aria-labelledby="inbox-h">
    <div class="panel-head" style="margin:0"><h2 id="inbox-h">From participants</h2><span class="muted tnum">${list.length}</span></div>
    ${list.length ? `<ol class="inbox-list">${items}</ol>` : `<p class="muted">Questions and parking lot ideas that participants send to this table show up here.</p>`}
  </section>`;
}

/** Log a suggestion as a note at its table, and mark it logged. */
export function logSuggestion(tableId: string, id: string): void {
  const store = ctx().store;
  if (!canWriteTableId(tableId)) return;
  const s = store.suggestions(tableId).find((x) => x.id === id && x.status === "new");
  if (!s) return;
  const e = addEntry({
    table: tableId,
    type: s.kind === "parked" ? "parked" : "find-out",
    outcome: "answered",
    text: s.text,
    who: s.name,
    source: "log",
  });
  store.decideSuggestion(tableId, id, { status: "logged", entryId: e.id });
  const u = topUndo();
  if (u) {
    const removeNote = u.fn;
    u.fn = () => {
      removeNote();
      ctx().store.decideSuggestion(tableId, id, { status: "new" });
    };
  }
  ui.rerender();
  undoToast(`Logged to ${zoneName(zoneOf(e))}`);
}

export function dismissSuggestion(tableId: string, id: string): void {
  const store = ctx().store;
  if (!canWriteTableId(tableId)) return;
  if (!store.decideSuggestion(tableId, id, { status: "dismissed" })) return;
  pushUndo("dismiss suggestion", () => {
    ctx().store.decideSuggestion(tableId, id, { status: "new" });
  });
  ui.rerender();
  undoToast("Suggestion dismissed");
}
