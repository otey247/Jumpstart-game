// The names of the files a workshop downloads as: exports, backups, and changes this device couldn't save.

import { str, type Workshop } from "@gt/model";

export function slug(s: unknown): string {
  return (
    str(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "workshop"
  );
}

export const fileBase = (w: Pick<Workshop, "client" | "date">): string => `ground-truth-${slug(w.client)}-${w.date}`;
