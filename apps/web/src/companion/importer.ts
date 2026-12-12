// Importing a backup from the offline companion: as a new workshop, or merged into this one (facilitators).
// The file is untrusted: fromOfflineBackup checks and normalizes it before anything else reads it.

import {
  BACKUP_MESSAGES,
  BackupError,
  ENTRY_FIELDS,
  backupTooLargeMessage,
  fromOfflineBackup,
  HOSTED_WORKSHOP_LIMITS,
  type Entry,
  type OfflineWorkshop,
  type Workshop,
} from "@gt/model";
import { StoreError, type MergeResult } from "../store/types.ts";
import { byId, fmtDate, isolated, plural } from "./basics.ts";
import { choiceDialog, type Choice } from "./dialogs.ts";
import { carryToast, toast } from "./notify.ts";
import { closeWsMenu } from "./shell.ts";
import { canChangeWorkshops, ctx, isFacilitator, isMounted, ui, ws } from "./state.ts";

/** Import is offered to people who can create workshops or merge into this one, while their session lasts. */
export const canImport = (): boolean =>
  (ctx().store.capabilities.createWorkshops || isFacilitator()) && canChangeWorkshops();

/** Open the file picker. */
export function startImport(): void {
  closeWsMenu();
  if (!canImport()) return;
  const f = byId<HTMLInputElement>("import-file");
  if (!f) return;
  f.value = "";
  f.click();
}

/**
 * Why a backup is too large to import here. A workshop on the server holds fewer tables and notes than the backup
 * format allows, so hosted views quote the server's limits, as the server does; on this device the format's apply.
 */
export const tooLargeHere = (): string =>
  ctx().store.mode === "hosted" ? backupTooLargeMessage(HOSTED_WORKSHOP_LIMITS) : BACKUP_MESSAGES.tooLarge;

const failMessage = (err: unknown): string =>
  err instanceof BackupError && err.message === BACKUP_MESSAGES.tooLarge
    ? tooLargeHere()
    : err instanceof BackupError || err instanceof StoreError
      ? err.message
      : "That backup couldn't be imported. Try again.";

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether a note in a file says something else than the note here with its id (the table aside: a merge matches tables by name too). */
const differs = (a: Entry, b: Entry): boolean => ENTRY_FIELDS.some((f) => f !== "table" && !sameJson(a[f], b[f]));

/** A list in words: "players", "players and use cases", "players, use cases, and workshop details". */
function listed(words: readonly string[]): string {
  if (words.length < 3) return words.join(" and ");
  return `${words.slice(0, -1).join(", ")}, and ${words[words.length - 1]!}`;
}

/**
 * What a merge did, for the person who merged: how many notes it added, how many the workshop already had (a merge
 * leaves those as they are, so a file that holds a changed version of one changes nothing), and what else in the
 * file a merge never applies where it differs from the workshop: players, use cases, and the workshop's details.
 * `here` is the workshop the file went into.
 */
export function mergeMessage(r: MergeResult, file: OfflineWorkshop, here: Workshop): string {
  const name = isolated(here.client) || "this workshop";
  const out = [r.added > 0 ? `Merged ${plural(r.added, "note")} into ${name}.` : `No notes were added to ${name}.`];
  if (r.skipped > 0) {
    const one = r.skipped === 1;
    out.push(
      `${plural(r.skipped, "note")} in the file ${one ? "is" : "are"} already in this workshop and ${one ? "wasn't" : "weren't"} changed.`,
    );
    const mine = new Map(here.entries.map((e) => [e.id, e]));
    const changed = file.entries.some((e) => {
      const kept = mine.get(e.id);
      return kept !== undefined && differs(e, kept);
    });
    if (changed) {
      out.push(
        one
          ? "It differs from the file: make that change again by hand."
          : "They differ from the file: make those changes again by hand.",
      );
    }
  }
  // A table of the file matches one here by id, then by name; one that matches none was added whole.
  const match = (t: { id: string; name: string }) =>
    here.tables.find((x) => x.id === t.id) ?? here.tables.find((x) => x.name.toLowerCase() === t.name.toLowerCase());
  const left: string[] = [];
  const tables = file.tables.map((t) => [t, match(t)] as const);
  if (tables.some(([t, m]) => m && t.players.length > 0 && !sameJson(t.players, m.players))) left.push("players");
  if (tables.some(([t, m]) => m && t.useCase.some((l) => l.length > 0) && !sameJson(t.useCase, m.useCase))) {
    left.push("use cases");
  }
  if (
    file.client !== here.client ||
    file.date !== here.date ||
    file.session !== here.session ||
    !sameJson(file.challenge.front, here.challenge.front)
  ) {
    left.push("workshop details");
  }
  if (left.length) {
    const words = listed(left);
    out.push(`${words.charAt(0).toUpperCase()}${words.slice(1)} in the file weren't applied.`);
  }
  return out.join(" ");
}

/** Read an uploaded backup and ask where it goes. */
export async function handleImportText(text: string): Promise<void> {
  if (!isMounted()) return;
  let offline: OfflineWorkshop;
  try {
    offline = fromOfflineBackup(text);
  } catch (err) {
    toast(failMessage(err));
    return;
  }
  const c = ctx();
  const canNew = c.store.capabilities.createWorkshops;
  const canMerge = isFacilitator();
  const here = isolated(ws().client) || "the open workshop";
  const choices: Choice[] = [
    ...(canNew ? [{ id: "new", label: "Add as a new workshop", tone: "primary" as const }] : []),
    ...(canMerge
      ? [
          {
            id: "merge",
            label: "Merge into this workshop",
            tone: canNew ? ("secondary" as const) : ("primary" as const),
          },
        ]
      : []),
  ];
  if (!choices.length) return;
  const what = `${plural(offline.entries.length, "note")} at ${plural(offline.tables.length, "table")}${offline.date ? `, ${fmtDate(offline.date)}` : ""}.`;
  const how =
    canNew && canMerge
      ? `Add it as its own workshop, or merge its notes into ${here} to combine tables.`
      : canNew
        ? "It opens as its own workshop."
        : `Its notes merge into ${here}. Notes already here stay as they are.`;
  const choice = await choiceDialog({
    title: `Import ${isolated(offline.client) || "this workshop"}?`,
    body: `${what} ${how}`,
    choices,
  });
  if (!choice || !isMounted() || ctx() !== c) return;
  try {
    if (choice === "new") {
      const created = await c.store.importWorkshop(offline);
      carryToast(`Imported ${isolated(offline.client) || "workshop"} with ${plural(offline.entries.length, "note")}`);
      c.host.navigate(created.href);
    } else if (choice === "merge") {
      const r = await c.store.mergeBackup(offline);
      if (!isMounted() || ctx() !== c) return;
      ui.rerender();
      toast(mergeMessage(r, offline, ws()));
    }
  } catch (err) {
    if (isMounted() && ctx() === c) toast(failMessage(err));
  }
}
