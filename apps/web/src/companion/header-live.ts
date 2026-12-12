// The live parts of the companion header: the room clock, who is here, the control room link for facilitators,
// and the person's own account control. The clock ticks on its own; the rest follows the store's "live" and
// "presence" events.

import "../styles/live.css";
import { signOut } from "../app/session.ts";
import { roomHref } from "../pages/room/hrefs.ts";
import type { PresenceEntry } from "../store/types.ts";
import { mountClock } from "./clock.ts";
import { IC, byId, esc, keepFocus, plain, plural } from "./basics.ts";
import { announce, toast } from "./notify.ts";
import {
  ROLE_WORD,
  accountPanelHtml,
  headerAvatarsHtml,
  peopleListHtml,
  roleCounts,
  sortPeople,
  wirePopover,
} from "./people.ts";
import { RENDER, ctx, isMounted, tableById } from "./state.ts";

/** The header's static parts, placed in the shell once. */
export const roomLinkHtml = (): string => `<a class="tab-link" id="room-link" href="/" hidden>Control room</a>`;

export const clockSlotHtml = (): string =>
  `<div class="hclock" id="room-clock" role="timer" data-state="idle"><span class="sr-only">Room clock: </span><span class="hclock-time tnum" id="room-clock-time"></span><span class="hclock-phase" id="room-clock-phase"></span><span class="sr-only" id="room-clock-detail"></span></div>`;

export const peopleSlotHtml = (): string =>
  `<div class="people">
      <button type="button" class="people-btn" id="people-btn" aria-expanded="false" aria-controls="people-panel" hidden></button>
      <div class="pop people-panel" id="people-panel" role="dialog" aria-labelledby="people-h" tabindex="-1" hidden></div>
    </div>`;

export const accountSlotHtml = (): string =>
  `<div class="acct">
      <button type="button" class="bar-icon acct-btn" id="acct-btn" aria-expanded="false" aria-controls="acct-panel" aria-label="You" title="You">${IC.person}</button>
      <div class="pop acct-panel" id="acct-panel" role="dialog" aria-labelledby="acct-h" tabindex="-1" hidden></div>
    </div>`;

const tableNameOf = (id: string): string | null => tableById(id)?.name ?? null;

/** The people the header shows, in order. Empty when the store cannot see the room. */
export function headerPeople(): PresenceEntry[] {
  const c = ctx();
  return sortPeople(c.store.presence(), c.store.principal.id);
}

/** People at one table, as Setup's table rows show them. Null when the store cannot see the room. */
export function tablePresence(tableId: string): string | null {
  const list = ctx().store.presence();
  if (!list.length) return null;
  const here = list.filter((p) => p.tableId === tableId);
  return here.length ? `${plural(here.length, "person", "people")} here: ${roleCounts(here)}` : "No one here yet";
}

const peopleShown = new WeakMap<HTMLElement, string>();

export function renderPresence(): void {
  if (!isMounted()) return;
  const btn = byId("people-btn");
  const panel = byId("people-panel");
  if (!btn || !panel) return;
  const c = ctx();
  const list = headerPeople();
  const key = JSON.stringify(list.map((p) => [p.id, p.name, p.role, p.tableId]));
  if (peopleShown.get(btn) === key) return;
  peopleShown.set(btn, key);
  if (!list.length) {
    btn.hidden = true;
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    return;
  }
  btn.hidden = false;
  const count = plural(list.length, "person", "people");
  btn.innerHTML = headerAvatarsHtml(list);
  btn.setAttribute("aria-label", `${count} here. Show who`);
  btn.title = `${count} here`;
  panel.innerHTML = `<h2 class="pop-h" id="people-h">Here now <span class="pop-count">${esc(count)}</span></h2>${peopleListHtml(list, c.store.principal.id, tableNameOf)}`;
}

const accountShown = new WeakMap<HTMLElement, string>();

export function renderAccount(): void {
  if (!isMounted()) return;
  const panel = byId("acct-panel");
  const btn = byId("acct-btn");
  if (!panel || !btn) return;
  const c = ctx();
  const p = c.store.principal;
  const table = p.tableId
    ? tableNameOf(p.tableId)
    : p.role === "scribe" && p.tableIds.length === 1
      ? tableNameOf(p.tableIds[0]!)
      : null;
  const facilitator = p.role === "facilitator";
  const key = JSON.stringify([p.name, p.role, table, facilitator, c.store.workshopId]);
  btn.setAttribute("aria-label", `You: ${plain(p.name) || "you"}, ${ROLE_WORD[p.role] ?? ""}`);
  btn.title = `${plain(p.name) || "You"} · ${ROLE_WORD[p.role] ?? ""}`;
  if (accountShown.get(panel) === key) return;
  accountShown.set(panel, key);
  panel.innerHTML =
    accountPanelHtml(p, table, "acct-h") +
    (facilitator
      ? `<a class="btn btn-ghost acct-room" href="${esc(roomHref(c.store.workshopId))}">Open the control room</a>`
      : "");
}

export function renderRoomLink(): void {
  if (!isMounted()) return;
  const a = byId<HTMLAnchorElement>("room-link");
  if (!a) return;
  const c = ctx();
  const show = c.store.principal.role === "facilitator";
  a.hidden = !show;
  if (show) a.setAttribute("href", roomHref(c.store.workshopId));
}

/** Leave or sign out on this device. A refusal is shown as it is said. */
export async function leaveWorkshop(): Promise<void> {
  try {
    await signOut();
  } catch (err) {
    const msg = err instanceof Error && err.message ? err.message : "That didn't work. Try again.";
    if (isMounted()) toast(msg);
  }
}

/** Start the header's clock and wire its popovers. Returns what stops them. */
export function mountHeaderLive(): () => void {
  const c = ctx();
  const abort = new AbortController();
  const clock = mountClock({
    store: c.store,
    announce: (msg) => announce(msg, "sr-timer"),
    render(d) {
      const host = byId("room-clock");
      if (!host) return;
      host.dataset.state = d.state;
      const time = byId("room-clock-time");
      const phase = byId("room-clock-phase");
      const detail = byId("room-clock-detail");
      if (time && time.textContent !== d.time) time.textContent = d.time;
      if (phase && phase.textContent !== d.phase) phase.textContent = d.phase;
      if (detail && detail.textContent !== `. ${d.detail}`) detail.textContent = `. ${d.detail}`;
      host.title = `${d.phase}. ${d.detail}`;
    },
  });
  const peopleBtn = byId("people-btn");
  const peoplePanel = byId("people-panel");
  if (peopleBtn && peoplePanel) wirePopover(peopleBtn, peoplePanel, abort.signal, renderPresence);
  const acctBtn = byId("acct-btn");
  const acctPanel = byId("acct-panel");
  if (acctBtn && acctPanel) {
    wirePopover(acctBtn, acctPanel, abort.signal, renderAccount);
    acctPanel.addEventListener(
      "click",
      (ev) => {
        const t = ev.target instanceof Element ? ev.target.closest('[data-act="sign-out"]') : null;
        if (!t) return;
        ev.preventDefault();
        ev.stopPropagation();
        void leaveWorkshop();
      },
      { signal: abort.signal },
    );
  }
  const offPresence = c.store.on("presence", () => {
    if (!isMounted() || ctx() !== c) return;
    renderPresence();
    if (c.view === "setup") keepFocus(() => RENDER.setup?.());
  });
  renderRoomLink();
  renderPresence();
  renderAccount();
  return () => {
    clock.destroy();
    offPresence();
    abort.abort();
  };
}
