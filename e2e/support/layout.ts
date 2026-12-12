// Layout checks: nothing a page shows reaches past the panel that holds it, and no page scrolls sideways. Values
// people type can be as long as the workshop allows, written as one word with no space to break a line at.

import { expect, type Page } from "@playwright/test";

/** A table name, a player name and a code label at the 120-character limit, with nowhere to break a line. */
export const LONG_TABLE = `Accounts${"Receivable".repeat(11)}Team`.slice(0, 120);
export const LONG_PLAYER = `Maximiliana${"Ottilie".repeat(16)}`.slice(0, 120);
export const LONG_LABEL = `Morning${"Breakout".repeat(15)}Room`.slice(0, 120);

/** How far the page scrolls sideways: 0 when it is no wider than the window. */
export const pageWidth = (page: Page) =>
  page.evaluate(() => {
    const se = document.scrollingElement;
    return se ? se.scrollWidth - se.clientWidth : 0;
  });

/**
 * What reaches past where it belongs: an element past the right edge of the panel it sits in (or of the window, in no
 * panel), and text past the right edge of the block that holds it. Content in a box that scrolls or clips is that
 * box's business, so it doesn't count. Each offender is named by its tag, id and classes, never by its text.
 */
export const sticksOut = (page: Page) =>
  page.evaluate(() => {
    const out = new Set<string>();
    const vw = document.documentElement.clientWidth;
    const name = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${[...el.classList].map((c) => `.${c}`).join("")}`;
    const clipsBetween = (from: Element | null, stop: Element | null): boolean => {
      for (let p = from; p && p !== stop; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") return true;
      }
      return false;
    };
    const unseen = (el: Element) => !!el.closest("[hidden], dialog:not([open]), .sr-only, script, style, template");
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (unseen(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const panel = el.parentElement?.closest(".panel") ?? null;
      if (clipsBetween(el.parentElement, panel)) continue;
      const edge = panel ? panel.getBoundingClientRect().right : vw;
      if (r.right > edge + 1)
        out.add(
          `${name(el)} ends at ${Math.round(r.right)}, past ${panel ? "its panel" : "the window"} at ${Math.round(edge)}`,
        );
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (!parent || !n.textContent?.trim() || unseen(parent)) continue;
      let block: Element | null = parent;
      while (block && getComputedStyle(block).display.startsWith("inline")) block = block.parentElement;
      if (!block || clipsBetween(parent, block.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      const edge = block.getBoundingClientRect().right;
      if (r.width && r.right > edge + 1)
        out.add(`text in ${name(block)} ends at ${Math.round(r.right)}, past it at ${Math.round(edge)}`);
    }
    return [...out];
  });

/** Nothing on the page reaches past its panel or the window, and the page doesn't scroll sideways. */
export async function fits(page: Page, where: string): Promise<void> {
  expect(await sticksOut(page), `${where}: elements past their panel`).toEqual([]);
  expect(await pageWidth(page), `${where}: sideways scroll`).toBeLessThanOrEqual(0);
}
