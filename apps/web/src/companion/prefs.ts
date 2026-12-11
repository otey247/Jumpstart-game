// Per-device UI state: the open view, the Log form's selections, the tables this device works on, and the
// Board and Harvest options. Kept in localStorage under a key scoped to the workshop and the person, never in
// the workshop's documents. Everything read back is checked, and storage that fails is simply skipped.

import {
  isActionId,
  isEntryTypeId,
  isLensId,
  isOutcomeId,
  isSessionId,
  isTagId,
  type ActionId,
  type EntryTypeId,
  type LensId,
  type OutcomeId,
  type TagId,
} from "@gt/content";
import { ID_RE, isRecord } from "@gt/model";

export type ViewId = "setup" | "log" | "spotlight" | "board" | "harvest";
export const VIEWS: readonly ViewId[] = Object.freeze(["setup", "log", "spotlight", "board", "harvest"]);
export const isViewId = (v: unknown): v is ViewId => typeof v === "string" && (VIEWS as readonly string[]).includes(v);

export interface BoardOpts {
  session: "current" | "all";
  table: string;
  sort: "new" | "card";
  nameIt: boolean;
  q: string;
  checks: boolean;
}

export interface HarvestOpts {
  session: string;
  table: string;
  conf: boolean;
}

/** The Log form's selections (never the text being typed). */
export interface LogForm {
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
}

export interface Prefs {
  view: ViewId | null;
  logTable: string | null;
  spTable: string | null;
  useCaseTable: string | null;
  log: LogForm | null;
  board: BoardOpts;
  harvest: HarvestOpts;
}

export const BOARD_DEFAULTS: Readonly<BoardOpts> = Object.freeze({
  session: "current",
  table: "all",
  sort: "new",
  nameIt: false,
  q: "",
  checks: true,
});
export const HARVEST_DEFAULTS: Readonly<HarvestOpts> = Object.freeze({ session: "all", table: "all", conf: false });

const PREFIX = "gt:ui:v1";
const MAX_QUERY = 200;

/** The storage key for one workshop and one person, or null when either id is not a plain id. */
export function prefsKey(workshopId: string, principalId: string): string | null {
  return ID_RE.test(workshopId) && ID_RE.test(principalId) ? `${PREFIX}:${workshopId}:${principalId}` : null;
}

const idOrNull = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v) ? v : null);
const idOrAll = (v: unknown): string => (v === "all" ? "all" : (idOrNull(v) ?? "all"));

function readBoard(v: unknown): BoardOpts {
  const o = isRecord(v) ? v : {};
  return {
    session: o.session === "all" ? "all" : "current",
    table: idOrAll(o.table),
    sort: o.sort === "card" ? "card" : "new",
    nameIt: o.nameIt === true,
    q: typeof o.q === "string" ? o.q.slice(0, MAX_QUERY) : "",
    checks: o.checks !== false,
  };
}

function readHarvest(v: unknown): HarvestOpts {
  const o = isRecord(v) ? v : {};
  return {
    session: isSessionId(o.session) ? o.session : "all",
    table: idOrAll(o.table),
    conf: o.conf === true,
  };
}

function readLog(v: unknown): LogForm | null {
  if (!isRecord(v)) return null;
  return {
    table: idOrNull(v.table),
    lens: isLensId(v.lens) ? v.lens : null,
    card: typeof v.card === "string" && /^[A-Z]\d{1,2}$/.test(v.card) ? v.card : null,
    action: isActionId(v.action) ? v.action : null,
    type: isEntryTypeId(v.type) ? v.type : "answer",
    outcome: isOutcomeId(v.outcome) ? v.outcome : "answered",
    tag: isTagId(v.tag) ? v.tag : null,
    conf: v.conf === true,
    link: idOrNull(v.link) ?? "",
    zoneLens: isLensId(v.zoneLens) ? v.zoneLens : null,
  };
}

export function blankPrefs(): Prefs {
  return {
    view: null,
    logTable: null,
    spTable: null,
    useCaseTable: null,
    log: null,
    board: { ...BOARD_DEFAULTS },
    harvest: { ...HARVEST_DEFAULTS },
  };
}

/** Normalize stored prefs: anything unexpected falls back to the default. */
export function readPrefs(raw: unknown): Prefs {
  const o = isRecord(raw) ? raw : {};
  return {
    view: isViewId(o.view) ? o.view : null,
    logTable: idOrNull(o.logTable),
    spTable: idOrNull(o.spTable),
    useCaseTable: idOrNull(o.useCaseTable),
    log: readLog(o.log),
    board: readBoard(o.board),
    harvest: readHarvest(o.harvest),
  };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadPrefs(workshopId: string, principalId: string): Prefs {
  const key = prefsKey(workshopId, principalId);
  const s = storage();
  if (!key || !s) return blankPrefs();
  try {
    const raw = s.getItem(key);
    return raw ? readPrefs(JSON.parse(raw)) : blankPrefs();
  } catch {
    return blankPrefs();
  }
}

export function savePrefs(workshopId: string, principalId: string, prefs: Prefs): void {
  const key = prefsKey(workshopId, principalId);
  const s = storage();
  if (!key || !s) return;
  try {
    s.setItem(key, JSON.stringify(prefs));
  } catch {
    // Storage full or blocked: the preferences just don't outlive this page.
  }
}
