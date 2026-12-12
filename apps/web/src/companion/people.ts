// Who is here: presence by initials, the list behind it, and the person's own account control. Pure HTML
// builders and one small popover helper, shared by the companion header, the control room, and the participant
// view. Names come from the room and are untrusted: everything here escapes them.

import type { Role } from "@gt/model";
import type { PresenceEntry, Principal } from "../store/types.ts";
import { bdi, esc, plain } from "./basics.ts";

export const ROLE_WORD: Readonly<Record<Role, string>> = Object.freeze({
  facilitator: "Facilitator",
  scribe: "Scribe",
  participant: "Participant",
});

const ROLE_ORDER: Readonly<Record<Role, number>> = Object.freeze({ facilitator: 0, scribe: 1, participant: 2 });

/** One or two capital letters for a name: the first letters of its first and last words. */
export function initials(name: string): string {
  const words = plain(name).trim().split(/\s+/).filter(Boolean);
  const first = words[0] ? Array.from(words[0])[0] : "";
  const last = words.length > 1 ? Array.from(words[words.length - 1]!)[0] : "";
  const out = `${first ?? ""}${last ?? ""}`.toLocaleUpperCase();
  return out || "?";
}

/** You first, then facilitators, scribes, and participants, each by name. */
export function sortPeople(list: readonly PresenceEntry[], selfId: string): PresenceEntry[] {
  return [...list].sort((a, b) => {
    if (a.id === selfId || b.id === selfId) return a.id === selfId ? (b.id === selfId ? 0 : -1) : 1;
    const r = (ROLE_ORDER[a.role] ?? 3) - (ROLE_ORDER[b.role] ?? 3);
    return r || a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  });
}

/** How many people of each role, as words: "1 scribe · 4 participants", or "2 participants · no scribe". */
export function roleCounts(list: readonly PresenceEntry[]): string {
  const n = (role: Role): number => list.filter((p) => p.role === role).length;
  const word = (count: number, one: string): string => `${count} ${count === 1 ? one : `${one}s`}`;
  const parts: string[] = [];
  if (n("facilitator")) parts.push(word(n("facilitator"), "facilitator"));
  if (n("scribe")) parts.push(word(n("scribe"), "scribe"));
  if (n("participant")) parts.push(word(n("participant"), "participant"));
  if (!n("scribe")) parts.push("no scribe");
  return parts.join(" · ");
}

/** A guest joined with a code: a participant, or a scribe who joined at one table. Staff sign in. */
export const isGuest = (p: Pick<Principal, "role" | "tableId">): boolean =>
  p.role === "participant" || (p.role === "scribe" && p.tableId !== null);

/** What the control that ends this person's session says. */
export const leaveLabel = (p: Pick<Principal, "role" | "tableId">): string =>
  isGuest(p) ? "Leave the workshop" : "Sign out";

/**
 * Initials in a row, at most `max` of them; past that, one fewer and a "+N" for the rest. Decorative: the
 * control around it carries the words.
 */
export function avatarsHtml(list: readonly PresenceEntry[], max = 6, variant = ""): string {
  const shown = list.length > max ? list.slice(0, max - 1) : list;
  const more = list.length - shown.length;
  return (
    `<span class="avs${variant ? ` ${variant}` : ""}" aria-hidden="true">` +
    shown.map((p) => `<span class="av">${esc(initials(p.name))}</span>`).join("") +
    (more > 0 ? `<span class="av av-more">+${more}</span>` : "") +
    `</span>`
  );
}

/** Up to six faces on a wide window, three on a narrower one; the stylesheet shows one set. */
export const headerAvatarsHtml = (list: readonly PresenceEntry[]): string =>
  avatarsHtml(list, 6, "avs-wide") + avatarsHtml(list, 3, "avs-narrow");

/** One line per person: initials, name, and role with their table. */
export function peopleListHtml(
  list: readonly PresenceEntry[],
  selfId: string,
  tableName: (id: string) => string | null,
): string {
  if (!list.length) return `<p class="people-none">No one else is here yet.</p>`;
  return (
    `<ul class="people-list">` +
    list
      .map((p) => {
        const table = p.tableId ? tableName(p.tableId) : null;
        const where = [esc(ROLE_WORD[p.role] ?? ""), table ? bdi(table) : ""].filter(Boolean).join(" · ");
        return `<li><span class="av" aria-hidden="true">${esc(initials(p.name))}</span><span class="people-text"><span class="people-name">${p.name ? bdi(p.name) : "Someone"}${p.id === selfId ? ` <span class="people-you">(you)</span>` : ""}</span> <span class="people-where">${where}</span></span></li>`;
      })
      .join("") +
    `</ul>`
  );
}

/** The account panel: who you are here, and the control that ends your session on this device. */
export function accountPanelHtml(p: Principal, tableName: string | null, headingId: string): string {
  const where = [esc(ROLE_WORD[p.role] ?? ""), tableName ? bdi(tableName) : ""].filter(Boolean).join(" · ");
  return `<h2 class="acct-name" id="${headingId}">${p.name ? bdi(p.name) : "You"}</h2>
<p class="acct-role">${where}</p>
<button type="button" class="btn btn-secondary acct-leave" data-act="sign-out" data-fk="acct-leave">${esc(leaveLabel(p))}</button>`;
}

// ---------------------------------------------------------------- a small popover

export interface Popover {
  open(): void;
  close(focusButton?: boolean): void;
  readonly isOpen: boolean;
}

/**
 * A button that shows a panel below it. Opening moves focus into the panel; Escape closes it and returns focus to
 * the button; a click elsewhere or tabbing out closes it.
 */
export function wirePopover(
  button: HTMLElement,
  panel: HTMLElement,
  signal: AbortSignal,
  onOpen?: () => void,
): Popover {
  const state = { open: false };
  const close = (focusButton = false): void => {
    if (!state.open) return;
    state.open = false;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (focusButton) button.focus();
  };
  const open = (): void => {
    onOpen?.();
    state.open = true;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const first = panel.querySelector<HTMLElement>("button:not([disabled]), a[href], input, select, textarea");
    (first ?? panel).focus();
  };
  button.addEventListener(
    "click",
    (ev) => {
      ev.preventDefault();
      if (state.open) close(true);
      else open();
    },
    { signal },
  );
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || !state.open) return;
    ev.preventDefault();
    ev.stopPropagation();
    close(true);
  };
  panel.addEventListener("keydown", onKey, { signal });
  button.addEventListener("keydown", onKey, { signal });
  document.addEventListener(
    "click",
    (ev) => {
      if (!state.open) return;
      const t = ev.target instanceof Node ? ev.target : null;
      if (t && (panel.contains(t) || button.contains(t))) return;
      close();
    },
    { signal, capture: true },
  );
  panel.addEventListener(
    "focusout",
    (ev) => {
      const next = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
      if (state.open && next && !panel.contains(next) && !button.contains(next)) close();
    },
    { signal },
  );
  return {
    open,
    close,
    get isOpen() {
      return state.open;
    },
  };
}
