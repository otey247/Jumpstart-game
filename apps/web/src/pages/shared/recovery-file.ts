// A recovery copy as the file a person downloads: the backup format, which Import a backup takes and the offline
// companion opens. Apart from the notice (recovery.ts), so signing out offers the file without loading the notice.

import { fileBase } from "../../companion/file-names.ts";
import type { RecoveryCopy } from "../../store/types.ts";
import { saveFile } from "./dialog.ts";

/** The file a copy downloads as. */
export function recoveryFileName(copy: RecoveryCopy): string {
  const stamp = copy.savedAt.slice(0, 19).replace(/[^0-9]/g, "");
  return `${fileBase(copy.backup.workshop)}-not-saved-${stamp}.json`;
}

/** Save a recovery copy as a backup file: Import a backup takes it, and the offline companion opens it. */
export function downloadRecoveryCopy(copy: RecoveryCopy): void {
  saveFile(recoveryFileName(copy), JSON.stringify(copy.backup, null, 2), "application/json");
}
