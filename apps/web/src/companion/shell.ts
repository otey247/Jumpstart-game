// The frame around the views: header with the workshop switcher, tabs, connection status, and help; the
// banner; view switching; and the re-render that keeps the person's place.

import { SESSION } from "@gt/content";
import type { Principal, SyncStatus } from "../store/types.ts";
import { $, $$, IC, byId, esc, fmtDate, focusSpot, keepFocus, plural, refocusDropped } from "./basics.ts";
import { announce, bannerAnnouncement, updateUndoButtons } from "./feedback.ts";
import {
  accountSlotHtml,
  clockSlotHtml,
  peopleSlotHtml,
  renderAccount,
  renderPresence,
  renderRoomLink,
  roomLinkHtml,
} from "./header-live.ts";
import { isGuest } from "./people.ts";
import { VIEWS, isViewId, type ViewId } from "./prefs.ts";
import {
  LOCK_TEXT,
  RENDER,
  canChangeWorkshops,
  ctx,
  isFacilitator,
  isMounted,
  persistPrefs,
  tableById,
  ui,
  writeLock,
  ws,
} from "./state.ts";

const TABS: ReadonlyArray<{ view: ViewId; label: string; key: string }> = [
  { view: "setup", label: "Setup", key: "S" },
  { view: "log", label: "Log", key: "L" },
  { view: "spotlight", label: "Spotlight", key: "P" },
  { view: "board", label: "Board", key: "B" },
  { view: "harvest", label: "Harvest", key: "H" },
];

const VIEW_HEADINGS: Record<ViewId, string> = {
  setup: "setup-h",
  log: "log-h",
  spotlight: "spot-h",
  board: "board-h",
  harvest: "harvest-h",
};

/** The static frame. Everything inside is filled in by the render functions. */
export function shellHtml(): string {
  return `<a class="skip" href="#main">Skip to content</a>
<header class="topbar" id="topbar">
  <span class="wordmark" aria-label="Ground Truth">Ground Truth<span class="stop" aria-hidden="true">.</span></span>
  <div class="ws-switch">
    <button type="button" class="ws-btn" id="ws-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="ws-menu" data-act="ws-menu">
      <span class="ws-btn-text"><span class="ws-name" id="ws-name"></span><span class="ws-sub" id="ws-sub"></span></span>
      <span id="ws-chev">${IC.chev}</span>
    </button>
    <div class="menu" id="ws-menu" role="menu" aria-label="Workshops" hidden></div>
  </div>
  <nav class="tabs" aria-label="Views">
    ${TABS.map((t) => `<button type="button" class="tab" data-act="view" data-view="${t.view}" title="${t.label} (G then ${t.key})">${t.label}</button>`).join("\n    ")}
    ${roomLinkHtml()}
  </nav>
  <div class="bar-end">
    ${clockSlotHtml()}
    ${peopleSlotHtml()}
    <span class="save-status" id="save-status"></span>
    ${accountSlotHtml()}
    <button type="button" class="bar-icon" data-act="help" aria-label="Help and keyboard shortcuts" title="Help and keyboard shortcuts (?)" id="help-btn">${IC.help}</button>
  </div>
</header>
<div class="banner" id="banner" hidden></div>
<main id="main" tabindex="-1">
  <section class="view" id="view-setup" data-view="setup" aria-labelledby="setup-h" hidden></section>
  <section class="view" id="view-log" data-view="log" aria-labelledby="log-h" hidden></section>
  <section class="view" id="view-spotlight" data-view="spotlight" aria-labelledby="spot-h" hidden></section>
  <section class="view view--board" id="view-board" data-view="board" aria-labelledby="board-h" hidden></section>
  <section class="view" id="view-harvest" data-view="harvest" aria-labelledby="harvest-h" hidden></section>
</main>
<div class="toasts" id="toasts"></div>
<div class="sr-only" id="sr-status" aria-live="polite" aria-atomic="true"></div>
<div class="sr-only" id="sr-notice" aria-live="polite" aria-atomic="true"></div>
<div class="sr-only" id="sr-timer" aria-live="assertive" aria-atomic="true"></div>
<dialog class="drawer" id="drawer" aria-labelledby="drawer-title"></dialog>
<dialog class="modal" id="modal" aria-labelledby="modal-title"></dialog>
<dialog class="modal modal--wide" id="help" aria-labelledby="help-title"></dialog>
<input type="file" id="import-file" accept=".json,application/json" hidden aria-hidden="true" tabindex="-1">
<datalist id="players-dl"></datalist>`;
}

// ---------------------------------------------------------------- header

export const workshopTitle = (client: string): string => client || "Untitled workshop";

export function renderHeader(): void {
  if (!isMounted()) return;
  const w = ws();
  const name = byId("ws-name");
  if (!name) return;
  const session = SESSION[w.session]?.name ?? "";
  name.textContent = workshopTitle(w.client);
  const sub = byId("ws-sub");
  if (sub) sub.textContent = [fmtDate(w.date), session].filter(Boolean).join(" · ");
  byId("ws-btn")?.setAttribute("aria-label", `Workshop: ${workshopTitle(w.client)}, ${session}. Switch workshop`);
  renderStatus();
  renderBanner();
  renderRoomLink();
  renderPresence();
  renderAccount();
  const dl = byId("players-dl");
  const t = tableById(ctx().log.table) ?? w.tables[0];
  if (dl) dl.innerHTML = (t ? t.players : []).map((p) => `<option value="${esc(p)}"></option>`).join("");
}

const STATUS: Record<SyncStatus, { text: string; problem: boolean }> = {
  local: { text: "This device only", problem: false },
  connecting: { text: "Connecting", problem: false },
  live: { text: "Live", problem: false },
  reconnecting: { text: "Reconnecting", problem: true },
  offline: { text: "Offline: saved on this device. It syncs when you're back online.", problem: true },
  "session-ended": { text: "Sign in again to sync", problem: true },
};

/** A guest has no sign-in: their session ends with their code (revoked or expired) or their table. */
const GUEST_ENDED = LOCK_TEXT.endedGuest;

/** What the status says to this person: a guest whose session ended is told how to get back in. */
export function statusText(s: SyncStatus, principal: Pick<Principal, "role" | "tableId">): string {
  return s === "session-ended" && isGuest(principal) ? GUEST_ENDED : STATUS[s].text;
}

export function renderStatus(): void {
  const el = byId("save-status");
  if (!el || !isMounted()) return;
  const { status: s, principal } = ctx().store;
  const st = STATUS[s];
  const text = statusText(s, principal);
  el.className = st.problem ? `save-status is-off${s === "reconnecting" ? "" : " is-wrap"}` : "save-status";
  el.dataset.status = s;
  el.innerHTML = `${s === "live" ? IC.check : ""}<span class="${st.problem ? "" : "save-label"}">${esc(text)}</span>`;
  el.setAttribute("aria-label", text);
}

/** Tell screen readers when syncing has a problem, and when it is back. */
export function announceStatus(prev: SyncStatus, next: SyncStatus): void {
  if (prev === next) return;
  if (STATUS[next].problem || (next === "live" && STATUS[prev].problem)) {
    announce(statusText(next, ctx().store.principal));
  }
}

/** What each banner element shows now, so a re-render leaves an unchanged banner alone. */
const bannerShown = new WeakMap<HTMLElement, string>();

/**
 * Show the facilitator's banner, and read a new one out once. A region that appears and fills in the same moment is
 * often not read out, so the banner is said through the status region, which is always there; it changes only when
 * the banner does, so a re-render for someone else's note never reads it out again.
 */
export function renderBanner(): void {
  const el = byId("banner");
  if (!el || !isMounted()) return;
  const b = ctx().store.live.banner;
  const text = b?.text ?? "";
  const by = text ? (b?.by ?? "") : "";
  const key = text ? JSON.stringify([text, by]) : "";
  const before = bannerShown.get(el);
  if (before === key) return;
  bannerShown.set(el, key);
  if (before !== undefined && text) announce(bannerAnnouncement(text));
  if (!text) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = `<span>${esc(text)}</span>${by ? `<span class="banner-by">${esc(by)}</span>` : ""}`;
}

// ---------------------------------------------------------------- workshop switcher

/** Load the workshops the switcher lists, then refresh whatever shows them. */
export async function refreshWorkshops(): Promise<void> {
  const c = ctx();
  try {
    const list = await c.store.listWorkshops();
    if (!isMounted() || ctx() !== c) return;
    c.workshops = list;
  } catch {
    if (!isMounted() || ctx() !== c) return;
    c.workshops = c.workshops ?? [];
  }
  // Keep the keyboard focus on its item when the list arrives while the menu is open.
  if (!$("#ws-menu")?.hidden) keepFocus(fillWsMenu);
  if (c.view === "setup") ui.rerender();
}

interface SwitcherItem {
  id: string;
  client: string;
  date: string;
  session: string;
  notes: number | null;
}

/** The workshops to list, the open one first with its live details. */
export function switcherItems(): SwitcherItem[] {
  const c = ctx();
  const w = ws();
  const others = (c.workshops ?? []).filter((x) => x.id !== w.id);
  const items: SwitcherItem[] = [
    { id: w.id, client: w.client, date: w.date, session: w.session, notes: w.entries.length },
    ...others.map((x) => ({ id: x.id, client: x.client, date: x.date, session: x.session, notes: x.notes })),
  ];
  return items;
}

export const wsSummaryParts = (x: SwitcherItem): string[] =>
  [fmtDate(x.date), SESSION[x.session]?.name ?? "", x.notes === null ? "" : plural(x.notes, "note")].filter(Boolean);

function fillWsMenu(): void {
  const m = $("#ws-menu");
  if (!m) return;
  const c = ctx();
  const here = ws().id;
  const items = switcherItems();
  const live = canChangeWorkshops();
  const canCreate = c.store.capabilities.createWorkshops && live;
  const canImport = (c.store.capabilities.createWorkshops || isFacilitator()) && live;
  m.innerHTML =
    `<div class="menu-label">Workshops</div>` +
    items
      .map(
        (w) =>
          `<button type="button" class="menu-item" role="menuitemradio" aria-checked="${w.id === here}" data-act="switch-ws" data-id="${esc(w.id)}" data-fk="wsm-${esc(w.id)}"><span class="mi-text"><span class="mi-title">${esc(workshopTitle(w.client))}</span><span class="mi-sub">${esc(wsSummaryParts(w).join(" · "))}</span></span>${w.id === here ? IC.check : ""}</button>`,
      )
      .join("") +
    (c.workshops === null ? `<p class="menu-note">Loading your other workshops</p>` : "") +
    `<hr>` +
    (canCreate
      ? `<button type="button" class="menu-item" role="menuitem" data-act="new-ws" data-fk="wsm-new">${IC.plus}<span class="mi-text"><span class="mi-title">New workshop</span></span></button>`
      : "") +
    (canImport
      ? `<button type="button" class="menu-item" role="menuitem" data-act="import" data-fk="wsm-import">${IC.upload}<span class="mi-text"><span class="mi-title">Import a backup</span></span></button>`
      : "") +
    `<button type="button" class="menu-item" role="menuitem" data-act="manage-ws" data-fk="wsm-manage">${IC.edit}<span class="mi-text"><span class="mi-title">${isFacilitator() ? "Manage workshops" : "Workshop setup"}</span></span></button>`;
}

export function openWsMenu(): void {
  const m = $("#ws-menu");
  if (!m) return;
  fillWsMenu();
  m.hidden = false;
  byId("ws-btn")?.setAttribute("aria-expanded", "true");
  (m.querySelector<HTMLElement>("[aria-checked='true']") ?? m.querySelector<HTMLElement>(".menu-item"))?.focus();
  void refreshWorkshops();
}

export function closeWsMenu(focusBtn = false): void {
  const m = $("#ws-menu");
  if (!m || m.hidden) return;
  m.hidden = true;
  byId("ws-btn")?.setAttribute("aria-expanded", "false");
  if (focusBtn) byId("ws-btn")?.focus();
}

// ---------------------------------------------------------------- views

export function setView(v: ViewId, { focus = false } = {}): void {
  const c = ctx();
  const view: ViewId = isViewId(v) ? v : "log";
  const changed = c.view !== view;
  // Spotlight announcements start afresh: a phase that changed while away is not read out late.
  if (changed && view === "spotlight") {
    c.spSeen = { key: "", warned: "" };
    c.spNotice = { stage: "", error: "" };
  }
  // Only the Spotlight view shows (and so may drive) a table's Spotlight; it says which when it renders.
  if (changed && view !== "spotlight") c.store.showSpotlight(null);
  c.view = view;
  c.prefs.view = view;
  persistPrefs();
  c.store.setPresenceView(view);
  $$<HTMLElement>(".view", c.root).forEach((s) => {
    s.hidden = s.dataset.view !== view;
  });
  $$<HTMLElement>(".tab", c.root).forEach((b) =>
    b.dataset.view === view ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"),
  );
  RENDER[view]?.();
  updateUndoButtons();
  if (focus) {
    const h = byId(VIEW_HEADINGS[view]);
    if (h) {
      h.setAttribute("tabindex", "-1");
      h.focus({ preventScroll: true });
    }
  }
  try {
    window.scrollTo(0, 0);
  } catch {
    // Not every environment scrolls.
  }
  if (changed) c.host.viewChanged?.(view);
}

export function rerender(): void {
  if (!isMounted()) return;
  const view = ctx().view;
  const host = byId(`view-${view}`);
  const spot = focusSpot(host);
  renderHeader();
  const render = RENDER[view];
  keepFocus(() => render?.());
  updateUndoButtons();
  // A change (a lock, most often) took away the focused control: focus goes to what says why, else the heading.
  refocusDropped(spot, host, byId(VIEW_HEADINGS[view]), writeLock() !== null);
}

export { VIEWS };

ui.rerender = rerender;
ui.renderHeader = renderHeader;
ui.setView = setView;
