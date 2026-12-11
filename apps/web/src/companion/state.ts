// The mounted companion: its store, its host (the router), and the in-memory state of each view. One
// companion is mounted at a time; every module reads it through ctx().

import type { ActionId, EntryTypeId, LensId, OutcomeId, TagId } from "@gt/content";
import { canWrite, canWriteTable, docAccess, type Entry, type Spotlight, type Table, type Workshop } from "@gt/model";
import type { CompanionStore, WorkshopSummary } from "../store/types.ts";
import { savePrefs, type Prefs, type ViewId } from "./prefs.ts";

export type { ViewId } from "./prefs.ts";

/** What the companion needs from the app around it. */
export interface CompanionHost {
  /** Go to another address in the app. */
  navigate(href: string): void;
  /** The address of one view of a workshop. */
  href(workshopId: string, view: ViewId): string;
  /** The view changed inside the companion: the host updates the address without remounting. */
  viewChanged?(view: ViewId): void;
}

export interface LogState {
  table: string | null;
  lens: LensId | null;
  card: string | null;
  action: ActionId | null;
  type: EntryTypeId;
  outcome: OutcomeId;
  tag: TagId | null;
  conf: boolean;
  link: string;
  zoneLens: LensId | null;
  query: string;
  active: number;
  error: string;
}

export interface SpUi {
  text: string;
  askWho: string;
  link: string;
  lens: LensId | null;
  tag: TagId | null;
  conf: boolean;
  error: string;
}

export const SP_UI_BLANK: Readonly<SpUi> = Object.freeze({
  text: "",
  askWho: "",
  link: "",
  lens: null,
  tag: null,
  conf: false,
  error: "",
});

export interface Ctx {
  store: CompanionStore;
  host: CompanionHost;
  root: HTMLElement;
  view: ViewId;
  prefs: Prefs;
  log: LogState;
  sp: SpUi;
  /** The table whose use case Setup shows. */
  useCaseTable: string | null;
  /** Whether Spotlight settings are open (kept across re-renders). */
  spSettingsOpen: boolean;
  /** Whether the Find out register's note on the three groups is open (kept across re-renders). */
  regHowOpen: boolean;
  /** The Spotlight messages on screen, so each is read out once when it appears, not on every re-render. */
  spNotice: { stage: string; error: string };
  /** The workshops the switcher lists, once loaded. */
  workshops: WorkshopSummary[] | null;
  editingId: string | null;
  drawerReturnFk: string | null;
  ticker: ReturnType<typeof setInterval> | null;
  /** Spotlight phase announcements and the ten-second warning, tracked on this device. */
  spSeen: { key: string; warned: string };
  /** The card on the Spotlight stage when the capture form was last filled in (its draft belongs to it). */
  spCard: string | null;
  /**
   * An undrawn deck per table, used until the first transition is written: a table with no Spotlight yet, or
   * one shuffled for another session.
   */
  decks: Map<string, Spotlight>;
  /** Removes every listener the companion added. */
  abort: AbortController;
  offs: Array<() => void>;
}

let current: Ctx | null = null;

export function ctx(): Ctx {
  if (!current) throw new Error("The companion is not mounted");
  return current;
}
export const isMounted = (): boolean => current !== null;
export function setCtx(c: Ctx | null): void {
  current = c;
}

/** View renderers, registered by each view module. */
export const RENDER: Partial<Record<ViewId, () => void>> = {};

/** Shell functions, set by shell.ts, so other modules can call them without importing it. */
export const ui = {
  rerender: (): void => undefined,
  renderHeader: (): void => undefined,
  setView: (_v: ViewId, _opts?: { focus?: boolean }): void => undefined,
};

export const ws = (): Workshop => ctx().store.workshop;
export const tableById = (id: string | null | undefined): Table | null =>
  (id && ws().tables.find((t) => t.id === id)) || null;
export const tableName = (id: string): string => (tableById(id) ?? { name: "Removed table" }).name;
export const entryById = (id: string | null | undefined): Entry | null =>
  (id && ws().entries.find((e) => e.id === id)) || null;

/** Commit the edits just made to the workshop. */
export function commit(): void {
  ctx().store.touch();
}

export function persistPrefs(): void {
  const c = ctx();
  savePrefs(c.store.workshopId, c.store.principal.id, c.prefs);
}

// ---------------------------------------------------------------- what this person can change

export const isFacilitator = (): boolean => {
  const g = ctx().store.grant;
  return g.role === "facilitator" && !g.archived;
};

/** Client, date, session deck, and the Challenge card. */
export const canEditMeta = (): boolean => {
  const s = ctx().store;
  return canWrite(docAccess(s.grant, { kind: "meta", workshopId: s.workshopId }));
};

/** Notes, players, the use case, and Spotlight for a table. Not while the table is still being added. */
export function canWriteTableId(tableId: string | null | undefined): boolean {
  if (!tableId) return false;
  const s = ctx().store;
  return canWriteTable(s.grant, tableId) && s.pendingTable(tableId) !== "adding" && !!tableById(tableId);
}

export const writableTables = (): Table[] => ws().tables.filter((t) => canWriteTableId(t.id));
export const canWriteEntry = (e: Entry): boolean => canWriteTableId(e.table);
export const canWriteAny = (): boolean => ws().tables.some((t) => canWriteTableId(t.id));

/** Whether this person can read a table's confidential notes and suggestions. */
export function canReadPrivate(tableId: string): boolean {
  const s = ctx().store;
  return docAccess(s.grant, { kind: "private", workshopId: s.workshopId, tableId }) !== "none";
}
