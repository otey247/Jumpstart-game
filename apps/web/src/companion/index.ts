// Mounting the companion views for one workshop and one store. The router mounts it at /w/:wid/<view> and
// keeps it mounted while the person moves between views of the same workshop.

import { setTimeSource, toOfflineBackup } from "@gt/model";
import { GAME } from "@gt/content";
import { mountRecoveryNotice } from "../pages/shared/recovery.ts";
import type { CompanionStore, SyncStatus } from "../store/types.ts";
import { checkEditor } from "./dialogs.ts";
import { keepFocus } from "./basics.ts";
import { wireEvents } from "./events.ts";
import { rejectedMessage, showCarriedToast, toast } from "./feedback.ts";
import { buildCsv, buildMarkdown } from "./harvest-export.ts";
import { mountHeaderLive } from "./header-live.ts";
import { chooseLogTable, logStateFrom, renderInbox } from "./log.ts";
import { loadPrefs, type HarvestOpts, type ViewId } from "./prefs.ts";
import { refreshWorkshops, renderBanner, renderHeader, renderStatus, rerender, setView, shellHtml } from "./shell.ts";
import { spState, spTableId, stackSpotlight, stopTicker } from "./spotlight.ts";
import { SP_UI_BLANK, canWriteAny, ctx, isMounted, setCtx, tableById, type CompanionHost, type Ctx } from "./state.ts";

// Every view registers its renderer on import.
import "./setup.ts";
import "./board.ts";
import "./harvest.ts";

export type { CompanionHost } from "./state.ts";
export type { ViewId } from "./prefs.ts";
/** Forget this page's undo history. Undo survives moving between workshops; call this when someone signs out. */
export { clearUndo } from "./feedback.ts";

/** What tests and the dev page can call: the same functions the buttons use. */
export interface CompanionApi {
  /** A copy of the materialized workshop. */
  workshop(): unknown;
  exportMarkdown(opts?: Partial<HarvestOpts>): string;
  exportCsv(opts?: Partial<HarvestOpts>): string;
  /** The offline companion's backup format. */
  exportJson(): string;
  /** Put cards on top of the Spotlight deck, in order. Returns the keys now on top. */
  stackSpotlight(keys: string[]): string[];
  /**
   * The Spotlight on screen: the table it runs at, and its state. That is the table's stored state, or, before
   * the first draw writes one, the deck this device will start from.
   */
  spotlight(): { table: string; state: unknown } | null;
}

export interface CompanionHandle {
  readonly view: ViewId;
  setView(view: ViewId): void;
  /** Open the Log on one table (a control room tile's link). Unknown tables are ignored. */
  showLogTable(tableId: string): void;
  readonly api: CompanionApi;
  /** Stop listening, clear the timers, and empty the root. The store is not destroyed. */
  destroy(): void;
}

let mounted: CompanionHandle | null = null;

/** The companion on screen, if any. */
export const currentCompanion = (): CompanionHandle | null => mounted;

/** The view to open when the address does not name one. */
function defaultView(remembered: ViewId | null): ViewId {
  if (remembered) return remembered;
  return canWriteAny() ? "log" : "board";
}

export function mountCompanion(
  root: HTMLElement,
  store: CompanionStore,
  host: CompanionHost,
  view: ViewId | null,
): CompanionHandle {
  mounted?.destroy();
  setTimeSource(() => store.serverNow());
  const prefs = loadPrefs(store.workshopId, store.principal.id);
  const c: Ctx = {
    store,
    host,
    root,
    view: view ?? prefs.view ?? "log",
    prefs,
    log: logStateFrom(prefs.log, prefs.logTable),
    sp: { ...SP_UI_BLANK },
    useCaseTable: prefs.useCaseTable,
    spSettingsOpen: false,
    regHowOpen: false,
    spNotice: { stage: "", error: "" },
    workshops: null,
    editingId: null,
    drawerReturnFk: null,
    ticker: null,
    spSeen: { key: "", warned: "" },
    spCard: null,
    decks: new Map(),
    abort: new AbortController(),
    offs: [],
  };
  root.innerHTML = shellHtml();
  setCtx(c);
  wireEvents();

  let status: SyncStatus = store.status;
  c.offs.push(
    store.on("change", () => {
      if (!isMounted() || ctx() !== c) return;
      rerender();
      checkEditor();
    }),
    // The device stopped keeping changes, or keeps them again: the status line never says "saved on this device"
    // while it doesn't.
    store.on("storage", () => {
      if (isMounted() && ctx() === c) renderStatus();
    }),
    store.on("status", (next) => {
      if (!isMounted() || ctx() !== c) return;
      const prev = status;
      status = next;
      renderStatus();
      // The session ended (or came back): every place that writes locks or opens again.
      if ((prev === "session-ended") !== (next === "session-ended")) {
        rerender();
        checkEditor();
      }
    }),
    store.on("rejected", (rejected) => {
      if (isMounted() && ctx() === c) toast(rejectedMessage(rejected));
    }),
    store.on("live", () => {
      if (isMounted() && ctx() === c) renderBanner();
    }),
    store.on("suggestions", () => {
      if (isMounted() && ctx() === c && c.view === "log") keepFocus(renderInbox);
    }),
  );

  renderHeader();
  c.offs.push(mountHeaderLive());
  const main = root.querySelector<HTMLElement>("#main");
  if (main) c.offs.push(mountRecoveryNotice(main, store, { inset: true }));
  const bar = document.getElementById("topbar");
  if (bar) document.documentElement.style.setProperty("--bar-h", `${bar.offsetHeight}px`);
  const first = view ?? defaultView(prefs.view);
  const before = c.view;
  setView(first);
  // An address that names no view gets the one that opened (setView reports only a change).
  if (!view && before === first) host.viewChanged?.(first);
  void refreshWorkshops();
  showCarriedToast();

  const handle: CompanionHandle = {
    get view() {
      return c.view;
    },
    setView(v: ViewId) {
      if (isMounted() && ctx() === c && c.view !== v) setView(v, { focus: true });
    },
    showLogTable(tableId: string) {
      if (!isMounted() || ctx() !== c || !tableById(tableId)) return;
      if (c.log.table !== tableId) chooseLogTable(tableId);
      if (c.view !== "log") setView("log", { focus: true });
    },
    api: {
      workshop: () => JSON.parse(JSON.stringify(store.workshop)) as unknown,
      exportMarkdown: (opts) => buildMarkdown(store.workshop, { ...c.prefs.harvest, ...(opts ?? {}) }),
      exportCsv: (opts) => buildCsv(store.workshop, { ...c.prefs.harvest, ...(opts ?? {}) }),
      exportJson: () =>
        JSON.stringify(
          toOfflineBackup(store.workshop, { name: GAME.game.name, version: GAME.game.version }, store.serverNow()),
          null,
          2,
        ),
      stackSpotlight: (keys) => (isMounted() && ctx() === c ? stackSpotlight(keys) : []),
      spotlight: () =>
        isMounted() && ctx() === c
          ? { table: spTableId(), state: JSON.parse(JSON.stringify(spState())) as unknown }
          : null,
    },
    destroy() {
      if (!isMounted() || ctx() !== c) return;
      stopTicker();
      c.abort.abort();
      c.offs.splice(0).forEach((off) => off());
      store.showSpotlight(null);
      store.setPresenceView(null);
      for (const d of root.querySelectorAll("dialog")) if (d.open) d.close();
      root.innerHTML = "";
      setCtx(null);
      setTimeSource(null);
      if (mounted === handle) mounted = null;
    },
  };
  mounted = handle;
  return handle;
}
