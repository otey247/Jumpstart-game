// Undo and refused changes, as the companion has them, with the announcements and toasts of notify.ts. Undo is per
// device: each record is tagged with its workshop, and every undo looks its notes up by id when it runs, so it
// never acts on stale objects.

import type { RejectReason } from "@gt/model";
import type { RejectedChange } from "../store/types.ts";
import { $$, MOD } from "./basics.ts";
import { dropUndoToasts, toast } from "./notify.ts";
import { commit, ctx, isMounted, lockText, ui } from "./state.ts";

export { announce, bannerAnnouncement, bannerHtml, carryToast, showCarriedToast, toast } from "./notify.ts";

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
  // Nothing can change now (the session ended, or the workshop was archived): keep the record and say why.
  const locked = lockText();
  if (locked) {
    toast(locked);
    return;
  }
  const u = undoStack.pop()!;
  updateUndoButtons();
  dropUndoToasts(u);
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
