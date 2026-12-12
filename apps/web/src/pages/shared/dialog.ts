// Dialogs of the pages' own (these pages have no companion shell), and saving and reading files.

import { esc, sentenceHtml } from "../../companion/basics.ts";

export interface DialogChoice<T> {
  label: string;
  value: T;
  /** dark: the action that can't be undone (focus starts on Cancel). */
  tone?: "primary" | "secondary" | "dark";
  /** Runs without closing the dialog (for example, a download before deciding). */
  stay?: () => void;
}

/**
 * A modal dialog of these pages' own: a title, one or more paragraphs, and buttons. Resolves with the chosen value,
 * or `cancel` when it is dismissed with Escape or the Cancel button.
 */
export function chooseDialog<T>(o: {
  title: string;
  body: string | readonly string[];
  choices: ReadonlyArray<DialogChoice<T>>;
  cancel: T;
  cancelLabel?: string;
}): Promise<T> {
  const d = document.createElement("dialog");
  d.className = "modal";
  d.setAttribute("aria-labelledby", "pg-dialog-h");
  const paras = (typeof o.body === "string" ? [o.body] : [...o.body]).map((p) => `<p>${sentenceHtml(p)}</p>`).join("");
  d.innerHTML = `<div class="modal-inner"><h2 id="pg-dialog-h">${sentenceHtml(o.title)}</h2>${paras}<div class="modal-actions"><button type="button" class="btn btn-ghost" data-i="-1">${esc(o.cancelLabel ?? "Cancel")}</button>${o.choices
    .map(
      (c, i) => `<button type="button" class="btn btn-${c.tone ?? "secondary"}" data-i="${i}">${esc(c.label)}</button>`,
    )
    .join("")}</div></div>`;
  document.body.appendChild(d);
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  return new Promise<T>((resolve) => {
    const done = (v: T): void => {
      if (d.open) d.close();
      d.remove();
      if (opener && document.contains(opener)) opener.focus();
      resolve(v);
    };
    d.addEventListener("click", (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-i]") : null;
      if (!b) return;
      const i = Number(b.dataset.i);
      const c = o.choices[i];
      if (!c) return done(o.cancel);
      if (c.stay) c.stay();
      else done(c.value);
    });
    d.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      done(o.cancel);
    });
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
    const destructive = o.choices.some((c) => c.tone === "dark");
    const first = destructive
      ? d.querySelector<HTMLElement>('[data-i="-1"]')
      : d.querySelector<HTMLElement>('[data-i="0"]');
    first?.focus();
  });
}

export function confirmDialog(o: {
  title: string;
  body: string | readonly string[];
  confirm: string;
}): Promise<boolean> {
  return chooseDialog({
    title: o.title,
    body: o.body,
    choices: [{ label: o.confirm, value: true, tone: "dark" }],
    cancel: false,
  });
}

// ---------------------------------------------------------------- files

/** Save text as a file on this device. */
export function saveFile(name: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Read a file the person picked, as text. Rejects with a message a person can act on. */
export async function readFileText(file: File, maxBytes: number): Promise<string> {
  if (file.size > maxBytes) throw new Error("That file is too large to be a workshop backup.");
  try {
    return await file.text();
  } catch {
    throw new Error("That file couldn't be read. Try again.");
  }
}
