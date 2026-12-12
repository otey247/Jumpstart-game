// The notice for changes the workshop didn't take: the store kept them in a recovery copy (remote/recovery.ts), a
// backup file of exactly those changes. Every page where this device can make changes shows it (the companion views,
// the control room, People) as soon as a copy is kept, and again on every visit until the person downloads it; the
// start and join pages offer a guest's copy after their session ended, first making it from what the device kept
// when the session ended with no page open. It says what to do next for this person: a guest or scribe gives the
// file to a facilitator, a facilitator merges it, and staff whose session ended sign in again. Screen readers hear
// it through a polite live region of its own (`sr-notice`), so a status that changes a moment later, such as the
// connection coming back, doesn't replace it before it is read out.

import { endedGuests, forgetEndedGuest } from "../../app/offline-me.ts";
import { IC, esc } from "../../companion/basics.ts";
import { announce as announceNotice } from "../../companion/notify.ts";
import { isGuest } from "../../companion/people.ts";
import {
  forgetKeptCopy,
  keptCopyRefs,
  markCopyDownloaded,
  newestRecoveryCopy,
  type KeptCopyRef,
} from "../../store/remote/persistence.ts";
import { RECOVERY_NOTICE, type CompanionStore, type RecoveryCopy } from "../../store/types.ts";
import { downloadRecoveryCopy } from "./recovery-file.ts";

export { downloadRecoveryCopy, recoveryFileName } from "./recovery-file.ts";

/** Who holds the copy, and how things stand: what they can do with it next. */
export interface RecoveryReader {
  role: "facilitator" | "scribe" | "participant";
  /** Joined with a code: no sign-in to come back to. */
  guest: boolean;
  archived: boolean;
  /** The session ended. */
  ended: boolean;
}

export const RECOVERY_NEXT = Object.freeze({
  guest: "Download them and give the file to the facilitator, who can add them back to the workshop.",
  scribe: "Download them and give the file to a facilitator, who can add them back to the workshop.",
  facilitator: "Download them, then add them back with Import a backup and Merge into this workshop.",
  archived:
    "Download them. To add them back, reactivate the workshop on the Workshops page, then use Import a backup and Merge into this workshop.",
  signIn: "Sign in again to save them from this device, or download them to keep a copy.",
});

/** What to do next with the changes, in plain words. */
export function recoveryNextStep(r: RecoveryReader): string {
  if (r.guest) return RECOVERY_NEXT.guest;
  if (r.ended) return RECOVERY_NEXT.signIn;
  if (r.role !== "facilitator") return RECOVERY_NEXT.scribe;
  return r.archived ? RECOVERY_NEXT.archived : RECOVERY_NEXT.facilitator;
}

export interface RecoveryNoticeOptions {
  /** Sit in a companion view's column (the companion's main has no padding of its own). */
  inset?: boolean;
  /** Read the notice out politely. Defaults to the page's notice region. */
  announce?: (text: string) => void;
}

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
    box.innerHTML = `<div class="recovery-text"><p class="recovery-title">${esc(RECOVERY_NOTICE)}</p><p class="recovery-next">${esc(next())}</p></div><div class="recovery-actions"><button type="button" class="btn btn-primary" data-act="recovery-download">${IC.download}Download</button><button type="button" class="icon-btn" data-act="recovery-close" aria-label="Close">${IC.close}</button></div>`;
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
      downloadRecoveryCopy(shown);
      downloaded(shown);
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
  return () => {
    for (const off of offs) off();
    box.remove();
  };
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
 * Offer copies this device keeps that are not downloaded yet, with no store for them: a guest's after their session
 * ended (the start page signed out, and the join page), or a staff member's for a workshop they can no longer open
 * (the Workshops page). `which` picks them. Returns what removes them.
 */
export function mountKeptCopies(
  host: HTMLElement,
  which: (ref: KeptCopyRef) => boolean,
  opts: RecoveryNoticeOptions = {},
): () => void {
  let removed = false;
  const boxes: Box[] = [];
  void (async () => {
    await keepEndedGuests();
    if (removed) return;
    const refs = keptCopyRefs().filter(which);
    for (const ref of refs.reverse()) {
      const copy = await newestRecoveryCopy(ref.personId, ref.workshopId).catch(() => null);
      if (removed) return;
      if (!copy || copy.downloadedAt !== null) {
        // Settled or downloaded meanwhile (in another tab): take it off the list.
        forgetKeptCopy(ref.personId, ref.workshopId);
        continue;
      }
      const box = noticeBox(
        host,
        opts,
        () => (ref.guest ? RECOVERY_NEXT.guest : RECOVERY_NEXT.scribe),
        (c) => void markCopyDownloaded(ref, c),
      );
      boxes.push(box);
      // The first is read out; the rest are on screen with it.
      box.show(copy, boxes.length === 1);
    }
  })();
  return () => {
    removed = true;
    for (const b of boxes) b.remove();
  };
}
