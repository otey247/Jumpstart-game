// Announcements, toasts, and undo, as the companion has them. Undo is per device: each record is tagged with
// its workshop, and every undo looks its notes up by id when it runs, so it never acts on stale objects.

import type { RejectReason } from "@gt/model";
import type { RejectedChange } from "../store/types.ts";
import { $$, MOD, esc } from "./dom.ts";
import { commit, ctx, isMounted, ui } from "./state.ts";

/** What a screen reader hears when a facilitator's banner goes up or changes, on every screen. */
export const bannerAnnouncement = (text: string): string => `Message for the room: ${text}`;

export function announce(msg: string, el: "sr-status" | "sr-timer" = "sr-status"): void {
  const box = document.getElementById(el);
  if (!box) return;
  box.textContent = "";
  setTimeout(() => {
    box.textContent = msg;
  }, 30);
}

interface ToastAction {
  label: string;
  fn: () => void;
  rec?: UndoRecord | undefined;
}

const toastRecs = new WeakMap<Element, UndoRecord>();

export function toast(msg: string, action?: ToastAction): void {
  const box = document.getElementById("toasts");
  if (!box) return;
  // Only the newest Undo toast stays: an older one would undo a different change than it names.
  if (action) $$(".toast.has-action", box).forEach((x) => x.remove());
  const t = document.createElement("div");
  t.className = action ? "toast has-action" : "toast";
  if (action?.rec) toastRecs.set(t, action.rec);
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action.label)}</button>` : ""}`;
  if (action) {
    t.querySelector("button")?.addEventListener("click", () => {
      action.fn();
      t.remove();
    });
  }
  box.appendChild(t);
  while (box.children.length > 3) box.firstElementChild?.remove();
  announce(action ? `${msg}. ${action.label} is available.` : msg);
  setTimeout(() => t.remove(), action ? 6500 : 3200);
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

// ---------------------------------------------------------------- undo

export interface UndoRecord {
  label: string;
  /** Runs against the workshop open at the time, looking notes up by id. */
  fn: () => void;
  /** The workshop and the person the change belongs to. Undo runs only there. */
  ws: string;
  who: string;
}

// One stack per page, kept across workshop switches, like the companion's: going to another workshop and back
// still undoes the last change made here.
const undoStack: UndoRecord[] = [];

export const topUndo = (): UndoRecord | undefined => undoStack[undoStack.length - 1];

/** Whether an undo record belongs to the workshop and person on screen. */
function isHere(rec: UndoRecord | undefined): rec is UndoRecord {
  if (!rec || !isMounted()) return false;
  const { store } = ctx();
  return rec.ws === store.workshopId && rec.who === store.principal.id;
}

/** Forget every undo record (signing out, tests). */
export function clearUndo(): void {
  undoStack.length = 0;
}

/** A toast whose Undo reverses exactly the change just made, or says it is already undone. */
export function undoToast(msg: string): void {
  const rec = topUndo();
  toast(msg, {
    label: "Undo",
    rec,
    fn: () => {
      if (rec && topUndo() === rec) undoLast();
      else toast("Already undone");
    },
  });
}

export function pushUndo(label: string, fn: () => void): UndoRecord {
  const { store } = ctx();
  const rec: UndoRecord = { label, fn, ws: store.workshopId, who: store.principal.id };
  undoStack.push(rec);
  if (undoStack.length > 50) undoStack.shift();
  updateUndoButtons();
  return rec;
}

export function undoLast(): void {
  const top = topUndo();
  if (!top) {
    toast("Nothing to undo");
    return;
  }
  // Keep another workshop's undo record for when that workshop is open again.
  if (!isHere(top)) {
    toast("Nothing to undo in this workshop");
    return;
  }
  const u = undoStack.pop()!;
  updateUndoButtons();
  $$(".toast", document.getElementById("toasts") ?? document).forEach((x) => {
    if (toastRecs.get(x) === u) x.remove();
  });
  u.fn();
  commit();
  ui.rerender();
  toast(`Undone: ${u.label}`);
}

export function updateUndoButtons(): void {
  if (!isMounted()) return;
  const top = topUndo();
  const here = isHere(top);
  $$<HTMLButtonElement>("[data-act='undo']").forEach((b) => {
    b.disabled = !here;
    b.title = top ? `Undo: ${top.label} (${MOD}+Z)` : "Nothing to undo";
  });
}

// ---------------------------------------------------------------- refused changes

const REJECTED: Record<RejectReason, string> = {
  "read-only": "Not saved: you can't change that part of the workshop.",
  "no-access": "Not saved: that table isn't open to you.",
  unavailable: "Not saved: that table isn't available yet. Try again in a moment.",
  invalid: "Not saved: that value can't be used.",
  missing: "Not saved: someone else deleted or moved that note.",
};

/** One toast for a set of refused changes. Never quotes what was typed. */
export function rejectedMessage(rejected: readonly RejectedChange[]): string {
  const first = rejected[0];
  return first ? REJECTED[first.reason] : REJECTED.invalid;
}
