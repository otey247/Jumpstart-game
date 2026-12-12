// A recovery copy as the file a person downloads: the backup format, which Import a backup takes and the offline
// companion opens; and what to do with it next, in words. Apart from the notice (recovery.ts), so signing out offers
// the file without loading the notice.

import { fileBase } from "../../companion/file-names.ts";
import type { RecoveryCopy } from "../../store/types.ts";
import { saveFile } from "./dialog.ts";

/** The file a copy downloads as. */
export function recoveryFileName(copy: RecoveryCopy): string {
  const stamp = copy.savedAt.slice(0, 19).replace(/[^0-9]/g, "");
  return `${fileBase(copy.backup.workshop)}-not-saved-${stamp}.json`;
}

/**
 * The copies downloaded on this page since it opened. A browser never says whether it kept a file (a save dialog
 * cancelled, a download blocked), so these stay within reach: the notice offers them again, and so does leaving.
 */
const downloadedHere = new Set<string>();

const visitKey = (copy: RecoveryCopy): string => `${copy.backup.workshop.id}|${copy.savedAt}`;

/** Save a recovery copy as a backup file: Import a backup takes it, and the offline companion opens it. */
export function downloadRecoveryCopy(copy: RecoveryCopy): void {
  saveFile(recoveryFileName(copy), JSON.stringify(copy.backup, null, 2), "application/json");
  downloadedHere.add(visitKey(copy));
}

/** Whether a copy was downloaded on this page, since it opened. */
export function downloadedThisVisit(copy: RecoveryCopy): boolean {
  return downloadedHere.has(visitKey(copy));
}

/** Who holds the copy, and how things stand: what they can do with it next. */
export interface RecoveryReader {
  role: "facilitator" | "scribe" | "participant";
  /** Joined with a code: no sign-in to come back to. */
  guest: boolean;
  archived: boolean;
  /** The session ended. */
  ended: boolean;
}

/**
 * What a merge can't do: it adds notes the workshop doesn't have, and changes nothing it already has. A file can
 * hold a changed note, players, a use case, or the workshop's details all the same, so the next step says so.
 */
export const RECOVERY_BY_HAND =
  "Changes to existing notes, players, use cases, and workshop details have to be made again by hand.";
const BY_HAND = RECOVERY_BY_HAND;

export const RECOVERY_NEXT = Object.freeze({
  guest: `Download them and give the file to the facilitator, who can add new notes back to the workshop. ${BY_HAND}`,
  scribe: `Download them and give the file to a facilitator, who can add new notes back to the workshop. ${BY_HAND}`,
  facilitator: `Download them, then add new notes back with Import a backup and Merge into this workshop. ${BY_HAND}`,
  archived: `Download them. To add new notes back, reactivate the workshop on the Workshops page, then use Import a backup and Merge into this workshop. ${BY_HAND}`,
  signIn: "Sign in again to save them from this device, or download them to keep a copy.",
});

/** What to do next with the changes, in plain words. */
export function recoveryNextStep(r: RecoveryReader): string {
  if (r.guest) return RECOVERY_NEXT.guest;
  if (r.ended) return RECOVERY_NEXT.signIn;
  if (r.role !== "facilitator") return RECOVERY_NEXT.scribe;
  return r.archived ? RECOVERY_NEXT.archived : RECOVERY_NEXT.facilitator;
}
