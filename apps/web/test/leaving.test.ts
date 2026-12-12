// @vitest-environment happy-dom
// The question asked before leaving removes what only this device has: worded for what the person is doing (signing
// out, leaving the workshop, joining with a code), with one button per file, and no warning left once every file was
// downloaded on this page.

import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeWorkshop, toOfflineBackup } from "@gt/model";
import { LEAVING_NEXT, askBeforeLeaving, type LeavingFile, type LeavingHow } from "../src/app/leaving.ts";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const HOSTILE = `<img src=x onerror="window.pwned=1">`;

function file(name: string, over: Partial<LeavingFile> = {}): LeavingFile & { saved: number } {
  const f = {
    kind: "copy" as const,
    name,
    workshop: "Northwind",
    backup: toOfflineBackup(normalizeWorkshop({ id: "ws_a", client: "Northwind" })),
    again: false,
    saved: 0,
    save() {
      f.saved += 1;
    },
    ...over,
  };
  return f;
}

const dialog = (): HTMLElement => document.querySelector<HTMLElement>("dialog.modal")!;
const paras = (): string[] => [...dialog().querySelectorAll("p:not(.leave-said)")].map((p) => p.textContent ?? "");
const buttons = (): string[] => [...dialog().querySelectorAll("button")].map((b) => b.textContent ?? "");
const press = (sel: string): void => dialog().querySelector<HTMLElement>(sel)!.click();

describe("the question before leaving", () => {
  it("is worded for what the person is doing", async () => {
    const cases: Array<[LeavingHow, boolean, string, string, string, string]> = [
      ["sign-out", false, "Some changes haven't synced", "Signing out", "Sign out anyway", "Sign out"],
      ["leave", true, "Leave the workshop?", "Leaving", "Leave anyway", "Leave"],
      ["join", false, "Some changes haven't synced", "Joining", "Join anyway", "Join"],
    ];
    for (const [how, guest, title, doing, anyway, go] of cases) {
      const f = file("northwind-not-saved-1.json");
      const asked = askBeforeLeaving(how, guest, { files: [f], unreadable: 0 });
      expect(dialog().querySelector("h2")?.textContent, how).toBe(title);
      expect(paras(), how).toEqual([
        `This device has changes that haven't synced yet. ${doing} removes them from this device.`,
        guest ? LEAVING_NEXT.guest : LEAVING_NEXT.staff,
      ]);
      expect(buttons(), how).toEqual(["Download", "Cancel", anyway]);
      // A guest reads nothing about signing out.
      if (guest) expect(dialog().textContent).not.toMatch(/sign(ing)? out/i);
      press('[data-file="0"]');
      expect(f.saved).toBe(1);
      expect(buttons(), how).toEqual(["Download again", "Cancel", go]);
      press('[data-act="go"]');
      await expect(asked).resolves.toBe(true);
      expect(document.querySelector("dialog.modal")).toBeNull();
    }
  });

  it("tells a guest to give the file to the facilitator, as the notice does", () => {
    expect(LEAVING_NEXT.guest).toBe(
      "Download them and give the file to the facilitator, who can add new notes back to the workshop. Changes to existing notes, players, use cases, and workshop details have to be made again by hand.",
    );
    expect(LEAVING_NEXT.staff).toBe(
      "Download them first. A facilitator can add new notes back with Import a backup and Merge into this workshop. Changes to existing notes, players, use cases, and workshop details have to be made again by hand.",
    );
  });

  it("gives each file a button of its own, and stops warning only when every file was downloaded", async () => {
    const copy = file("northwind-not-saved-1.json");
    const backup = file("contoso-backup.json", { kind: "backup", workshop: "Contoso" });
    const asked = askBeforeLeaving("sign-out", false, { files: [copy, backup], unreadable: 0 });
    expect([...dialog().querySelectorAll(".leave-label")].map((el) => el.textContent)).toEqual([
      "Changes not saved to Northwind",
      "Backup of Contoso",
    ]);
    expect([...dialog().querySelectorAll(".leave-name")].map((el) => el.textContent)).toEqual([
      "northwind-not-saved-1.json",
      "contoso-backup.json",
    ]);
    const go = dialog().querySelector<HTMLElement>('[data-act="go"]')!;
    expect(document.activeElement).toBe(dialog().querySelector('[data-file="0"]'));

    press('[data-file="0"]');
    // One click, one file.
    expect([copy.saved, backup.saved]).toEqual([1, 0]);
    expect(dialog().querySelector(".leave-said")?.textContent).toBe(
      "Check your downloads for northwind-not-saved-1.json.",
    );
    expect(go.textContent).toBe("Sign out anyway");
    expect(go.className).toBe("btn btn-dark");

    press('[data-file="1"]');
    expect([copy.saved, backup.saved]).toEqual([1, 1]);
    expect(dialog().querySelector(".leave-said")?.textContent).toBe("Check your downloads for contoso-backup.json.");
    expect(go.textContent).toBe("Sign out");
    expect(go.className).toBe("btn btn-primary");
    expect(buttons()).toEqual(["Download again", "Download again", "Cancel", "Sign out"]);
    expect(dialog().querySelector('[data-file="1"]')?.getAttribute("aria-label")).toBe(
      "Download again: Backup of Contoso",
    );

    press('[data-act="cancel"]');
    await expect(asked).resolves.toBe(false);
  });

  it("doesn't warn about files downloaded on this page already, and offers them once more", async () => {
    const f = file("northwind-not-saved-1.json", { again: true });
    const asked = askBeforeLeaving("leave", true, { files: [f], unreadable: 0 });
    expect(dialog().querySelector("h2")?.textContent).toBe("Leave the workshop?");
    expect(paras()).toEqual([
      "You downloaded the changes this device couldn't save. Leaving removes them from this device, so check that you have the file first.",
    ]);
    expect(buttons()).toEqual(["Download again", "Cancel", "Leave"]);
    expect(dialog().querySelector('[data-act="go"]')?.className).toBe("btn btn-primary");
    expect(document.activeElement).toBe(dialog().querySelector('[data-act="go"]'));
    press('[data-file="0"]');
    expect(f.saved).toBe(1);
    press('[data-act="go"]');
    await expect(asked).resolves.toBe(true);
  });

  it("says so when changes can't go into a file, and keeps warning", async () => {
    const f = file("northwind-not-saved-1.json");
    const some = askBeforeLeaving("sign-out", false, { files: [f], unreadable: 1 });
    expect(paras()[2]).toBe(
      "Some of the changes can't be downloaded. Cancel to keep them on this device until they sync.",
    );
    press('[data-file="0"]');
    expect(buttons()).toEqual(["Download again", "Cancel", "Sign out anyway"]);
    press('[data-act="cancel"]');
    await expect(some).resolves.toBe(false);

    const none = askBeforeLeaving("sign-out", false, { files: [], unreadable: 2 });
    expect(paras()).toEqual([
      "This device has changes that haven't synced yet. Signing out removes them from this device.",
      "They can't be downloaded. Cancel to keep them on this device until they sync.",
    ]);
    expect(buttons()).toEqual(["Cancel", "Sign out anyway"]);
    expect(document.activeElement).toBe(dialog().querySelector('[data-act="cancel"]'));
    press('[data-act="cancel"]');
    await expect(none).resolves.toBe(false);
  });

  it("shows a workshop's name and a file's name as text, never as markup", async () => {
    const f = file(`${HOSTILE}.json`, { workshop: HOSTILE });
    const asked = askBeforeLeaving("sign-out", false, { files: [f], unreadable: 0 });
    expect(dialog().querySelector("img")).toBeNull();
    expect(dialog().querySelector(".leave-label")?.textContent).toBe(`Changes not saved to ${HOSTILE}`);
    expect(dialog().querySelector(".leave-name")?.textContent).toBe(`${HOSTILE}.json`);
    expect(dialog().querySelector('[data-file="0"]')?.getAttribute("aria-label")).toBe(
      `Download: Changes not saved to ${HOSTILE}`,
    );
    press('[data-file="0"]');
    expect(dialog().querySelector("img")).toBeNull();
    expect(dialog().querySelector(".leave-said")?.textContent).toBe(`Check your downloads for ${HOSTILE}.json.`);
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    press('[data-act="cancel"]');
    await expect(asked).resolves.toBe(false);
  });

  it("stays when the dialog is dismissed, and gives focus back to what opened it", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const asked = askBeforeLeaving("sign-out", false, { files: [file("a.json")], unreadable: 0 });
    dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    await expect(asked).resolves.toBe(false);
    expect(document.querySelector("dialog.modal")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
