// Announcements and toasts, on every page: what a screen reader hears, and the short messages at the foot of the
// screen. The companion's undo (feedback.ts) builds on them; nothing here needs a workshop, so the pages that open
// none stay small.

import type { UndoRecord } from "./feedback.ts";
import { $$, bdi, esc, plain, sentenceHtml } from "./basics.ts";

/** What a screen reader hears when a facilitator's banner goes up or changes, on every screen. */
export const bannerAnnouncement = (text: string): string => `Message for the room: ${plain(text)}`;

/** The banner's content on every screen: the message, and who posted it. */
export const bannerHtml = (text: string, by: string): string =>
  `<span class="banner-text">${bdi(text)}</span>${by ? `<span class="banner-by">${bdi(by)}</span>` : ""}`;

/** What waits to be read out in each live region. */
const saying = new Map<string, { box: HTMLElement; text: string }>();

/**
 * The polite live regions every page has: `sr-status` for what just happened and how the connection stands,
 * `sr-timer` (assertive) for timers, and `sr-notice` for changes this device couldn't save, which a status that
 * changes a moment later must not replace before it is read out.
 */
export type LiveRegion = "sr-status" | "sr-timer" | "sr-notice";

/**
 * Read a message out through a live region. A message that comes while another waits replaces it. It is read as
 * plain text: nothing in it sets a direction.
 */
export function announce(message: string, el: LiveRegion = "sr-status"): void {
  const box = document.getElementById(el);
  if (!box) return;
  const msg = plain(message);
  const waiting = saying.get(el);
  if (waiting && waiting.box === box) {
    waiting.text = msg;
    return;
  }
  box.textContent = "";
  const next = { box, text: msg };
  saying.set(el, next);
  setTimeout(() => {
    if (saying.get(el) === next) saying.delete(el);
    box.textContent = next.text;
  }, 30);
}

export interface ToastAction {
  label: string;
  fn: () => void;
  rec?: UndoRecord | undefined;
}

const toastRecs = new WeakMap<Element, UndoRecord>();

/** Remove the toasts that offer to undo `rec` (it has just been undone). */
export function dropUndoToasts(rec: UndoRecord): void {
  $$(".toast", document.getElementById("toasts") ?? document).forEach((x) => {
    if (toastRecs.get(x) === rec) x.remove();
  });
}

/**
 * How long a toast stays: long enough to read. A short one keeps the time it always had; a longer one (the result of
 * a merge, say) gets more for every character past what the short time covers, up to half a minute.
 */
export function toastMs(msg: string, action: boolean): number {
  const base = action ? 6500 : 3200;
  return Math.min(30_000, base + Math.max(0, msg.length - 45) * 60);
}

export function toast(msg: string, action?: ToastAction): void {
  const box = document.getElementById("toasts");
  if (!box) return;
  // Only the newest Undo toast stays: an older one would undo a different change than it names.
  if (action) $$(".toast.has-action", box).forEach((x) => x.remove());
  const t = document.createElement("div");
  t.className = action ? "toast has-action" : "toast";
  if (action?.rec) toastRecs.set(t, action.rec);
  t.innerHTML = `<span>${sentenceHtml(msg)}</span>${action ? `<button type="button">${esc(action.label)}</button>` : ""}`;
  if (action) {
    t.querySelector("button")?.addEventListener("click", () => {
      action.fn();
      t.remove();
    });
  }
  box.appendChild(t);
  while (box.children.length > 3) box.firstElementChild?.remove();
  announce(action ? `${msg}. ${action.label} is available.` : msg);
  setTimeout(() => t.remove(), toastMs(msg, action !== undefined));
}

/** A message to show once the next workshop opens (after a new, duplicated, or deleted workshop). */
let carried: { msg: string; focus: string | null } | null = null;
/** focus: the id of a field to focus once the next workshop is on screen. */
export function carryToast(msg: string, focus: string | null = null): void {
  carried = { msg, focus };
}
export function showCarriedToast(): void {
  if (!carried) return;
  const { msg, focus } = carried;
  carried = null;
  toast(msg);
  if (focus) document.getElementById(focus)?.focus();
}
