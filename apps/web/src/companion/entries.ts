// Notes: zones, labels, links, and the add, delete, and star operations with their undo, as in the companion.

import { ACTION, LENS_TYPES, OUTCOME, TAG, TYPE, str } from "@gt/content";
import { newId, normalizeEntry, nowIso, type Entry } from "@gt/model";
import { bdi, esc, zoneName } from "./dom.ts";
import { announce, pushUndo, undoToast } from "./feedback.ts";
import { commit, entryById, tableName, ui, ws } from "./state.ts";

export type ZoneKey = string;

export function zoneOf(e: Entry): ZoneKey {
  if (e.type === "find-out") return "findOut";
  if (e.type === "parked") return "parkingLot";
  if (e.type === "ground-truth") return "groundTruths";
  return e.lens || "findOut";
}

export const isLensNote = (e: Entry): boolean => LENS_TYPES.has(e.type) && !!e.lens;

export function entryCode(e: Entry): string {
  if (e.card) return e.card;
  if (e.action) return ACTION[e.action]?.name ?? "";
  return "";
}

export const typeName = (type: string): string => TYPE[type]?.label ?? "";

export function typeLabel(e: Entry): string {
  const parts: string[] = [];
  if (e.type !== "answer") parts.push(typeName(e.type));
  if (e.action === "build-on-it") parts.push(ACTION["build-on-it"]?.name ?? "");
  return parts.join(" · ");
}

/** Log a new note at the current session, with an undo that removes it again. */
export function addEntry(fields: Partial<Entry>): Entry {
  const w = ws();
  const e = normalizeEntry({ id: newId("e"), at: nowIso(), session: w.session, ...fields })!;
  w.entries.push(e);
  const code = entryCode(e);
  const tl = typeName(e.type);
  pushUndo(!code ? tl : code === tl ? code : `${code} ${tl.toLowerCase()}`, () => removeById(e.id));
  commit();
  return e;
}

export function removeById(id: string): Entry | null {
  const list = ws().entries;
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const [e] = list.splice(i, 1);
  return e ?? null;
}

export function deleteEntry(id: string): void {
  const w = ws();
  const i = w.entries.findIndex((e) => e.id === id);
  if (i < 0) return;
  const [e] = w.entries.splice(i, 1);
  if (!e) return;
  const restore = (): void => {
    if (!entryById(e.id)) ws().entries.splice(Math.min(i, ws().entries.length), 0, { ...e });
  };
  pushUndo(`delete ${entryCode(e) || typeName(e.type)}`, restore);
  commit();
  ui.rerender();
  undoToast(`Deleted ${entryCode(e) || typeName(e.type).toLowerCase()} note`);
}

export function toggleStar(id: string): void {
  const e = entryById(id);
  if (!e) return;
  e.starred = !e.starred;
  commit();
  ui.rerender();
  announce(e.starred ? "Starred" : "Star removed");
}

/** Notes a cause or Their side note can respond to: lens-zone notes, newest first. */
export function linkCandidates(tableId: string | null, session: string | null): Entry[] {
  return ws()
    .entries.filter(
      (e) =>
        isLensNote(e) &&
        e.outcome === "answered" &&
        (!tableId || e.table === tableId) &&
        (!session || e.session === session),
    )
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** The companion's shortening: whitespace collapsed, cut by UTF-16 length with an ellipsis. */
export function shortText(s: unknown, n = 64): string {
  const t = str(s).replace(/\s+/g, " ");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

export const linkLabel = (e: Entry): string => `${entryCode(e) || zoneName(zoneOf(e))}: ${shortText(e.text, 70)}`;

export function answersIn(entries: readonly Entry[], lensId: string): number {
  return entries.filter((e) => e.lens === lensId && e.type === "answer" && e.outcome === "answered").length;
}

/** The small print under a note, escaped. */
export function metaBits(e: Entry, { table = false } = {}): string[] {
  const bits: string[] = [];
  if (e.who) bits.push(bdi(e.who));
  if (table) bits.push(bdi(tableName(e.table)));
  if (e.tag) bits.push(esc(TAG[e.tag]?.label ?? ""));
  if (e.outcome !== "answered") bits.push(esc(OUTCOME[e.outcome]?.label ?? ""));
  if (e.type === "find-out" && e.askWho) bits.push(`Who would know: ${bdi(e.askWho)}`);
  if (e.type === "ground-truth" && e.how) bits.push(`How we know: ${bdi(e.how)}`);
  if (e.confidential) bits.push("Confidential");
  return bits;
}
