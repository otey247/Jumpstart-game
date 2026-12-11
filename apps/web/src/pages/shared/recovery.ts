// The notice a page shows when the server refused changes from this device: the store kept a recovery copy (an
// offline companion backup of what this device had) before reloading the workshop from the server. The person can
// download it and compare. Any view with a store can mount it; it appears only when a copy is made.

import { IC, esc } from "../../companion/dom.ts";
import { fileBase } from "../../companion/harvest-export.ts";
import { RECOVERY_NOTICE, type CompanionStore, type RecoveryCopy } from "../../store/types.ts";
import { saveFile } from "./dialog.ts";

/** Save a recovery copy as a backup file the offline companion opens. */
export function downloadRecoveryCopy(store: CompanionStore, copy: RecoveryCopy): void {
  const stamp = copy.savedAt.slice(0, 19).replace(/[^0-9]/g, "");
  saveFile(
    `${fileBase(store.workshop)}-recovered-${stamp}.json`,
    JSON.stringify(copy.backup, null, 2),
    "application/json",
  );
}

/**
 * Show the recovery notice in `host` whenever the store keeps a recovery copy. Returns what removes it. With
 * `now`, a copy the store already holds shows at once.
 */
export function mountRecoveryNotice(host: HTMLElement, store: CompanionStore, { now = false } = {}): () => void {
  const box = document.createElement("div");
  box.className = "recovery-notice";
  box.setAttribute("role", "status");
  box.hidden = true;
  host.prepend(box);
  let copy: RecoveryCopy | null = null;
  const show = (c: RecoveryCopy): void => {
    copy = c;
    box.innerHTML = `<p>${esc(RECOVERY_NOTICE)}</p><div class="recovery-actions"><button type="button" class="btn btn-primary" data-act="recovery-download">${IC.download}Download</button><button type="button" class="icon-btn" data-act="recovery-close" aria-label="Close">${IC.close}</button></div>`;
    box.hidden = false;
  };
  box.addEventListener("click", (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-act]") : null;
    if (!b) return;
    if (b.dataset.act === "recovery-download" && copy) downloadRecoveryCopy(store, copy);
    if (b.dataset.act === "recovery-close") {
      box.hidden = true;
      box.innerHTML = "";
    }
  });
  const off = store.on("recovery", show);
  const held = store.recoveryCopy();
  if (now && held) show(held);
  return () => {
    off();
    box.remove();
  };
}
