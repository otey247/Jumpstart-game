// The status line in the header of the companion and the control room: how the connection stands, in words with
// an icon, and, in an archived workshop, that it can only be read. While the device fails to keep a change the
// workshop doesn't have yet (the store's storageProblem()), a connection problem never says "saved on this device".

import type { CompanionStore, Principal, SyncStatus } from "../store/types.ts";
import { IC, esc } from "./basics.ts";
import { LOCK_TEXT, REACTIVATED_TEXT } from "./locks.ts";
import { announce } from "./notify.ts";
import { isGuest } from "./people.ts";

/** What the line shows: a connection state, or "archived" where the connection is fine and nothing can change. */
export type StatusKind = SyncStatus | "archived";

interface StatusInfo {
  text: string;
  /** Syncing has a problem: the words stay on screen at every width, and are read out. */
  problem: boolean;
  icon: string;
}

const STATUS: Readonly<Record<StatusKind, StatusInfo>> = Object.freeze({
  local: { text: "This device only", problem: false, icon: IC.device },
  connecting: { text: "Connecting", problem: false, icon: IC.sync },
  live: { text: "Live", problem: false, icon: IC.check },
  archived: { text: "Archived: read only", problem: false, icon: IC.lock },
  reconnecting: { text: "Reconnecting", problem: true, icon: "" },
  offline: { text: "Offline: saved on this device. It syncs when you're back online.", problem: true, icon: "" },
  "session-ended": { text: "Sign in again to sync", problem: true, icon: "" },
});

/**
 * An archived workshop says so in place of "Live" (or "This device only"): a check mark there would say that
 * changes are being saved. A connection problem or an ended session still comes first.
 */
export function statusKind(status: SyncStatus, archived: boolean): StatusKind {
  return archived && (status === "live" || status === "local") ? "archived" : status;
}

/** What the line says while offline changes are on the open page alone: the device didn't keep them. */
export const OFFLINE_NOT_KEPT = "Offline: not saved on this device. Keep this page open until you're back online.";

/**
 * What the status says to this person: a guest whose session ended is told how to get back in. With `notKept`, the
 * device is failing to keep a change the workshop doesn't have, so a lost connection says that instead.
 */
export function statusText(kind: StatusKind, principal: Pick<Principal, "role" | "tableId">, notKept = false): string {
  if (notKept && kind === "offline") return OFFLINE_NOT_KEPT;
  return kind === "session-ended" && isGuest(principal) ? LOCK_TEXT.endedGuest : STATUS[kind].text;
}

/** The settled states: connected (or on this device only) with nothing in the way. */
const isSettled = (kind: StatusKind): boolean => kind === "live" || kind === "local" || kind === "archived";

/** What each status element shows, and the last settled state it showed: changes are read out once. */
const shown = new WeakMap<HTMLElement, { kind: StatusKind; text: string; settled: StatusKind | null }>();

/**
 * What a screen reader hears as the line changes from `prev` to `next`, or null. A problem is read out, and so is
 * its end. The workshop being archived or reactivated is read out as the full sentence, whatever the connection
 * did in between (the server reconnects every device as it archives).
 */
export function statusAnnouncement(
  prev: StatusKind,
  next: StatusKind,
  lastSettled: StatusKind | null,
  text: string,
): string | null {
  if (prev === next) return null;
  if (STATUS[next].problem) return text;
  if (!isSettled(next)) return null;
  // A workshop that was archived when it opened says so on screen; only a change is read out.
  if (next === "archived" && lastSettled !== null && lastSettled !== "archived") return LOCK_TEXT.archived;
  if (next !== "archived" && lastSettled === "archived") return REACTIVATED_TEXT;
  return STATUS[prev].problem ? text : null;
}

/** Show the status in `el`, and tell screen readers when it changed since `el` last showed one. */
export function renderStatusLine(
  el: HTMLElement,
  store: Pick<CompanionStore, "status" | "principal" | "grant" | "storageProblem">,
): void {
  const kind = statusKind(store.status, store.grant.archived);
  const info = STATUS[kind];
  const notKept = store.storageProblem();
  const text = statusText(kind, store.principal, notKept);
  const was = shown.get(el);
  if (was && was.kind === kind && was.text === text) return;
  el.className = info.problem ? `save-status is-off${kind === "reconnecting" ? "" : " is-wrap"}` : "save-status";
  el.dataset.status = kind;
  // The words are always in the element: where there is no room for them, the style sheet takes them off screen
  // and screen readers still read them. (An aria-label on a plain span names nothing.)
  el.innerHTML = `${info.icon}<span class="${info.problem ? "" : "save-label"}">${esc(text)}</span>`;
  // The same connection state with other words (the device stopped keeping changes, or keeps them again) is not
  // read out here: the storage notice says it.
  const said = was ? statusAnnouncement(was.kind, kind, was.settled, text) : null;
  if (said) announce(said);
  shown.set(el, { kind, text, settled: isSettled(kind) ? kind : (was?.settled ?? null) });
}
