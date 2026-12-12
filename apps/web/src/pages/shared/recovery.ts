// The notice for changes the workshop didn't take: the store kept them in a recovery copy (remote/recovery.ts), a
// backup file of exactly those changes. Every page where this device can make changes shows it (the companion views,
// the control room, People) as soon as a copy is kept, and again on every visit until the person downloads it; the
// start and join pages offer a guest's copy after their session ended, first making it from what the device kept
// when the session ended with no page open. It says what to do next for this person: a guest or scribe gives the
// file to a facilitator, a facilitator merges it, and staff whose session ended sign in again. Screen readers hear
// it through a polite live region of its own (`sr-notice`), so a status that changes a moment later, such as the
// connection coming back, doesn't replace it before it is read out.
//
// A browser never says whether it kept a file: a save dialog cancelled or a download blocked looks the same as one
// that worked. So Download doesn't end the offer. The notice then says where to look and its button reads Download
// again; a copy downloaded on this page comes back, quietly, when the page is opened again during the visit; and the
// Workshops page keeps offering a downloaded copy of a workshop that can't be opened any more for a day.
//
// The same place shows the storage notice (store/types.ts STORAGE_NOTICE): this device failed to keep a change the
// workshop doesn't have yet, so the change lives on the open page alone. It offers a backup of the workshop as the
// page has it, and goes when the change has synced or the device keeps changes again.

import { endedGuests, forgetEndedGuest } from "../../app/offline-me.ts";
import { GAME_INFO, toOfflineBackup } from "@gt/model";
import { IC, esc } from "../../companion/basics.ts";
import { fileBase } from "../../companion/file-names.ts";
import { announce as announceNotice } from "../../companion/notify.ts";
import { isGuest } from "../../companion/people.ts";
import {
  forgetKeptCopy,
  keptCopyRefs,
  markCopyDownloaded,
  newestRecoveryCopy,
  recoveryCopies,
  type KeptCopyRef,
} from "../../store/remote/persistence.ts";
import {
  RECOVERY_NOTICE,
  STORAGE_NEXT,
  STORAGE_NOTICE,
  type CompanionStore,
  type RecoveryCopy,
} from "../../store/types.ts";
import { saveFile } from "./dialog.ts";
import {
  RECOVERY_NEXT,
  downloadRecoveryCopy,
  downloadedThisVisit,
  recoveryFileName,
  recoveryNextStep,
  type RecoveryReader,
} from "./recovery-file.ts";

export {
  RECOVERY_NEXT,
  downloadRecoveryCopy,
  recoveryFileName,
  recoveryNextStep,
  type RecoveryReader,
} from "./recovery-file.ts";

export interface RecoveryNoticeOptions {
  /** Sit in a companion view's column (the companion's main has no padding of its own). */
  inset?: boolean;
  /** Read the notice out politely. Defaults to the page's notice region. */
  announce?: (text: string) => void;
}

/** Where to look after a download: a browser doesn't say whether it kept the file. */
export const checkDownloads = (name: string): string => `Check your downloads for ${name}.`;

/** Whether a copy was downloaded already, so its notice offers it again instead of warning. */
const downloadedAlready = (copy: RecoveryCopy): boolean => copy.downloadedAt !== null;

interface Box {
  /** Show a copy (null hides the notice). `say` reads it out. */
  show(copy: RecoveryCopy | null, say: boolean): void;
  /** Write the next step again (how things stand changed). */
  refresh(): void;
  copy(): RecoveryCopy | null;
  remove(): void;
}

/** The page's main heading in `host` (the open view's, in the companion), else `host` when it takes focus. */
function pageHeading(host: HTMLElement): HTMLElement | null {
  const h = [...host.querySelectorAll<HTMLElement>("h1")].find((el) => !el.closest("[hidden]"));
  if (!h) return host.hasAttribute("tabindex") ? host : null;
  if (!h.hasAttribute("tabindex")) h.setAttribute("tabindex", "-1");
  return h;
}

function noticeBox(
  host: HTMLElement,
  opts: RecoveryNoticeOptions,
  next: () => string,
  downloaded: (copy: RecoveryCopy) => void,
): Box {
  const box = document.createElement("section");
  box.className = opts.inset ? "recovery-notice recovery-notice--view" : "recovery-notice";
  box.setAttribute("aria-label", "Changes not saved");
  box.hidden = true;
  host.prepend(box);
  const say = opts.announce ?? ((text: string) => announceNotice(text, "sr-notice"));
  let shown: RecoveryCopy | null = null;
  const render = (): void => {
    // Drawn again (the copy changed, or was just downloaded): the button with focus keeps it.
    const a = document.activeElement;
    const act = a instanceof HTMLElement && box.contains(a) ? a.dataset.act : undefined;
    const again = shown !== null && downloadedAlready(shown);
    const title = again && shown ? checkDownloads(recoveryFileName(shown)) : RECOVERY_NOTICE;
    box.innerHTML = `<div class="recovery-text"><p class="recovery-title">${esc(title)}</p><p class="recovery-next">${esc(next())}</p></div><div class="recovery-actions"><button type="button" class="btn ${again ? "btn-secondary" : "btn-primary"}" data-act="recovery-download">${IC.download}${again ? "Download again" : "Download"}</button><button type="button" class="icon-btn" data-act="recovery-close" aria-label="Close">${IC.close}</button></div>`;
    if (act) box.querySelector<HTMLElement>(`[data-act="${act}"]`)?.focus({ preventScroll: true });
  };
  /** Take the notice off the page. Focus in it goes to the page's heading, not to the page itself. */
  const hide = (): void => {
    const had = box.contains(document.activeElement);
    box.hidden = true;
    box.innerHTML = "";
    if (had) pageHeading(host)?.focus({ preventScroll: true });
  };
  box.addEventListener("click", (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-act]") : null;
    if (!b || !shown) return;
    if (b.dataset.act === "recovery-download") {
      const copy = shown;
      downloadRecoveryCopy(copy);
      downloaded(copy);
      // The offer stays: the button now reads Download again, and the notice says where to look. (A store shows
      // its copy again as downloaded; with no store, the copy on screen is marked here.)
      if (shown === copy) shown = { ...copy, downloadedAt: new Date().toISOString() };
      if (shown) render();
      say(checkDownloads(recoveryFileName(copy)));
    } else if (b.dataset.act === "recovery-close") {
      shown = null;
      hide();
    }
  });
  return {
    show(copy, announce) {
      shown = copy;
      if (!copy) {
        hide();
        return;
      }
      render();
      box.hidden = false;
      if (announce) say(`${RECOVERY_NOTICE} ${next()}`);
    },
    refresh() {
      if (!shown) return;
      const el = box.querySelector(".recovery-next");
      const text = next();
      if (el && el.textContent !== text) el.textContent = text;
    },
    copy: () => shown,
    remove() {
      box.remove();
    },
  };
}

/** How the person with this store stands, for the next step. */
function readerOf(store: CompanionStore): RecoveryReader {
  return {
    role: store.grant.role,
    guest: isGuest(store.principal),
    archived: store.grant.archived,
    ended: store.status === "session-ended",
  };
}

/**
 * Offer the store's recovery copy in `host` (prepended): at once when one is kept and not downloaded, and whenever
 * the store keeps changes in one. Returns what removes it.
 */
export function mountRecoveryNotice(
  host: HTMLElement,
  store: CompanionStore,
  opts: RecoveryNoticeOptions = {},
): () => void {
  const box = noticeBox(
    host,
    opts,
    () => recoveryNextStep(readerOf(store)),
    (copy) => store.recoveryDownloaded(copy),
  );
  const offs = [
    store.on("recovery", (copy) => {
      if (!copy) {
        box.show(null, false);
        return;
      }
      const before = box.copy();
      if (copy.downloadedAt !== null) {
        // Downloaded here: the notice stays until it is closed, and doesn't come back.
        if (before && before.savedAt === copy.savedAt) box.show(copy, false);
        return;
      }
      // Read out when it appears, not each time more changes join a copy on screen.
      box.show(copy, !before || before.savedAt !== copy.savedAt);
    }),
    store.on("status", () => box.refresh()),
    store.on("change", () => box.refresh()),
  ];
  const held = store.recoveryCopy();
  if (held && held.downloadedAt === null) box.show(held, true);
  // Downloaded on this page: still within reach, and not read out again.
  else if (held && downloadedThisVisit(held)) box.show(held, false);
  const offStorage = mountStorageNotice(host, store, opts);
  return () => {
    for (const off of offs) off();
    offStorage();
    box.remove();
  };
}

/**
 * Say so while this device fails to keep a change the workshop doesn't have yet (the store's `storage` event), with
 * a backup of the workshop as this page has it. Returns what removes it.
 */
function mountStorageNotice(host: HTMLElement, store: CompanionStore, opts: RecoveryNoticeOptions): () => void {
  const box = document.createElement("section");
  box.className = opts.inset ? "storage-notice storage-notice--view" : "storage-notice";
  box.setAttribute("aria-label", "Changes not kept on this device");
  box.hidden = true;
  host.prepend(box);
  const say = opts.announce ?? ((text: string) => announceNotice(text, "sr-notice"));
  const show = (bad: boolean): void => {
    if (bad === !box.hidden) return;
    if (!bad) {
      const had = box.contains(document.activeElement);
      box.hidden = true;
      box.innerHTML = "";
      if (had) pageHeading(host)?.focus({ preventScroll: true });
      return;
    }
    box.innerHTML = `<div class="recovery-text"><p class="recovery-title">${esc(STORAGE_NOTICE)}</p><p class="recovery-next">${esc(STORAGE_NEXT)}</p></div><div class="recovery-actions"><button type="button" class="btn btn-primary" data-act="storage-backup">${IC.download}Download a backup</button></div>`;
    box.hidden = false;
    say(`${STORAGE_NOTICE} ${STORAGE_NEXT}`);
  };
  box.addEventListener("click", (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>('[data-act="storage-backup"]') : null;
    if (!b) return;
    const name = `${fileBase(store.workshop)}-backup.json`;
    const backup = toOfflineBackup(store.workshop, GAME_INFO, store.serverNow());
    saveFile(name, JSON.stringify(backup, null, 2), "application/json");
    say(checkDownloads(name));
  });
  const off = store.on("storage", show);
  show(store.storageProblem());
  return () => {
    off();
    box.remove();
  };
}

/** How long the Workshops page keeps offering a downloaded copy of a workshop that can't be opened any more. */
const AGAIN_MS = 24 * 60 * 60 * 1000;

/** Whether a downloaded copy is still offered with no workshop open. */
function stillOffered(copy: RecoveryCopy): boolean {
  if (downloadedThisVisit(copy)) return true;
  const at = copy.downloadedAt === null ? NaN : Date.parse(copy.downloadedAt);
  return Number.isFinite(at) && Date.now() - at < AGAIN_MS;
}

/**
 * Keep what this device still holds for guests whose session ended with no page open (store/remote/rescue.ts, loaded
 * only then) in recovery copies. A guest whose copy can't be kept yet stays on the list for the next visit.
 */
async function keepEndedGuests(): Promise<void> {
  const ended = endedGuests();
  if (!ended.length) return;
  try {
    const { rescueEnded } = await import("../../store/remote/rescue.ts");
    for (const g of ended) {
      await rescueEnded(g.personId, g.workshopId);
      forgetEndedGuest(g.personId);
    }
  } catch {
    // IndexedDB refused, or the code couldn't load: tried again on the next visit.
  }
}

/**
 * Offer copies this device keeps, with no store for them: a guest's after their session ended (the start page signed
 * out, and the join page), or a staff member's for a workshop they can no longer open (the Workshops page). `which`
 * picks them. Copies not downloaded yet are offered, and downloaded ones for a while longer (stillOffered).
 *
 * With `person` (the signed-in person's presence id), the copies are found in that person's recovery database
 * itself: the list of copies not downloaded yet is a cache that two tabs writing at once can leave a name out of.
 * Signed out, the list is what says whose copy is a guest's, so it is all there is to go by.
 * Returns what removes them.
 */
export function mountKeptCopies(
  host: HTMLElement,
  which: (ref: KeptCopyRef) => boolean,
  opts: RecoveryNoticeOptions & { person?: string } = {},
): () => void {
  let removed = false;
  const boxes: Box[] = [];
  void (async () => {
    await keepEndedGuests();
    if (removed) return;
    const refs = keptCopyRefs();
    if (opts.person) {
      const person = opts.person;
      const onDevice = await recoveryCopies(person).catch(() => new Map<string, RecoveryCopy[]>());
      if (removed) return;
      for (const workshopId of onDevice.keys()) {
        if (!refs.some((r) => r.personId === person && r.workshopId === workshopId))
          refs.push({ personId: person, workshopId, guest: false });
      }
    }
    for (const ref of refs.filter(which).reverse()) {
      const copy = await newestRecoveryCopy(ref.personId, ref.workshopId).catch(() => null);
      if (removed) return;
      if (!copy || copy.downloadedAt !== null) {
        // Settled or downloaded meanwhile (in another tab): take it off the list.
        forgetKeptCopy(ref.personId, ref.workshopId);
        if (!copy || !stillOffered(copy)) continue;
      }
      const box = noticeBox(
        host,
        opts,
        () => (ref.guest ? RECOVERY_NEXT.guest : RECOVERY_NEXT.scribe),
        (c) => void markCopyDownloaded(ref, c),
      );
      boxes.push(box);
      // The first not downloaded yet is read out; the rest are on screen with it.
      box.show(copy, copy.downloadedAt === null && !boxes.some((b) => b !== box && b.copy()?.downloadedAt === null));
    }
  })();
  return () => {
    removed = true;
    for (const b of boxes) b.remove();
  };
}
