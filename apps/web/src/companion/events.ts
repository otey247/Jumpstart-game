// Event delegation, as in the companion: one ACTS table for every data-act button, delegated input, change,
// focus, submit, and toggle listeners, and the keyboard shortcuts. Every listener is tied to the mount's
// AbortController, so unmounting removes them all.

import { BACKUP_MAX_BYTES, BACKUP_MESSAGES } from "@gt/model";
import { OUTCOMES, TAGS, isEntryTypeId, isLensId, isOutcomeId, isTagId, str } from "@gt/content";
import { $, $$, byFocusKey, byId, fieldValue, keepFocus } from "./basics.ts";
import { renderBoard, setBoardOpt } from "./board.ts";
import {
  anyDialogOpen,
  closeDrawer,
  closeHelp,
  deleteFromDrawer,
  openEditor,
  openHelp,
  restoreDrawerFocus,
  saveEditor,
} from "./dialogs.ts";
import { toggleStar } from "./entries.ts";
import { announce, toast, undoLast } from "./feedback.ts";
import {
  copyText,
  downloadBackup,
  downloadCsv,
  downloadMarkdown,
  markdown,
  onRegisterInput,
  printHarvest,
  renderHarvest,
  setHarvestOpt,
} from "./harvest.ts";
import { handleImportText, startImport, tooLargeHere } from "./importer.ts";
import { dismissSuggestion, logSuggestion } from "./inbox.ts";
import {
  chooseLogTable,
  comboSuggestions,
  logReset,
  pickFromCombo,
  rememberLog,
  renderCombo,
  renderComposeCard,
  renderLogDynamic,
  saveLog,
  selectCard,
  selectType,
  syncCompose,
  toggleAction,
} from "./log.ts";
import { isViewId, type ViewId } from "./prefs.ts";
import {
  addTable,
  chooseSession,
  chooseUseCaseTable,
  deleteWorkshop,
  duplicateWorkshop,
  moveTable,
  newWorkshop,
  onSetupChange,
  onSetupInput,
  removeTable,
  renderChallengePreview,
  switchWorkshop,
} from "./setup.ts";
import { closeWsMenu, openWsMenu, setView } from "./shell.ts";
import {
  renderSpotlight,
  spAdjust,
  spChooseTable,
  spDraw,
  spEditPlayers,
  spNextGame,
  spPause,
  spResolve,
  spReturnCard,
  spSetPlayers,
  spSetting,
  spShuffle,
  spSkip,
} from "./spotlight.ts";
import { ctx, entryById, canWriteEntry, isMounted } from "./state.ts";

const mod = (n: number, m: number): number => ((n % m) + m) % m;
const idOf = (el: HTMLElement): string => el.dataset.id ?? "";

type Act = (el: HTMLElement, ev: Event) => void;

export const ACTS: Readonly<Record<string, Act>> = Object.freeze({
  view: (el) => {
    const v = el.dataset.view;
    if (isViewId(v)) setView(v, { focus: true });
  },
  "ws-menu": () => ($("#ws-menu")?.hidden ? openWsMenu() : closeWsMenu(true)),
  "switch-ws": (el) => {
    closeWsMenu();
    switchWorkshop(idOf(el));
  },
  "new-ws": () => {
    closeWsMenu();
    void newWorkshop();
  },
  "manage-ws": () => {
    closeWsMenu();
    setView("setup", { focus: true });
  },
  "dup-ws": () => void duplicateWorkshop(),
  "del-ws": () => void deleteWorkshop(),
  import: startImport,
  help: openHelp,
  "close-help": closeHelp,
  session: (el) => chooseSession(idOf(el)),
  "uc-table": (el) => chooseUseCaseTable(idOf(el)),
  "add-table": addTable,
  "remove-table": (el) => void removeTable(idOf(el)),
  "move-table": (el) => moveTable(idOf(el), Number(el.dataset.dir) < 0 ? -1 : 1),
  "log-table": (el) => chooseLogTable(idOf(el)),
  "pick-lens": (el) => {
    const id = idOf(el);
    if (!isLensId(id)) return;
    ctx().log.lens = id;
    renderLogDynamic();
  },
  "pick-card": (el) => {
    selectCard(idOf(el));
    byId("f-text")?.focus();
  },
  "pick-action": (el) => toggleAction(idOf(el)),
  "clear-card": () => {
    logReset(false);
    renderLogDynamic();
    byId("card-q")?.focus();
  },
  type: (el) => {
    const id = idOf(el);
    if (isEntryTypeId(id)) selectType(id);
  },
  zone: (el) => {
    const id = idOf(el);
    ctx().log.zoneLens = isLensId(id) ? id : null;
    syncCompose();
    rememberLog();
  },
  outcome: (el) => {
    const id = idOf(el);
    if (!isOutcomeId(id)) return;
    ctx().log.outcome = id;
    keepFocus(syncCompose);
    rememberLog();
  },
  tag: (el) => {
    const id = idOf(el);
    ctx().log.tag = isTagId(id) ? id : null;
    keepFocus(syncCompose);
    rememberLog();
  },
  undo: undoLast,
  star: (el) => {
    const e = entryById(idOf(el));
    if (e && canWriteEntry(e)) toggleStar(e.id);
  },
  edit: (el) => openEditor(idOf(el)),
  "close-drawer": closeDrawer,
  "delete-entry": (el) => deleteFromDrawer(idOf(el)),
  "sg-log": (el) => logSuggestion(el.dataset.table ?? "", idOf(el)),
  "sg-dismiss": (el) => dismissSuggestion(el.dataset.table ?? "", idOf(el)),
  "sp-draw": spDraw,
  "sp-pause": spPause,
  "sp-skip": spSkip,
  "sp-plus": () => spAdjust(5),
  "sp-minus": () => spAdjust(-5),
  "sp-outcome": (el) => {
    const id = idOf(el);
    if (isOutcomeId(id)) spResolve(id);
  },
  "sp-lens": (el) => {
    const id = idOf(el);
    ctx().sp.lens = isLensId(id) ? id : null;
    keepFocus(renderSpotlight);
  },
  "sp-tag": (el) => {
    const id = idOf(el);
    ctx().sp.tag = isTagId(id) ? id : null;
    keepFocus(renderSpotlight);
  },
  "sp-table": (el) => spChooseTable(idOf(el)),
  "sp-shuffle": () => void spShuffle(),
  "sp-next-game": () => void spNextGame(),
  "sp-return": spReturnCard,
  "sp-set-players": () => spSetPlayers(fieldValue("sp-players")),
  "dl-md": downloadMarkdown,
  "copy-md": () => void copyText(markdown()),
  "dl-csv": downloadCsv,
  "dl-json": downloadBackup,
  print: printHarvest,
});

const isTyping = (el: Element | null): boolean =>
  !!el && ((el as HTMLElement).isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** Read a chosen backup file. Files larger than any import reads (BACKUP_MAX_BYTES) are refused before they are read. */
function onFileChosen(input: HTMLInputElement): void {
  const f = input.files?.[0];
  if (!f) return;
  if (f.size > BACKUP_MAX_BYTES) {
    toast(tooLargeHere());
    return;
  }
  f.text().then(handleImportText, () => toast(BACKUP_MESSAGES.notJson));
}

/** Wire every listener for the mounted companion. */
export function wireEvents(): void {
  const c = ctx();
  const root = c.root;
  const opts = { signal: c.abort.signal };
  const capture = { signal: c.abort.signal, capture: true };

  root.addEventListener(
    "click",
    (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      const menu = $("#ws-menu", root);
      if (menu && !menu.hidden && !target.closest(".ws-switch")) closeWsMenu();
      const opt = target.closest<HTMLElement>(".opt[data-pick]");
      if (opt) {
        const list = byId("card-list");
        const i = list ? $$(".opt", list).indexOf(opt) : -1;
        if (i >= 0) {
          ctx().log.active = i;
          pickFromCombo(i);
        }
        return;
      }
      const el = target.closest<HTMLElement>("[data-act]");
      if (!el || (el as HTMLButtonElement).disabled) return;
      const fn = ACTS[el.dataset.act ?? ""];
      if (fn) {
        ev.preventDefault();
        fn(el, ev);
      }
    },
    opts,
  );

  root.addEventListener(
    "mousedown",
    (ev) => {
      if (ev.target instanceof Element && ev.target.closest(".opt[data-pick]")) ev.preventDefault();
    },
    opts,
  );

  root.addEventListener(
    "input",
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement))
        return;
      const l = ctx().log;
      if (el.id === "card-q") {
        l.query = el.value;
        l.active = 0;
        l.error = "";
        renderCombo();
        if (byId("f-error")?.textContent) syncCompose();
        return;
      }
      if (el.id === "sp-text") {
        ctx().sp.text = el.value;
        return;
      }
      if (el.id === "sp-ask") {
        ctx().sp.askWho = el.value;
        return;
      }
      const bind = el.dataset.bind;
      if (!bind) return;
      if (el instanceof HTMLInputElement && onSetupInput(el)) return;
      if (bind === "board-q") {
        setBoardOpt("q", el.value.slice(0, 200));
        keepFocus(renderBoard);
        return;
      }
      if (bind.startsWith("reg-")) {
        if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) onRegisterInput(el);
        return;
      }
      if (bind === "sp-players") {
        spEditPlayers(el.value);
        return;
      }
      if (bind === "sp-read" || bind === "sp-ans") spSetting(bind === "sp-read" ? "read" : "answer", el.value);
    },
    opts,
  );

  root.addEventListener(
    "change",
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement))
        return;
      const c2 = ctx();
      if (el.id === "import-file" && el instanceof HTMLInputElement) {
        onFileChosen(el);
        return;
      }
      if (el.id === "f-conf" && el instanceof HTMLInputElement) {
        c2.log.conf = el.checked;
        rememberLog();
        return;
      }
      if (el.id === "f-link") {
        c2.log.link = el.value;
        keepFocus(syncCompose);
        rememberLog();
        return;
      }
      if (el.id === "sp-link") {
        c2.sp.link = el.value;
        keepFocus(renderSpotlight);
        return;
      }
      if (el.id === "sp-conf" && el instanceof HTMLInputElement) {
        c2.sp.conf = el.checked;
        return;
      }
      const bind = el.dataset.bind;
      if (!bind) return;
      const checked = el instanceof HTMLInputElement && el.checked;
      if (bind === "board-session") setBoardOpt("session", el.value === "all" ? "all" : "current");
      else if (bind === "board-table") setBoardOpt("table", el.value);
      else if (bind === "board-sort") setBoardOpt("sort", el.value === "card" ? "card" : "new");
      else if (bind === "board-nameit") setBoardOpt("nameIt", checked);
      else if (bind === "hv-session") setHarvestOpt("session", el.value);
      else if (bind === "hv-table") setHarvestOpt("table", el.value);
      else if (bind === "hv-conf") setHarvestOpt("conf", checked);
      else if (bind === "reg-group" && el instanceof HTMLSelectElement) {
        onRegisterInput(el);
        return;
      } else {
        if (el instanceof HTMLInputElement) onSetupChange(el);
        return;
      }
      if (bind.startsWith("board-")) keepFocus(renderBoard);
      else keepFocus(renderHarvest);
    },
    opts,
  );

  root.addEventListener(
    "focusin",
    (ev) => {
      if (ev.target instanceof HTMLElement && ev.target.id === "card-q") renderCombo();
    },
    opts,
  );
  root.addEventListener(
    "focusout",
    (ev) => {
      if (!(ev.target instanceof HTMLElement) || ev.target.id !== "card-q") return;
      setTimeout(() => {
        if (!isMounted() || document.activeElement === byId("card-q")) return;
        const list = byId("card-list");
        if (list) list.hidden = true;
        byId("card-q")?.setAttribute("aria-expanded", "false");
      }, 120);
    },
    opts,
  );

  root.addEventListener(
    "submit",
    (ev) => {
      const id = ev.target instanceof HTMLElement ? ev.target.id : "";
      if (id === "compose-form") {
        ev.preventDefault();
        saveLog();
      } else if (id === "edit-form") {
        ev.preventDefault();
        saveEditor();
      }
    },
    opts,
  );

  root.addEventListener(
    "toggle",
    (ev) => {
      const el = ev.target;
      if (!(el instanceof HTMLDetailsElement)) return;
      if (el.id === "board-checks") setBoardOpt("checks", el.open);
      else if (el.id === "sp-settings") ctx().spSettingsOpen = el.open;
      else if (el.id === "reg-how") ctx().regHowOpen = el.open;
    },
    capture,
  );

  const drawer = byId<HTMLDialogElement>("drawer");
  drawer?.addEventListener("close", () => setTimeout(() => isMounted() && restoreDrawerFocus(), 0), opts);
  drawer?.addEventListener(
    "click",
    (ev) => {
      if (ev.target === drawer) closeDrawer();
    },
    opts,
  );
  const help = byId<HTMLDialogElement>("help");
  help?.addEventListener(
    "click",
    (ev) => {
      if (ev.target === help) closeHelp();
    },
    opts,
  );

  document.addEventListener("keydown", onKeydown, opts);

  let resizeT: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener(
    "resize",
    () => {
      if (resizeT) clearTimeout(resizeT);
      resizeT = setTimeout(() => {
        if (!isMounted()) return;
        const bar = byId("topbar");
        if (bar) document.documentElement.style.setProperty("--bar-h", `${bar.offsetHeight}px`);
        const v = ctx().view;
        if (v === "spotlight") keepFocus(renderSpotlight);
        if (v === "log") renderComposeCard();
        if (v === "setup") {
          renderChallengePreview("front");
          renderChallengePreview("back");
        }
      }, 120);
    },
    opts,
  );
}

let chord = 0;
const CHORD_VIEWS: Readonly<Record<string, ViewId>> = Object.freeze({
  s: "setup",
  l: "log",
  p: "spotlight",
  b: "board",
  h: "harvest",
});

function onKeydown(ev: KeyboardEvent): void {
  if (!isMounted()) return;
  const c = ctx();
  const t = ev.target instanceof HTMLElement ? ev.target : null;
  if (t && !c.root.contains(t) && t !== document.body && t !== document.documentElement) return;
  const typing = isTyping(t);
  // Radio groups: arrow keys move the selection.
  if (
    t &&
    t.getAttribute("role") === "radio" &&
    ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)
  ) {
    const group = t.closest("[role='radiogroup']");
    if (!group) return;
    const radios = $$<HTMLElement>("[role='radio']", group);
    let i = radios.indexOf(t);
    if (ev.key === "Home") i = 0;
    else if (ev.key === "End") i = radios.length - 1;
    else i = mod(i + (ev.key === "ArrowLeft" || ev.key === "ArrowUp" ? -1 : 1), radios.length);
    ev.preventDefault();
    const next = radios[i];
    if (!next) return;
    const fk = next.dataset.fk;
    next.click();
    const again = fk ? byFocusKey(fk) : next;
    (again && document.contains(again) ? again : next).focus();
    return;
  }
  // The workshop menu.
  const menu = $("#ws-menu", c.root);
  if (menu && !menu.hidden) {
    const items = $$<HTMLElement>(".menu-item", menu);
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeWsMenu(true);
      return;
    }
    if (ev.key === "ArrowDown" && items.length) {
      ev.preventDefault();
      items[mod(i + 1, items.length)]!.focus();
      return;
    }
    if (ev.key === "ArrowUp" && items.length) {
      ev.preventDefault();
      items[mod(i - 1, items.length)]!.focus();
      return;
    }
    if (ev.key === "Tab") closeWsMenu();
  }
  if (anyDialogOpen()) return;
  const l = c.log;
  // The card combobox.
  if (t && t.id === "card-q") {
    const sug = comboSuggestions(l.query);
    if (ev.key === "ArrowDown" && sug.length) {
      ev.preventDefault();
      l.active = mod(l.active + 1, sug.length);
      renderCombo();
      return;
    }
    if (ev.key === "ArrowUp" && sug.length) {
      ev.preventDefault();
      l.active = mod(l.active - 1, sug.length);
      renderCombo();
      return;
    }
    if (ev.key === "Enter") {
      ev.preventDefault();
      pickFromCombo(l.active);
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      const q = t as HTMLInputElement;
      if (q.value) {
        q.value = "";
        l.query = "";
        renderCombo();
      } else if (l.card || l.action) {
        logReset(false);
        renderLogDynamic();
      }
      return;
    }
  }
  // Log form accelerators.
  if (c.view === "log" && t && t.closest("#compose-form")) {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      const outcomeAt: Record<string, number> = { Digit1: 0, Digit2: 1, Digit3: 2 };
      const tagAt: Record<string, number> = { KeyM: 0, KeyG: 1 };
      if (ev.code in outcomeAt || ev.code in tagAt || ev.code === "KeyC") {
        ev.preventDefault();
        if (ev.code in outcomeAt) {
          const o = OUTCOMES[outcomeAt[ev.code]!];
          if (o && l.type !== "find-out" && isOutcomeId(o.id)) {
            l.outcome = o.id;
            announce(o.label);
          }
        } else if (ev.code in tagAt) {
          const tg = TAGS[tagAt[ev.code]!];
          if (tg && isTagId(tg.id)) {
            l.tag = l.tag === tg.id ? null : tg.id;
            announce(l.tag ? tg.label : "No number tag");
          }
        } else {
          l.conf = !l.conf;
          announce(l.conf ? "Confidential" : "Not confidential");
        }
        keepFocus(syncCompose);
        rememberLog();
        return;
      }
    }
    if (ev.key === "Enter" && t.id === "f-text" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      saveLog();
      return;
    }
    if (ev.key === "Enter" && t instanceof HTMLInputElement && t.type !== "checkbox" && !ev.isComposing) {
      ev.preventDefault();
      saveLog();
      return;
    }
    if (ev.key === "Escape" && (l.card || l.action)) {
      ev.preventDefault();
      logReset(false);
      renderLogDynamic();
      byId("card-q")?.focus();
      return;
    }
  }
  // Spotlight capture accelerators.
  if (c.view === "spotlight" && t && (t.id === "sp-text" || t.id === "sp-ask")) {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      const find = t.id === "sp-ask" && str((t as HTMLInputElement).value);
      const o = OUTCOMES[find ? 2 : 0];
      if (o && isOutcomeId(o.id)) spResolve(o.id);
      return;
    }
    if (ev.altKey && (ev.code === "Digit2" || ev.code === "Digit3")) {
      ev.preventDefault();
      const o = OUTCOMES[ev.code === "Digit2" ? 1 : 2];
      if (o && isOutcomeId(o.id)) spResolve(o.id);
      return;
    }
    if (ev.altKey && ev.code === "KeyP") {
      ev.preventDefault();
      spPause();
      return;
    }
    if (ev.altKey && (ev.code === "KeyM" || ev.code === "KeyG")) {
      ev.preventDefault();
      const tg = TAGS[ev.code === "KeyM" ? 0 : 1];
      if (tg && isTagId(tg.id)) {
        c.sp.tag = c.sp.tag === tg.id ? null : tg.id;
        announce(c.sp.tag ? tg.label : "No number tag");
        keepFocus(renderSpotlight);
      }
      return;
    }
    if (ev.altKey && ev.code === "KeyC") {
      ev.preventDefault();
      c.sp.conf = !c.sp.conf;
      announce(c.sp.conf ? "Confidential" : "Not confidential");
      keepFocus(renderSpotlight);
      return;
    }
    if (ev.altKey && ev.code === "KeyS") {
      ev.preventDefault();
      keepFocus(spSkip);
      return;
    }
  }
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "z" && !typing) {
    ev.preventDefault();
    undoLast();
    return;
  }
  if (typing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  // G-chords.
  if (chord && Date.now() - chord < 1500) {
    const v = CHORD_VIEWS[ev.key.toLowerCase()];
    chord = 0;
    if (v) {
      ev.preventDefault();
      setView(v, { focus: true });
      return;
    }
  }
  if (ev.key === "g" || ev.key === "G") {
    chord = Date.now();
    return;
  }
  if (ev.key === "?") {
    ev.preventDefault();
    openHelp();
    return;
  }
  if (c.view === "log") {
    const q = byId<HTMLInputElement>("card-q");
    if (ev.key === "/" && q) {
      ev.preventDefault();
      q.focus();
      return;
    }
    if (/^[wfdpvoWFDPVO]$/.test(ev.key) && q) {
      ev.preventDefault();
      q.focus();
      q.value = ev.key.toUpperCase();
      l.query = q.value;
      l.active = 0;
      renderCombo();
      return;
    }
    if (ev.key === "Escape" && (l.card || l.action)) {
      logReset(false);
      renderLogDynamic();
      return;
    }
  }
  if (c.view === "spotlight") {
    if (ev.key === " " && t?.tagName !== "BUTTON" && t?.tagName !== "SUMMARY") {
      const d = byId<HTMLButtonElement>("sp-draw");
      if (d && !d.disabled) {
        ev.preventDefault();
        spDraw();
      }
      return;
    }
    if (ev.key === " ") return;
    const k = ev.key.toLowerCase();
    if (k === "p") {
      ev.preventDefault();
      spPause();
      return;
    }
    if (k === "s") {
      ev.preventDefault();
      spSkip();
      return;
    }
    if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      spAdjust(5);
      return;
    }
    if (ev.key === "-" || ev.key === "_") {
      ev.preventDefault();
      spAdjust(-5);
    }
  }
}
