// Importing a backup from the offline companion: as a new workshop, or merged into this one (facilitators).
// The file is untrusted: fromOfflineBackup checks and normalizes it before anything else reads it.

import { BackupError, fromOfflineBackup, type OfflineWorkshop } from "@gt/model";
import { StoreError } from "../store/types.ts";
import { byId, fmtDate, plural } from "./dom.ts";
import { choiceDialog, type Choice } from "./dialogs.ts";
import { carryToast, toast } from "./feedback.ts";
import { closeWsMenu } from "./shell.ts";
import { ctx, isFacilitator, isMounted, ui, ws } from "./state.ts";

/** Import is offered to people who can create workshops or merge into this one. */
export const canImport = (): boolean => ctx().store.capabilities.createWorkshops || isFacilitator();

/** Open the file picker. */
export function startImport(): void {
  closeWsMenu();
  if (!canImport()) return;
  const f = byId<HTMLInputElement>("import-file");
  if (!f) return;
  f.value = "";
  f.click();
}

const failMessage = (err: unknown): string =>
  err instanceof BackupError || err instanceof StoreError
    ? err.message
    : "That backup couldn't be imported. Try again.";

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
  const here = ws().client || "the open workshop";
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
    title: `Import ${offline.client || "this workshop"}?`,
    body: `${what} ${how}`,
    choices,
  });
  if (!choice || !isMounted() || ctx() !== c) return;
  try {
    if (choice === "new") {
      const created = await c.store.importWorkshop(offline);
      carryToast(`Imported ${offline.client || "workshop"} with ${plural(offline.entries.length, "note")}`);
      c.host.navigate(created.href);
    } else if (choice === "merge") {
      const r = await c.store.mergeBackup(offline);
      if (!isMounted() || ctx() !== c) return;
      ui.rerender();
      toast(`Merged ${plural(r.added, "note")} into ${ws().client || "this workshop"}`);
    }
  } catch (err) {
    if (isMounted() && ctx() === c) toast(failMessage(err));
  }
}
