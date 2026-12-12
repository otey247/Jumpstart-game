// What leaving this device would delete, and the question asked first.
//
// Signing out, leaving a workshop, and joining with a code over another session all clear what the device keeps for
// the person. Before that, everything that exists only here is found on the device itself, not from any list:
//   - a recovery copy that is not downloaded yet, or one that was downloaded on this page (a browser never says
//     whether it kept the file);
//   - a workshop open in this tab with changes the server hasn't confirmed, which no recovery copy holds: a backup
//     of that workshop;
//   - documents with unconfirmed changes that no open workshop holds (a workshop that didn't open in time, a table
//     that went while no page was open and whose copy couldn't be kept): read into a copy to offer.
// The question lists each as one file with its own button. One click downloads one file, because a browser can block
// the second of two downloads that one click starts. Nothing here deletes anything: staying keeps it all.

import { GAME_INFO, toOfflineBackup, type OfflineBackup } from "@gt/model";
import { esc, isolated, plain, sentenceHtml } from "../companion/basics.ts";
import { fileBase } from "../companion/file-names.ts";
import { saveFile } from "../pages/shared/dialog.ts";
import {
  RECOVERY_BY_HAND,
  RECOVERY_NEXT,
  downloadRecoveryCopy,
  downloadedThisVisit,
  recoveryFileName,
} from "../pages/shared/recovery-file.ts";
import type { RemoteStore } from "../store/remote-store.ts";
import {
  keptCopyRefs,
  markCopyDownloaded,
  newestRecoveryCopy,
  recoveryCopies,
  unsyncedDatabases,
} from "../store/remote/persistence.ts";
import type { RecoveryCopy } from "../store/types.ts";

/** One file that holds changes leaving would delete. */
export interface LeavingFile {
  /** copy: changes the workshop didn't take (or never got). backup: everything this device has of a workshop. */
  kind: "copy" | "backup";
  /** The file's name. */
  name: string;
  /** The workshop's name, or "" when it has none. */
  workshop: string;
  /** What the file holds. */
  backup: OfflineBackup;
  /** Downloaded on this page already: offered again, with no warning. */
  again: boolean;
  /** Save the file, and note that it was downloaded. */
  save(): void;
}

export interface LeavingLoss {
  files: LeavingFile[];
  /** Workshops with unconfirmed changes no file can carry (a document that won't load, a deleted note, live state). */
  unreadable: number;
}

const copyFile = (copy: RecoveryCopy, again: boolean, downloaded: () => void): LeavingFile => ({
  kind: "copy",
  name: recoveryFileName(copy),
  workshop: copy.backup.workshop.client,
  backup: copy.backup,
  again,
  save: () => {
    downloadRecoveryCopy(copy);
    downloaded();
  },
});

/**
 * What the people leaving would lose from this device. `stores` are the workshops open in this tab; `people` are the
 * presence ids of everyone whose data leaving deletes.
 */
export async function whatLeavingLoses(
  stores: readonly RemoteStore[],
  people: ReadonlySet<string>,
): Promise<LeavingLoss> {
  // Changes on their way into a recovery copy, and documents no visit opens any more, are kept first.
  await Promise.all(stores.map((s) => s.whenKept().then(() => s.keepStranded())));
  await Promise.all(stores.map((s) => s.whenKept()));

  const files: LeavingFile[] = [];
  for (const s of stores) {
    if (!s.hasChangesToBackUp()) continue;
    const backup = toOfflineBackup(s.workshop, GAME_INFO, s.serverNow());
    const name = `${fileBase(s.workshop)}-backup.json`;
    files.push({
      kind: "backup",
      name,
      workshop: s.workshop.client,
      backup,
      again: false,
      save: () => saveFile(name, JSON.stringify(backup, null, 2), "application/json"),
    });
  }

  const listed = keptCopyRefs();
  let unreadable = 0;
  for (const person of people) {
    const mine = stores.filter((s) => s.principal.id === person);
    const onDevice = await recoveryCopies(person).catch(() => new Map<string, RecoveryCopy[]>());
    const workshops = new Set<string>([
      ...onDevice.keys(),
      ...listed.filter((r) => r.personId === person).map((r) => r.workshopId),
      ...mine.map((s) => s.workshopId),
    ]);
    /** The copies offered for each workshop: what documents hold beyond them is read below. */
    const offered = new Map<string, RecoveryCopy[]>();
    for (const workshopId of workshops) {
      const store = mine.find((s) => s.workshopId === workshopId) ?? null;
      const guest = listed.find((r) => r.personId === person && r.workshopId === workshopId)?.guest ?? false;
      const kept = onDevice.get(workshopId) ?? [];
      const seen = new Set<string>();
      const add = (copy: RecoveryCopy, again: boolean, downloaded: () => void): void => {
        if (seen.has(copy.savedAt)) return;
        seen.add(copy.savedAt);
        files.push(copyFile(copy, again, downloaded));
        offered.set(workshopId, [...(offered.get(workshopId) ?? []), copy]);
      };
      // The page's own copy first: it is the newest, and it is offered even when the device wouldn't keep it.
      const here = store?.recoveryCopy() ?? null;
      if (here && store) {
        if (here.downloadedAt === null) add(here, false, () => store.recoveryDownloaded(here));
        else if (downloadedThisVisit(here)) add(here, true, () => undefined);
      }
      // Then what the device keeps: copies not downloaded yet as one (another tab's too), and this visit's downloads.
      if (kept.some((c) => c.downloadedAt === null)) {
        const waiting = await newestRecoveryCopy(person, workshopId).catch(() => null);
        if (waiting && waiting.downloadedAt === null) {
          add(waiting, false, () => void markCopyDownloaded({ personId: person, workshopId, guest }, waiting));
        }
      }
      for (const copy of kept)
        if (copy.downloadedAt !== null && downloadedThisVisit(copy)) add(copy, true, () => undefined);
    }

    // Documents with unconfirmed changes that no open workshop holds.
    const held = new Set(mine.flatMap((s) => s.heldDatabases()));
    const flagged = await unsyncedDatabases(person).catch(() => new Map<string, string[]>());
    for (const [workshopId, names] of flagged) {
      const rest = names.filter((n) => !held.has(n));
      if (!rest.length) continue;
      try {
        const { readKept } = await import("../store/remote/rescue.ts");
        const read = await readKept(person, workshopId, rest, offered.get(workshopId) ?? []);
        if (read.copy) files.push(copyFile(read.copy, false, () => undefined));
        if (read.other) unreadable += 1;
      } catch {
        unreadable += 1;
      }
    }
  }
  return { files, unreadable };
}

// ---------------------------------------------------------------- the question

/** What the person is doing: signing out (staff), leaving the workshop (a guest), or joining with a code. */
export type LeavingHow = "sign-out" | "leave" | "join";

interface Words {
  /** The dialog's title when nothing is at risk any more. */
  title: string;
  /** The dialog's title while something would be lost. */
  warning: string;
  /** "Signing out", in a sentence. */
  doing: string;
  go: string;
  anyway: string;
}

const HAVE_NOT_SYNCED = "Some changes haven't synced";

export const LEAVING_WORDS: Readonly<Record<LeavingHow, Words>> = Object.freeze({
  "sign-out": {
    title: "Sign out?",
    warning: HAVE_NOT_SYNCED,
    doing: "Signing out",
    go: "Sign out",
    anyway: "Sign out anyway",
  },
  leave: {
    title: "Leave the workshop?",
    warning: "Leave the workshop?",
    doing: "Leaving",
    go: "Leave",
    anyway: "Leave anyway",
  },
  join: {
    title: "Join with this code?",
    warning: HAVE_NOT_SYNCED,
    doing: "Joining",
    go: "Join",
    anyway: "Join anyway",
  },
});

/** What to do with the files: a guest hands them over, as the notice says; staff may be a facilitator or a scribe. */
export const LEAVING_NEXT = Object.freeze({
  guest: RECOVERY_NEXT.guest,
  staff: `Download them first. A facilitator can add new notes back with Import a backup and Merge into this workshop. ${RECOVERY_BY_HAND}`,
});

/** What a file is, in a few words, for its row. */
function fileLabel(f: LeavingFile): string {
  const of = isolated(f.workshop) || "this workshop";
  return f.kind === "copy" ? `Changes not saved to ${of}` : `Backup of ${of}`;
}

/**
 * Ask before leaving. Each file has a button of its own; once every file was downloaded on this page, the button
 * that leaves loses its warning. Resolves true when the person leaves, false when they stay.
 */
export function askBeforeLeaving(how: LeavingHow, guest: boolean, loss: LeavingLoss): Promise<boolean> {
  const w = LEAVING_WORDS[how];
  const done = loss.files.map((f) => f.again);
  const settled = (): boolean => loss.unreadable === 0 && done.every(Boolean);
  const calm = settled();
  const many = loss.files.length !== 1;
  const paras: string[] = calm
    ? [
        `You downloaded the changes this device couldn't save. ${w.doing} removes them from this device, so check that you have the ${many ? "files" : "file"} first.`,
      ]
    : [`This device has changes that haven't synced yet. ${w.doing} removes them from this device.`];
  if (!calm && loss.files.length) paras.push(guest ? LEAVING_NEXT.guest : LEAVING_NEXT.staff);
  if (loss.unreadable) {
    paras.push(
      loss.files.length
        ? "Some of the changes can't be downloaded. Cancel to keep them on this device until they sync."
        : "They can't be downloaded. Cancel to keep them on this device until they sync.",
    );
  }
  const d = document.createElement("dialog");
  d.className = "modal";
  d.setAttribute("aria-labelledby", "leave-h");
  const rows = loss.files
    .map((f, i) => {
      const label = fileLabel(f);
      const act = f.again ? "Download again" : "Download";
      return `<li class="leave-file"><span class="leave-what"><span class="leave-label">${sentenceHtml(label)}</span><span class="leave-name">${esc(f.name)}</span></span><button type="button" class="btn btn-secondary" data-file="${i}" aria-label="${esc(plain(`${act}: ${label}`))}">${act}</button></li>`;
    })
    .join("");
  d.innerHTML = `<div class="modal-inner"><h2 id="leave-h">${esc(calm ? w.title : w.warning)}</h2>${paras
    .map((p) => `<p>${esc(p)}</p>`)
    .join(
      "",
    )}${rows ? `<ul class="leave-files">${rows}</ul>` : ""}<p class="leave-said" role="status"></p><div class="modal-actions"><button type="button" class="btn btn-ghost" data-act="cancel">Cancel</button><button type="button" class="btn ${calm ? "btn-primary" : "btn-dark"}" data-act="go">${esc(calm ? w.go : w.anyway)}</button></div></div>`;
  document.body.appendChild(d);
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  return new Promise<boolean>((resolve) => {
    const finish = (leave: boolean): void => {
      if (d.open) d.close();
      d.remove();
      if (opener && document.contains(opener)) opener.focus();
      resolve(leave);
    };
    d.addEventListener("click", (ev) => {
      const b = ev.target instanceof Element ? ev.target.closest<HTMLElement>("button") : null;
      if (!b) return;
      if (b.dataset.act === "cancel") return finish(false);
      if (b.dataset.act === "go") return finish(true);
      const i = Number(b.dataset.file);
      const file = loss.files[i];
      if (!file) return;
      file.save();
      done[i] = true;
      // Changed in place, so the button keeps focus.
      b.textContent = "Download again";
      b.setAttribute("aria-label", plain(`Download again: ${fileLabel(file)}`));
      const said = d.querySelector<HTMLElement>(".leave-said");
      // A browser doesn't say whether it kept the file: the person checks, and can download it again.
      if (said) said.textContent = `Check your downloads for ${file.name}.`;
      if (settled()) {
        const go = d.querySelector<HTMLElement>('[data-act="go"]');
        if (go) {
          go.textContent = w.go;
          go.className = "btn btn-primary";
        }
      }
    });
    d.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      finish(false);
    });
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
    // Focus starts on what keeps the changes: the first file still to download, else Cancel; with nothing at risk,
    // on the button that leaves.
    const first = calm
      ? d.querySelector<HTMLElement>('[data-act="go"]')
      : (d.querySelector<HTMLElement>(`[data-file="${done.indexOf(false)}"]`) ??
        d.querySelector<HTMLElement>('[data-act="cancel"]'));
    first?.focus();
  });
}
