// Test harness for the companion views: an in-memory workspace with an injected clock and frame scheduler,
// device stores for each role, and small helpers to drive the mounted views the way a person does.

import { vi } from "vitest";
import * as PropertySymbol from "happy-dom/lib/PropertySymbol.js";
import { cardOf } from "@gt/content";
import type { Entry, Grant, Role, Workshop } from "@gt/model";
import { clearUndo, mountCompanion, type CompanionHandle, type ViewId } from "../src/companion/index.ts";
import { pagesLoaded } from "../src/app/router.ts";
import { ManualFrames } from "../src/store/emitter.ts";
import type { LocalStore } from "../src/store/local-store.ts";
import { LocalWorkspace } from "../src/store/local-workspace.ts";
import type { SeedKind } from "../src/store/seed.ts";
import type { Principal } from "../src/store/types.ts";

// happy-dom 21 picks the wrong option when a parsed <select> has a "selected" option after the first two: it
// keeps the option at the position equal to the number of selected options minus one. Browsers keep the last
// option marked selected (HTML: "set the selectedness of all but the last ... to false"). Do the same here.
type SelectInternals = Record<symbol, unknown> & { hasAttribute(name: string): boolean };
type OptionInternals = Record<symbol, unknown>;
{
  const proto = HTMLSelectElement.prototype as unknown as SelectInternals;
  const original = proto[PropertySymbol.updateSelectedness] as (this: unknown, option?: unknown) => void;
  proto[PropertySymbol.updateSelectedness] = function (this: HTMLSelectElement, option?: unknown): void {
    if (!option && !this.multiple) {
      const marked = [...this.querySelectorAll("option")].filter(
        (o) => (o as unknown as OptionInternals)[PropertySymbol.selectedness] === true,
      );
      if (marked.length > 1) option = marked[marked.length - 1];
    }
    original.call(this, option);
  };
}

/** 2026-04-15 14:00 UTC: every test starts its clock here. */
export const T0 = Date.UTC(2026, 3, 15, 14, 0, 0);
export const WID = "ws_test";
export const TABLES = ["t_front", "t_billing", "t_care"] as const;
export const [T1, T2, T3] = TABLES;

export interface Harness {
  workspace: LocalWorkspace;
  frames: ManualFrames;
  /** Server time, in epoch ms. Move it with advance(). */
  clock: { t: number };
  /** Hrefs the companion asked the host to open. */
  navigations: string[];
  /** Open a device store for a role (scribes write the first table). */
  device(
    role: Role,
    opts?: { tableIds?: string[]; tableId?: string | null; id?: string; workshopId?: string },
  ): LocalStore;
  /** Mount the companion for a store, at a view. */
  mount(store: LocalStore, view?: ViewId | null): CompanionHandle;
  /** Deliver coalesced "change" events, as the next animation frame would. */
  flush(): void;
  /** Move server time and run the timers that fall due. */
  advance(ms: number): void;
  destroy(): void;
}

/** A seeded workshop with fake timers. Call destroy() in afterEach. */
export function harness(seed: SeedKind = "sample"): Harness {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const clock = { t: T0 };
  const frames = new ManualFrames();
  const workspace = new LocalWorkspace({ now: () => clock.t, frames });
  workspace.seed(seed, WID, { tableIds: [...TABLES], now: T0 });
  const navigations: string[] = [];
  let handle: CompanionHandle | null = null;
  const root = document.createElement("div");
  root.id = "app";
  document.body.appendChild(root);
  return {
    workspace,
    frames,
    clock,
    navigations,
    device(role, opts = {}) {
      const tableIds = opts.tableIds ?? (role === "scribe" ? [T1] : []);
      const grant: Omit<Grant, "workshopId"> = { role, tableIds, archived: false };
      const principal: Principal = {
        id: opts.id ?? `p_${role}`,
        name: role === "facilitator" ? "Facilitator" : role === "scribe" ? "Scribe" : "Participant",
        role,
        tableIds,
        tableId: opts.tableId !== undefined ? opts.tableId : role === "facilitator" ? null : (tableIds[0] ?? T1),
      };
      return workspace.open(opts.workshopId ?? WID, grant, principal);
    },
    mount(store, view = null) {
      handle?.destroy();
      handle = mountCompanion(
        root,
        store,
        {
          navigate: (href) => navigations.push(href),
          href: (wid, v) => `/w/${wid}/${v}`,
        },
        view,
      );
      return handle;
    },
    flush() {
      frames.flush();
    },
    advance(ms) {
      // Keep the server clock and the timers in step, a tenth of a second at a time.
      for (let left = ms; left > 0; left -= 100) {
        const step = Math.min(100, left);
        clock.t += step;
        vi.advanceTimersByTime(step);
      }
    },
    destroy() {
      handle?.destroy();
      handle = null;
      clearUndo();
      workspace.destroy();
      root.remove();
      document.body.innerHTML = "";
      localStorage.clear();
      vi.useRealTimers();
    },
  };
}

// ---------------------------------------------------------------- reading the page

export function $(selector: string, root: ParentNode = document): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`Nothing matches ${selector}`);
  return el;
}

export const $maybe = (selector: string, root: ParentNode = document): HTMLElement | null =>
  root.querySelector<HTMLElement>(selector);

export const $$ = (selector: string, root: ParentNode = document): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>(selector),
];

export const text = (selector: string): string => ($maybe(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();

export const value = (selector: string): string =>
  ($(selector) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;

// ---------------------------------------------------------------- acting on the page

export function click(target: string | HTMLElement): void {
  const el = typeof target === "string" ? $(target) : target;
  el.click();
}

/** Type into a field: set its value and fire input (and change, for selects and checkboxes). */
export function fill(target: string | HTMLElement, v: string): void {
  const el = (typeof target === "string" ? $(target) : target) as HTMLInputElement;
  el.focus();
  el.value = v;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function choose(target: string | HTMLElement, v: string): void {
  const el = (typeof target === "string" ? $(target) : target) as HTMLSelectElement;
  el.value = v;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

export function check(target: string | HTMLElement, on: boolean): void {
  const el = (typeof target === "string" ? $(target) : target) as HTMLInputElement;
  el.checked = on;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Press a key on the focused element (or the body). */
export function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

export function submit(formSelector: string): void {
  $(formSelector).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

// ---------------------------------------------------------------- the Log, the way a scribe uses it

/** Pick a card by its code in the Log, type the answer, and press Enter. Returns the new note. */
export function logAnswer(store: LocalStore, code: string, answer: string, init: { conf?: boolean } = {}): Entry {
  const lens = cardOf(code)?.lens.id;
  if (!lens) throw new Error(`${code} is not a card`);
  click(`[data-act="pick-lens"][data-id="${lens}"]`);
  click(`[data-act="pick-card"][data-id="${code}"]`);
  fill("#f-text", answer);
  if (init.conf) press("c", { code: "KeyC", altKey: true });
  press("Enter");
  return newest(store.workshop);
}

export const newest = (w: Workshop): Entry => {
  const e = [...w.entries].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).at(-1);
  if (!e) throw new Error("No notes");
  return e;
};

export const entryOf = (w: Workshop, id: string): Entry | undefined => w.entries.find((e) => e.id === id);

/**
 * Let pending promise callbacks run (registry requests, dialog choices) without moving the clock, once every page
 * the router asked for has loaded (pages load their code when first shown).
 */
export async function settle(rounds = 20): Promise<void> {
  await pagesLoaded();
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}
